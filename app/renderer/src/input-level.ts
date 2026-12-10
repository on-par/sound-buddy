// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Input level control (Analyze, Live mode): pure helpers plus a controller
// with injected deps (the IPC api, the remembered per-device settings, a
// logger), so the React leaf (InputLevelControl.tsx) stays a thin view.
//
// The control targets the device Analyze listens to: the room mic of the
// measurement stream ('' = the system default input). Where that device exposes a
// settable CoreAudio input volume, the control drives it directly (the level
// drops before the converter). Otherwise it falls back to a software trim
// that stream.py applies to the analyzed level only; clip detection stays on
// the raw samples there.

import type { ChannelWindowData } from './live-capture-panel';
import { SYSTEM_DEFAULT_INPUT_LABEL } from './measurement-device-state';
import { clampTrimDb, TRIM_MIN_DB, TRIM_MAX_DB } from '../../electron/ipc/input-trim';
import type {
  LiveApi,
  InputLevelSetting,
} from '../../electron/ipc/api';

// Slider keyboard steps (arrow, Shift+arrow, Page keys). The trim slider's
// own step is the fine step, so every keyboard value is a slider value.
export const TRIM_STEP_DB = 0.5;
export const TRIM_FINE_STEP_DB = 0.1;
export const TRIM_PAGE_STEP_DB = 3;
const HARDWARE_STEP_PCT = 1;
const HARDWARE_PAGE_STEP_PCT = 10;
const PERCENT = 100;
// The compact peak meter's scale: below the floor it is empty.
export const METER_FLOOR_DB = -80;
// A displayed peak at or above this reads as clipping on the meter.
export const CLIP_DB = -0.3;
// Tolerance for the clip compare (peaks are rounded floats).
const CLIP_EPSILON_DB = 1e-6;
// How long the meter's peak-hold tick stays at the highest recent peak.
export const PEAK_HOLD_MS = 1500;
// The dBFS live region announces at most this often.
export const PEAK_ANNOUNCE_MS = 5000;
// How often the open panel re-reads the hardware volume, so a change made in
// System Settings shows up here.
export const INPUT_LEVEL_POLL_MS = 2000;
// Volume scalars closer than this are the same setting (CoreAudio rounds the
// scalar to the device's own step size, so an exact compare would flap).
const VOLUME_EPSILON = 0.005;

// Peak readings are rounded to this step before they reach React, so the
// meter re-renders only when the reading visibly moves.
const PEAK_STEP_DB = 0.5;

/** The latest room-stream meter peak (dBFS), rounded to PEAK_STEP_DB. Null
 *  before any tick. */
export function roomPeakDb(lastMeasurementChannels: ChannelWindowData[] | null): number | null {
  const peak = lastMeasurementChannels?.[0]?.peak;
  if (typeof peak !== 'number' || !Number.isFinite(peak)) return null;
  return Math.round(peak / PEAK_STEP_DB) * PEAK_STEP_DB;
}

/** Meter fill (0..100) for a peak on the METER_FLOOR_DB..0 dBFS scale. */
export function meterPercent(peakDb: number | null): number {
  if (peakDb === null || peakDb <= METER_FLOOR_DB) return 0;
  return Math.min(PERCENT, ((peakDb - METER_FLOOR_DB) / -METER_FLOOR_DB) * PERCENT);
}

/** Whether the displayed peak reads as clipping. */
export function isClipPeak(peakDb: number | null): boolean {
  return peakDb !== null && peakDb >= CLIP_DB - CLIP_EPSILON_DB;
}

export interface PeakHold { db: number; at: number }

/** The meter's peak-hold: the highest peak for PEAK_HOLD_MS, then the
 *  current one. Null with no reading. */
export function nextPeakHold(prev: PeakHold | null, peakDb: number | null, now: number): PeakHold | null {
  if (peakDb === null) return null;
  if (prev && peakDb <= prev.db && now - prev.at < PEAK_HOLD_MS) return prev;
  return { db: peakDb, at: now };
}

export interface Announcement { text: string; at: number }

/** Throttles the dBFS live region: a changed text is announced at most once
 *  per PEAK_ANNOUNCE_MS, so a screen reader does not read every meter tick. */
export function nextAnnouncement(prev: Announcement | null, text: string, now: number): Announcement | null {
  if (prev && (prev.text === text || now - prev.at < PEAK_ANNOUNCE_MS)) return prev;
  return { text, at: now };
}

type SliderMode = InputLevelView['mode'];

/** Thumb position (0..100) for a slider value: percent on the hardware path,
 *  dB over the trim range on the trim path. */
export function sliderPercent(mode: SliderMode, value: number): number {
  if (mode === 'hardware') return value;
  return ((value - TRIM_MIN_DB) / (TRIM_MAX_DB - TRIM_MIN_DB)) * PERCENT;
}

const KEY_DIRECTION: Record<string, number> = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1, PageUp: 1, PageDown: -1 };

/** The slider value a key press moves to (clamped), or null for a key the
 *  slider leaves to the browser. Hardware values are percent, trim values dB. */
export function sliderKeyValue(mode: SliderMode, value: number, key: string, shift: boolean): number | null {
  const hardware = mode === 'hardware';
  const min = hardware ? 0 : TRIM_MIN_DB;
  const max = hardware ? PERCENT : TRIM_MAX_DB;
  if (key === 'Home') return min;
  if (key === 'End') return max;
  const direction = KEY_DIRECTION[key];
  if (direction === undefined) return null;
  const page = key.startsWith('Page');
  const step = hardware
    ? (page ? HARDWARE_PAGE_STEP_PCT : HARDWARE_STEP_PCT)
    : (page ? TRIM_PAGE_STEP_DB : shift ? TRIM_FINE_STEP_DB : TRIM_STEP_DB);
  const next = Math.min(max, Math.max(min, value + direction * step));
  return hardware ? Math.round(next) : Math.round(next / TRIM_FINE_STEP_DB) / (1 / TRIM_FINE_STEP_DB);
}

/** Double-click reset: the trim to 0 dB. Null on the hardware path, where a
 *  double-click leaves the device volume alone. */
export function sliderResetValue(mode: SliderMode): number | null {
  return mode === 'hardware' ? null : 0;
}

/** Whether a key press closes the open trim note popover. It takes Escape
 *  (stopped here, so the same press does not also close another Analyze
 *  layer); a closed popover, or any other key, passes through. */
export function stopEscapeAtPopover(open: boolean, e: { key: string; stopPropagation(): void }): boolean {
  if (!open || e.key !== 'Escape') return false;
  e.stopPropagation();
  return true;
}

export type InfoPopoverEvent = 'click' | 'hover' | 'leave' | 'escape' | 'outside';
/** Closed, opened by hover (a leave closes it), or pinned open by a click. */
export type InfoPopoverState = 'closed' | 'hover' | 'pinned';

// The info popover opens on hover after this delay, and a hover-opened one
// closes this long after the pointer leaves the button and the popover (the
// grace lets the pointer cross the gap between them).
export const POPOVER_HOVER_MS = 200;
export const POPOVER_LEAVE_GRACE_MS = 150;

/** The trim note popover's state after an event: hover opens it, a click pins
 *  it (also when hover already opened it) and a second click closes it, a
 *  leave closes only a hover-opened note, and Escape or a click outside close
 *  it from any state. */
export function nextPopoverOpen(state: InfoPopoverState, event: InfoPopoverEvent): InfoPopoverState {
  switch (event) {
    case 'click': return state === 'pinned' ? 'closed' : 'pinned';
    case 'hover': return state === 'closed' ? 'hover' : state;
    case 'leave': return state === 'hover' ? 'closed' : state;
    default: return 'closed';
  }
}

/** How long to wait before applying a popover event: the hover delay to open
 *  a closed note, the grace for a leave, otherwise at once. */
export function popoverDelayMs(state: InfoPopoverState, event: InfoPopoverEvent): number {
  if (event === 'hover') return state === 'closed' ? POPOVER_HOVER_MS : 0;
  return event === 'leave' ? POPOVER_LEAVE_GRACE_MS : 0;
}

/** Milliseconds until a peak-hold above the current peak expires (so the view
 *  re-renders and the tick falls back), or null when nothing needs to settle. */
export function peakSettleMs(hold: PeakHold | null, peakDb: number | null, now: number, holdMs: number): number | null {
  if (!hold || peakDb === null || hold.db <= peakDb) return null;
  return Math.max(0, hold.at + holdMs - now);
}

export interface InputLevelView {
  /** The per-device key the setting is remembered under (CoreAudio's name). */
  key: string;
  mode: 'hardware' | 'trim';
  /** 0..1 on the hardware path. */
  volume: number | null;
  /** dB on the trim path; 0 on the hardware path. */
  trimDb: number;
  error?: string;
  /** Set when the trim path is only a fallback for a failed read (the helper
   *  timed out or the device was briefly missing), so polling keeps trying. */
  readFailed?: true;
}

/** Whether the open control reads again on a poll tick: until the first read
 *  lands, on the hardware path (to follow System Settings), and after a failed
 *  read, so one helper hiccup does not leave a hardware input on the trim path. */
export function shouldPoll(view: InputLevelView | null): boolean {
  return view === null || view.mode === 'hardware' || view.readFailed === true;
}

/** The view to show after a read: a poll of the same trim path device keeps
 *  the trim the user set; anything else takes the fresh read. */
export function mergeReadView(prev: InputLevelView | null, next: InputLevelView): InputLevelView {
  return prev && prev.key === next.key && prev.mode === 'trim' && next.mode === 'trim'
    ? { ...next, trimDb: prev.trimDb }
    : next;
}

/** Whether a read needs the stream trim pushed again: on the first read, or
 *  when the device or the path changed since the last push. */
export function needsTrimApply(applied: InputLevelView | null, next: InputLevelView): boolean {
  return !applied || applied.key !== next.key || applied.mode !== next.mode;
}

/** A short code for a thrown IPC error (its `code`, else its name), never its message. */
export function errorCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === 'string' || typeof code === 'number') return String(code);
  return err instanceof Error ? err.name : 'unknown';
}

export interface InputLevelControllerDeps {
  api: Pick<LiveApi, 'getInputLevel' | 'setInputLevel' | 'setInputTrim'>;
  /** null while settings have not loaded yet. */
  getRemembered(): Record<string, InputLevelSetting> | null;
  remember(next: Record<string, InputLevelSetting>): Promise<void>;
  logWarn(msg: string): void;
}

export function createInputLevelController(deps: InputLevelControllerDeps) {
  // The hardware volume last seen (or set) per device this launch. A device
  // missing here has not been read yet, so its remembered volume is put back;
  // after that only a move away from this value counts as an outside change.
  const lastSeen = new Map<string, number>();
  // Volume sets in flight, and a counter bumped by each one: a read that
  // overlaps a set saw a stale level and is dropped.
  let setsInFlight = 0;
  let setSeq = 0;
  // Saves run one at a time: each builds the full map from the store, which
  // only updates once the previous save has round tripped.
  let saving: Promise<void> = Promise.resolve();
  // The device and error code of the last failed read: the open control polls
  // every INPUT_LEVEL_POLL_MS, so a repeat of the same failure is not logged
  // again. Cleared by a read that succeeds.
  let lastReadFailure: string | null = null;

  function warnReadFailure(deviceName: string, code: string, msg: string): void {
    const failure = `${deviceName}\n${code}`;
    if (failure === lastReadFailure) return;
    lastReadFailure = failure;
    deps.logWarn(msg);
  }

  function rememberFor(key: string, patch: InputLevelSetting): Promise<void> {
    saving = saving.then(async () => {
      const all = deps.getRemembered();
      if (!all) {
        deps.logWarn(`input-level: save skipped device="${key}" code=settings-not-loaded`);
        return;
      }
      try {
        await deps.remember({ ...all, [key]: { ...all[key], ...patch } });
      } catch (err) {
        // A rejected save must not poison the chain: later saves still run.
        deps.logWarn(`input-level: save failed device="${key}" code=${errorCode(err)}`);
      }
    });
    return saving;
  }

  async function pushTrim(deviceName: string, db: number): Promise<void> {
    const res = await deps.api.setInputTrim(db);
    if (!res.success) {
      deps.logWarn(`input-level: trim ${db} dB failed device="${deviceName}" code=trim-refused: ${res.error}`);
    }
  }

  return {
    /** The device's current state, or null when settings have not loaded yet
     *  or a volume set overlapped this read (its level is stale; the next poll
     *  reads again). deviceName '' = the system default input. */
    async read(deviceName: string): Promise<InputLevelView | null> {
      if (deps.getRemembered() === null) {
        // Settings not loaded yet: reading now would skip the restore and push
        // a 0 dB trim over the remembered one. The next poll tries again.
        deps.logWarn(`input-level: read deferred device="${deviceName}" code=settings-not-loaded`);
        return null;
      }
      const seq = setSeq;
      const busy = setsInFlight > 0;
      const res = await deps.api.getInputLevel(deviceName);
      if (busy || seq !== setSeq) return null;
      const remembered = deps.getRemembered() ?? {};
      if (!res.success) {
        warnReadFailure(
          deviceName,
          `status=${res.status ?? 'none'}`,
          `input-level: read failed device="${deviceName}" id=${res.id ?? 'unknown'} `
          + `status=${res.status ?? 'none'}: ${res.error}; using the software trim`,
        );
        const key = deviceName || SYSTEM_DEFAULT_INPUT_LABEL;
        return { key, mode: 'trim', volume: null, trimDb: remembered[key]?.trimDb ?? 0, readFailed: true };
      }
      lastReadFailure = null;
      const { state } = res;
      // CoreAudio can report an empty name; key by what was asked for then.
      const key = state.name || deviceName || SYSTEM_DEFAULT_INPUT_LABEL;
      if (!state.settable) {
        // No hardware level control: the software trim covers this device.
        // Logged once per device (the trim path does not poll).
        deps.logWarn(`input-level: read device="${key}" id=${state.id} status=not-settable; using the software trim`);
        return { key, mode: 'trim', volume: state.volume, trimDb: remembered[key]?.trimDb ?? 0 };
      }
      let volume = state.volume ?? 0;
      const want = remembered[key]?.volume;
      const seen = lastSeen.get(key);
      if (seen === undefined) {
        if (want !== undefined && Math.abs(want - volume) > VOLUME_EPSILON) {
          // First read this launch: put back the level the user chose.
          const set = await deps.api.setInputLevel(key, want);
          if (set.success) volume = set.state.volume ?? want;
          else deps.logWarn(`input-level: restore failed device="${key}" id=${set.id ?? state.id} status=${set.status ?? 'none'}: ${set.error}`);
          // A slider set landed during the restore: the user's level wins.
          if (seq !== setSeq) return null;
        }
      } else if (Math.abs(seen - volume) > VOLUME_EPSILON) {
        // Changed outside the app (System Settings): follow it.
        await rememberFor(key, { volume });
      }
      lastSeen.set(key, volume);
      return { key, mode: 'hardware', volume, trimDb: 0 };
    },

    /** Logs a read that threw (an IPC failure), once per device and error
     *  code, like a failed read result. */
    readError(deviceName: string, err: unknown): void {
      const code = errorCode(err);
      warnReadFailure(deviceName, `code=${code}`, `input-level: read failed device="${deviceName}" code=${code}`);
    },

    async setVolume(view: InputLevelView, volume: number): Promise<InputLevelView> {
      setsInFlight += 1;
      setSeq += 1;
      let res;
      try {
        res = await deps.api.setInputLevel(view.key, volume);
      } finally {
        setsInFlight -= 1;
      }
      if (!res.success) {
        deps.logWarn(`input-level: set failed device="${view.key}" id=${res.id ?? 'unknown'} status=${res.status ?? 'none'}: ${res.error}`);
        return { ...view, error: res.error };
      }
      if (!res.state.settable) {
        // No hardware level control after all: the software trim covers it.
        deps.logWarn(`input-level: set refused device="${view.key}" id=${res.state.id} status=not-settable; using the software trim`);
        const trimDb = deps.getRemembered()?.[view.key]?.trimDb ?? 0;
        await pushTrim(view.key, trimDb);
        return { key: view.key, mode: 'trim', volume: res.state.volume, trimDb };
      }
      const applied = res.state.volume ?? volume;
      lastSeen.set(view.key, applied);
      await rememberFor(view.key, { volume: applied });
      return { ...view, volume: applied, error: undefined };
    },

    async setTrim(view: InputLevelView, db: number): Promise<InputLevelView> {
      if (!Number.isFinite(db)) {
        deps.logWarn(`input-level: trim is not a number device="${view.key}" code=nan; using 0 dB`);
      }
      const trimDb = clampTrimDb(db);
      await pushTrim(view.key, trimDb);
      await rememberFor(view.key, { trimDb });
      return { ...view, trimDb };
    },

    /** Point the room stream at the right trim: the view's trim on the trim
     *  path, else none. */
    async applyTrim(view: InputLevelView): Promise<void> {
      await pushTrim(view.key, view.mode === 'trim' ? view.trimDb : 0);
    },
  };
}

export type InputLevelController = ReturnType<typeof createInputLevelController>;

/** Serializes calls to `fn`: one runs at a time, and while it runs only the
 *  newest requested value is kept, so dragging a slider never queues a pile
 *  of CoreAudio writes. */
export function latestOnly<T>(fn: (value: T) => Promise<unknown>): (value: T) => Promise<void> {
  let running: Promise<void> | null = null;
  let pending: { value: T } | null = null;
  async function drain(): Promise<void> {
    try {
      while (pending) {
        const { value } = pending;
        pending = null;
        await fn(value);
      }
    } finally {
      running = null;
    }
  }
  return (value) => {
    pending = { value };
    if (!running) running = drain();
    return running;
  };
}

/** Milliseconds until the throttle lets a waiting (newer) dBFS text be
 *  announced, or null when the latest text is already announced. */
export function announceSettleMs(prev: Announcement | null, text: string | null, now: number): number | null {
  if (!prev || text === null || prev.text === text) return null;
  return Math.max(0, prev.at + PEAK_ANNOUNCE_MS - now);
}
