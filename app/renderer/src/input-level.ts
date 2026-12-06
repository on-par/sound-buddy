// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Live tab Input level control: pure helpers plus a controller with injected
// deps (the IPC api, the remembered per-device settings, a logger), so the
// React island (InputLevelControl.tsx) stays a thin view.
//
// The control targets the device that feeds the Room grade: the measurement
// mic while it is active, else the board device. Where that device exposes a
// settable CoreAudio input volume, the control drives it directly (the level
// drops before the converter). Otherwise it falls back to a software trim
// that stream.py applies to the analyzed level only; clip detection stays on
// the raw samples there.

import { deviceNameFor, type LiveDevice, type LiveMeterChannel, type ChannelWindowData } from './live-capture-panel';
import { SYSTEM_DEFAULT_INPUT_LABEL, type SecondaryMeasurementStatus } from './measurement-device-state';
import type {
  LiveApi,
  InputLevelSetting,
  InputTrimStream,
} from '../../electron/ipc/api';

// Mirrors stream.py's TRIM_MIN_DB / TRIM_MAX_DB.
export const TRIM_MIN_DB = -24;
export const TRIM_MAX_DB = 12;
export const TRIM_STEP_DB = 0.5;
// How often the open panel re-reads the hardware volume, so a change made in
// System Settings shows up here.
export const INPUT_LEVEL_POLL_MS = 2000;
// Volume scalars closer than this are the same setting (CoreAudio rounds the
// scalar to the device's own step size, so an exact compare would flap).
const VOLUME_EPSILON = 0.005;

export interface InputLevelTarget {
  stream: InputTrimStream;
  /** '' = the system default input. */
  deviceName: string;
}

export function inputLevelTarget(input: {
  secondaryStatus: SecondaryMeasurementStatus;
  secondaryDeviceName: string;
  selectedDevice: string;
  devices: LiveDevice[];
}): InputLevelTarget {
  if (input.secondaryStatus === 'active') {
    return { stream: 'measurement', deviceName: input.secondaryDeviceName };
  }
  return { stream: 'board', deviceName: deviceNameFor(input.selectedDevice, input.devices) };
}

/** The latest meter peak (dBFS) of the targeted stream: the measurement mic's
 *  single channel, or the hottest board channel. Null before any tick. */
export function roomPeakDb(
  stream: InputTrimStream,
  lastLiveChannels: LiveMeterChannel[] | null,
  lastMeasurementChannels: ChannelWindowData[] | null,
): number | null {
  if (stream === 'measurement') return lastMeasurementChannels?.[0]?.peak ?? null;
  if (!lastLiveChannels || lastLiveChannels.length === 0) return null;
  return Math.max(...lastLiveChannels.map((c) => c.peak));
}

/** Clamped to the trim range; NaN (not a number) is null so callers can log it. */
export function clampTrimDb(db: number): number | null {
  if (!Number.isFinite(db)) return null;
  return Math.min(TRIM_MAX_DB, Math.max(TRIM_MIN_DB, db));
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
}

export interface InputLevelControllerDeps {
  api: Pick<LiveApi, 'getInputLevel' | 'setInputLevel' | 'setInputTrim'>;
  /** null while settings have not loaded yet. */
  getRemembered(): Record<string, InputLevelSetting> | null;
  remember(next: Record<string, InputLevelSetting>): Promise<void>;
  logWarn(msg: string): void;
}

const OTHER_STREAM: Record<InputTrimStream, InputTrimStream> = { board: 'measurement', measurement: 'board' };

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

  function rememberFor(key: string, patch: InputLevelSetting): Promise<void> {
    saving = saving.then(async () => {
      const all = deps.getRemembered();
      if (!all) {
        deps.logWarn(`input-level: save skipped device="${key}" code=settings-not-loaded`);
        return;
      }
      await deps.remember({ ...all, [key]: { ...all[key], ...patch } });
    });
    return saving;
  }

  async function pushTrim(stream: InputTrimStream, deviceName: string, db: number): Promise<void> {
    const res = await deps.api.setInputTrim(stream, db);
    if (!res.success) {
      deps.logWarn(`input-level: trim ${db} dB failed device="${deviceName}" stream=${stream}: ${res.error}`);
    }
  }

  return {
    /** The device's current state, or null when a volume set overlapped this
     *  read (its level is stale; the next poll reads again). */
    async read(target: InputLevelTarget): Promise<InputLevelView | null> {
      const seq = setSeq;
      const busy = setsInFlight > 0;
      const res = await deps.api.getInputLevel(target.deviceName);
      if (busy || seq !== setSeq) return null;
      const remembered = deps.getRemembered() ?? {};
      if (!res.success) {
        deps.logWarn(
          `input-level: read failed device="${target.deviceName}" id=${res.id ?? 'unknown'} `
          + `status=${res.status ?? 'none'}: ${res.error}; using the software trim`,
        );
        const key = target.deviceName || SYSTEM_DEFAULT_INPUT_LABEL;
        return { key, mode: 'trim', volume: null, trimDb: remembered[key]?.trimDb ?? 0 };
      }
      const { state } = res;
      // CoreAudio can report an empty name; key by what was asked for then.
      const key = state.name || target.deviceName || SYSTEM_DEFAULT_INPUT_LABEL;
      if (!state.settable) {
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
        }
      } else if (Math.abs(seen - volume) > VOLUME_EPSILON) {
        // Changed outside the app (System Settings): follow it.
        await rememberFor(key, { volume });
      }
      lastSeen.set(key, volume);
      return { key, mode: 'hardware', volume, trimDb: 0 };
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
      const applied = res.state.volume ?? volume;
      lastSeen.set(view.key, applied);
      await rememberFor(view.key, { volume: applied });
      return { ...view, volume: applied, error: undefined };
    },

    async setTrim(target: InputLevelTarget, view: InputLevelView, db: number): Promise<InputLevelView> {
      let trimDb = clampTrimDb(db);
      if (trimDb === null) {
        deps.logWarn(`input-level: trim is not a number device="${view.key}" code=nan; using 0 dB`);
        trimDb = 0;
      }
      await pushTrim(target.stream, view.key, trimDb);
      await rememberFor(view.key, { trimDb });
      return { ...view, trimDb };
    },

    /** Point both streams at the right trim: the view's trim on the targeted
     *  stream when on the trim path (else none), and none on the other one. */
    async applyTrim(target: InputLevelTarget, view: InputLevelView): Promise<void> {
      await pushTrim(target.stream, view.key, view.mode === 'trim' ? view.trimDb : 0);
      await pushTrim(OTHER_STREAM[target.stream], view.key, 0);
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
