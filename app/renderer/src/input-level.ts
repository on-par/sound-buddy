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

export function clampTrimDb(db: number): number {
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
  getRemembered(): Record<string, InputLevelSetting>;
  remember(next: Record<string, InputLevelSetting>): Promise<void>;
  logWarn(msg: string): void;
}

const OTHER_STREAM: Record<InputTrimStream, InputTrimStream> = { board: 'measurement', measurement: 'board' };

export function createInputLevelController(deps: InputLevelControllerDeps) {
  // Devices whose remembered volume was already re-applied this launch.
  const restored = new Set<string>();

  function rememberFor(key: string, patch: InputLevelSetting): Promise<void> {
    const all = deps.getRemembered();
    return deps.remember({ ...all, [key]: { ...all[key], ...patch } });
  }

  async function pushTrim(stream: InputTrimStream, db: number): Promise<void> {
    const res = await deps.api.setInputTrim(stream, db);
    if (!res.success) deps.logWarn(`input-level: trim ${db} dB on the ${stream} stream failed: ${res.error}`);
  }

  return {
    async read(target: InputLevelTarget): Promise<InputLevelView> {
      const res = await deps.api.getInputLevel(target.deviceName);
      const remembered = deps.getRemembered();
      if (!res.success) {
        deps.logWarn(
          `input-level: read failed device="${target.deviceName}" id=${res.id ?? 'unknown'} `
          + `status=${res.status ?? 'none'}: ${res.error}; using the software trim`,
        );
        const key = target.deviceName || SYSTEM_DEFAULT_INPUT_LABEL;
        return { key, mode: 'trim', volume: null, trimDb: remembered[key]?.trimDb ?? 0 };
      }
      const { state } = res;
      const key = state.name;
      if (!state.settable) {
        return { key, mode: 'trim', volume: state.volume, trimDb: remembered[key]?.trimDb ?? 0 };
      }
      let volume = state.volume ?? 0;
      const want = remembered[key]?.volume;
      if (want !== undefined && Math.abs(want - volume) > VOLUME_EPSILON) {
        if (!restored.has(key)) {
          // First read this launch: put back the level the user chose.
          const set = await deps.api.setInputLevel(key, want);
          if (set.success) volume = set.state.volume ?? want;
          else deps.logWarn(`input-level: restore failed device="${key}" id=${set.id ?? state.id} status=${set.status ?? 'none'}: ${set.error}`);
        } else {
          // Changed outside the app (System Settings): follow it.
          await rememberFor(key, { volume });
        }
      }
      restored.add(key);
      return { key, mode: 'hardware', volume, trimDb: 0 };
    },

    async setVolume(view: InputLevelView, volume: number): Promise<InputLevelView> {
      const res = await deps.api.setInputLevel(view.key, volume);
      if (!res.success) {
        deps.logWarn(`input-level: set failed device="${view.key}" id=${res.id ?? 'unknown'} status=${res.status ?? 'none'}: ${res.error}`);
        return { ...view, error: res.error };
      }
      const applied = res.state.volume ?? volume;
      await rememberFor(view.key, { volume: applied });
      return { ...view, volume: applied, error: undefined };
    },

    async setTrim(target: InputLevelTarget, view: InputLevelView, db: number): Promise<InputLevelView> {
      const trimDb = clampTrimDb(db);
      await pushTrim(target.stream, trimDb);
      await rememberFor(view.key, { trimDb });
      return { ...view, trimDb };
    },

    /** Point both streams at the right trim: the view's trim on the targeted
     *  stream when on the trim path (else none), and none on the other one. */
    async applyTrim(target: InputLevelTarget, view: InputLevelView): Promise<void> {
      await pushTrim(target.stream, view.mode === 'trim' ? view.trimDb : 0);
      await pushTrim(OTHER_STREAM[target.stream], 0);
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
