// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Backs the header Record take (#1648): Main + Measurement only, through the
// dedicated start-record-take/stop-record-take IPC. It never touches
// liveCaptureStore's capture (Session's start-live) or the secondary
// measurement stream the Live RTA listens on — recording can't stop, replace
// or retarget the live analyzer. Sources are resolved from Settings ▸ Audio
// at the moment of the press (record-take.ts). Factory pattern with injected
// deps, mirroring analyzeRecordStore.ts. See ADR-0160.
//
// #1844: it also holds the inputs armed on Analyze and their monitor (meters,
// plus speaker output when Hear is on — start-record-monitor, never the Live
// RTA stream), and one overall playback of the last finished take. Recording
// never restarts or stops the monitor; playback and Hear never share the
// speakers; playback never starts a recording. State diagram:
// docs/analyze-record-monitor-states.md.

import { create } from 'zustand';
import type { StoreApi, UseBoundStore } from 'zustand';
import type {
  ArmedRecordInput,
  OperationResult,
  RecordMonitorEvent,
  RecordRig,
  StartRecordMonitorOpts,
  StartRecordTakeOpts,
  StartRecordTakeResult,
  StopRecordTakeResult,
  TakePlaybackEvent,
} from '../../../electron/ipc/api';
import type { LiveDevice } from '../live-capture-panel';
import {
  resolveRecordSources,
  armInput,
  armAllInputs,
  armedKey,
  defaultTrackName,
  disarmInput,
  renameArmed,
  type RecordTake,
  type RecordTakePhase,
  type TakePlaybackPhase,
} from '../record-take';
import { captureOptsFromCadence } from '../measurement-device-state';
import { getSoundBuddy } from '../useElectron';
import { useLiveCaptureStore } from './liveCaptureStore';

export const RECORD_TAKE_START_FAILED_ERROR = 'Could not start recording — check both inputs in Settings ▸ Audio, then press Record again.';
export const RECORD_TAKE_STOP_FAILED_ERROR = 'Could not stop the recording — press Stop again; if it keeps running, quit and reopen Sound Buddy.';
export const RECORD_TAKE_NO_FILE_ERROR = 'Recording stopped but no audio was written — check both inputs are connected in Settings ▸ Audio, then record again.';

export const RECORD_MONITOR_FAILED_ERROR = 'Could not monitor the tracks — check the interface is connected, then remove the track and add it again.';
export const TAKE_PLAYBACK_FAILED_ERROR = 'Could not play the take — press Play again; if it still fails, open the take folder in Finder.';

function missingSourceError(source: 'Main input' | 'Measurement Input'): string {
  return `${source} wrote no audio — check it is connected and selected in Settings ▸ Audio, then record again.`;
}

function missingArmedError(count: number): string {
  return `${count} armed input${count === 1 ? '' : 's'} wrote no audio — check the interface is connected, then record again.`;
}

function hearFailedError(detail: string): string {
  return `Could not open the speaker output (${detail}) — check the Mac's sound output, then turn Hear on again.`;
}

export interface ArmedLevel {
  rms: number;
  peak: number;
  clipping: boolean;
}

export interface RecordTakeDeps {
  startRecordTake(opts: StartRecordTakeOpts): Promise<StartRecordTakeResult>;
  stopRecordTake(): Promise<StopRecordTakeResult>;
  revealPath(targetPath: string): Promise<unknown>;
  getSources(): { devices: LiveDevice[]; selectedDevice: string; measurementDeviceName: string };
  getCadence(): { windowSecs: number; meterIntervalMs: number };
  getRecordDir(): string;
  now(): number;
  startRecordMonitor(opts: StartRecordMonitorOpts): Promise<StartRecordTakeResult>;
  stopRecordMonitor(): Promise<unknown>;
  onRecordMonitorEvent(cb: (e: RecordMonitorEvent) => void): void;
  startTakePlayback(takeDir: string): Promise<OperationResult>;
  stopTakePlayback(): Promise<unknown>;
  onTakePlaybackEvent(cb: (e: TakePlaybackEvent) => void): void;
}

export interface RecordTakeState {
  phase: RecordTakePhase;
  startedAt: number | null;
  // Human labels of what the running take records, e.g. "X32 USB · Ch 17–18 (stereo)".
  sources: { main: string; measurement: string } | null;
  lastTake: RecordTake | null;
  error: string | null;
  // Per-source channel token; null = mono/stereo as the device presents.
  mainChannels: string | null;
  measurementChannels: string | null;
  // #1844: inputs armed on Analyze, their monitor, and take playback.
  armed: ArmedRecordInput[];
  hear: boolean;
  // Latest level per armed input (armedKey). Meter rate — components patch the
  // DOM from a subscription instead of selecting this (ADR-0005).
  levels: Record<string, ArmedLevel>;
  monitorError: string | null;
  playback: TakePlaybackPhase;
  playbackError: string | null;
  // Record tab (L0 contract; lane LC implements). Saved rigs, the rig the
  // list came from, the last rig/flip/restore notice, and where the running
  // or last take is being written (usedDefaultDir: the configured folder
  // could not be created, so the take went to the platform default).
  rigs: RecordRig[];
  rigId: string | null;
  notice: string | null;
  recordDir: string | null;
  usedDefaultDir: boolean;
  start(): Promise<void>;
  stop(): Promise<void>;
  reveal(): Promise<void>;
  setMainChannels(token: string | null): void;
  setMeasurementChannels(token: string | null): void;
  arm(device: string, channels: string): Promise<void>;
  disarm(key: string): Promise<void>;
  armAll(device: string): Promise<void>;
  renameTrack(key: string, name: string): void;
  setHear(on: boolean): Promise<void>;
  playTake(): Promise<void>;
  stopPlayback(): Promise<void>;
  onMonitorEvent(e: RecordMonitorEvent): void;
  onPlaybackEvent(e: TakePlaybackEvent): void;
  bindIpcEvents(): void;
  // Record tab (L0 contract; lane LC implements).
  flipWidth(key: string): Promise<void>;
  saveRig(name: string): Promise<void>;
  recallRig(id: string): Promise<void>;
  deleteRig(id: string): Promise<void>;
  // Restore saved rigs and the active track list (Hear off) after renderer hydration.
  hydrate(): Promise<void>;
  // Start the track monitor if tracks exist and it is not running. Idempotent.
  ensureMonitor(): Promise<void>;
  // Stop the monitor without touching the track list (record flag turned off).
  suspendMonitor(): Promise<void>;
  dismissNotice(): void;
}

type SetState = StoreApi<RecordTakeState>['setState'];
type GetState = StoreApi<RecordTakeState>['getState'];

function captureOpts(deps: RecordTakeDeps): { windowSecs: number; intervalSecs?: number } {
  const cadence = deps.getCadence();
  return captureOptsFromCadence(cadence.windowSecs, cadence.meterIntervalMs);
}

// #1844: point the monitor at the current armed inputs + Hear choice: meters
// for every armed input, speaker output only when hearing. Nothing armed = no
// monitor.
async function syncMonitor(deps: RecordTakeDeps, set: SetState, get: GetState): Promise<void> {
  const { armed, hear } = get();
  if (armed.length === 0) {
    set({ levels: {} });
    await deps.stopRecordMonitor();
    return;
  }
  let result: StartRecordTakeResult | undefined;
  try {
    result = await deps.startRecordMonitor({ inputs: armed, hear, ...captureOpts(deps) });
  } catch {
    result = undefined;
  }
  if (!result?.success) {
    set({ hear: false, monitorError: result?.error ?? RECORD_MONITOR_FAILED_ERROR });
    return;
  }
  set({ monitorError: null });
}

// Inputs on a device; an unknown device counts as one (the system default).
const UNKNOWN_DEVICE_INPUTS = 1;

function deviceInputs(deps: RecordTakeDeps, device: string): number {
  const dev = deps.getSources().devices.find((d) => String(d.index) === device);
  if (dev) return dev.channels;
  console.warn('record-track', { device, code: 'device-not-found' });
  return UNKNOWN_DEVICE_INPUTS;
}

async function haltPlayback(deps: RecordTakeDeps, set: SetState, get: GetState): Promise<void> {
  if (get().playback === 'stopped') return;
  set({ playback: 'stopped' });
  await deps.stopTakePlayback();
}

export function createRecordTakeStore(deps: RecordTakeDeps): UseBoundStore<StoreApi<RecordTakeState>> {
  return create<RecordTakeState>()((set, get) => ({
    phase: 'idle',
    startedAt: null,
    sources: null,
    lastTake: null,
    error: null,
    mainChannels: null,
    measurementChannels: null,
    armed: [],
    hear: false,
    levels: {},
    monitorError: null,
    playback: 'stopped',
    playbackError: null,
    rigs: [],
    rigId: null,
    notice: null,
    recordDir: null,
    usedDefaultDir: false,

    async start() {
      if (get().phase !== 'idle') return;
      const resolved = resolveRecordSources({
        ...deps.getSources(),
        mainChannels: get().mainChannels,
        measurementChannels: get().measurementChannels,
      });
      if (!resolved.ok) {
        set({ error: resolved.error });
        return;
      }
      set({ phase: 'starting', error: null, lastTake: null, sources: resolved.labels, playbackError: null });
      // A take never overlaps playback of the previous one.
      await haltPlayback(deps, set, get);
      const { windowSecs, intervalSecs } = captureOpts(deps);
      const recordDir = deps.getRecordDir();
      const armed = get().armed;
      let result: StartRecordTakeResult | undefined;
      try {
        result = await deps.startRecordTake({
          main: resolved.main,
          measurement: resolved.measurement,
          windowSecs,
          intervalSecs,
          recordDir: recordDir || undefined,
          ...(armed.length > 0 ? { armed } : {}),
        });
      } catch {
        result = undefined;
      }
      if (!result?.success) {
        set({ phase: 'idle', sources: null, error: result?.error ?? RECORD_TAKE_START_FAILED_ERROR });
        return;
      }
      set({ phase: 'recording', startedAt: deps.now() });
    },

    async stop() {
      if (get().phase !== 'recording') return;
      set({ phase: 'stopping' });
      let result: StopRecordTakeResult | undefined;
      try {
        result = await deps.stopRecordTake();
      } catch {
        result = undefined;
      }
      if (!result?.success) {
        set({ phase: 'recording', error: RECORD_TAKE_STOP_FAILED_ERROR });
        return;
      }
      const { takeDir, files } = result;
      const armedFiles = result.armed ?? [];
      const missingArmed = get().armed.length - armedFiles.length;
      let error: string | null = null;
      if (takeDir === null) error = RECORD_TAKE_NO_FILE_ERROR;
      else if (files.main === null) error = missingSourceError('Main input');
      else if (files.measurement === null) error = missingSourceError('Measurement Input');
      else if (missingArmed > 0) error = missingArmedError(missingArmed);
      set({
        phase: 'idle',
        startedAt: null,
        sources: null,
        lastTake: takeDir === null
          ? null
          : { dir: takeDir, files, armed: armedFiles, playable: result.playable ?? false, playbackSkipped: result.playbackSkipped ?? [] },
        error,
      });
    },

    async reveal() {
      const take = get().lastTake;
      if (!take) return;
      await deps.revealPath(take.dir);
    },

    setMainChannels(token) {
      set({ mainChannels: token });
    },

    setMeasurementChannels(token) {
      set({ measurementChannels: token });
    },

    async arm(device, channels) {
      if (get().phase !== 'idle') return;
      const result = armInput(get().armed, { device, channels, label: defaultTrackName(channels) }, deviceInputs(deps, device));
      if (!result.ok) {
        set({ monitorError: result.error });
        return;
      }
      set({ armed: result.armed });
      await syncMonitor(deps, set, get);
    },

    async armAll(device) {
      if (get().phase !== 'idle') return;
      const armed = armAllInputs(get().armed, device, deviceInputs(deps, device));
      if (armed.length === get().armed.length) return;
      set({ armed });
      await syncMonitor(deps, set, get);
    },

    // The name only reaches the stem file and session.json at record time, so
    // the running monitor is left alone.
    renameTrack(key, name) {
      if (get().phase !== 'idle') return;
      set({ armed: renameArmed(get().armed, key, name) });
    },

    async disarm(key) {
      if (get().phase !== 'idle') return;
      const levels = { ...get().levels };
      delete levels[key];
      set({ armed: disarmInput(get().armed, key), levels });
      await syncMonitor(deps, set, get);
    },

    async setHear(on) {
      // The speakers carry the armed inputs or the take, never both.
      if (on) await haltPlayback(deps, set, get);
      set({ hear: on });
      if (get().armed.length > 0) await syncMonitor(deps, set, get);
    },

    async playTake() {
      const take = get().lastTake;
      if (get().phase !== 'idle' || !take || take.playable !== true) return;
      if (get().hear) await get().setHear(false);
      set({ playback: 'starting', playbackError: null });
      let result: OperationResult | undefined;
      try {
        result = await deps.startTakePlayback(take.dir);
      } catch {
        result = undefined;
      }
      if (!result?.success) {
        set({ playback: 'stopped', playbackError: result?.error ?? TAKE_PLAYBACK_FAILED_ERROR });
        return;
      }
      set({ playback: 'playing' });
    },

    async stopPlayback() {
      await haltPlayback(deps, set, get);
    },

    onMonitorEvent(e) {
      if (e.type === 'levels') {
        const levels = { ...get().levels };
        for (const l of e.levels) levels[armedKey(l)] = { rms: l.rms, peak: l.peak, clipping: l.clipping };
        set({ levels });
      } else if (e.type === 'hear') {
        if (!e.active && e.error) set({ hear: false, monitorError: hearFailedError(e.error) });
      } else {
        set({ monitorError: e.error });
      }
    },

    onPlaybackEvent(e) {
      if (e.type === 'ended') set({ playback: 'stopped' });
      else if (e.type === 'error') set({ playback: 'stopped', playbackError: e.error });
    },

    bindIpcEvents() {
      deps.onRecordMonitorEvent((e) => get().onMonitorEvent(e));
      deps.onTakePlaybackEvent((e) => get().onPlaybackEvent(e));
    },

    // L0 contract stubs; lane LC replaces these test-first.
    async flipWidth() {},
    async saveRig() {},
    async recallRig() {},
    async deleteRig() {},
    async hydrate() {},
    async ensureMonitor() {},
    async suspendMonitor() {},
    dismissNotice() {
      set({ notice: null });
    },
  }));
}

/* c8 ignore start -- production wiring onto the real stores/IPC; every branch is covered via createRecordTakeStore's injected deps above */
export const useRecordTakeStore = createRecordTakeStore({
  startRecordTake: (opts) => getSoundBuddy().startRecordTake(opts),
  stopRecordTake: () => getSoundBuddy().stopRecordTake(),
  revealPath: (targetPath) => getSoundBuddy().revealPath(targetPath),
  getSources: () => {
    const s = useLiveCaptureStore.getState();
    return { devices: s.devices, selectedDevice: s.selectedDevice, measurementDeviceName: s.secondaryMeasurement.deviceName };
  },
  getCadence: () => {
    const s = useLiveCaptureStore.getState();
    return { windowSecs: s.windowSecs, meterIntervalMs: s.meterIntervalMs };
  },
  getRecordDir: () => useLiveCaptureStore.getState().recordDir,
  now: () => Date.now(),
  startRecordMonitor: (opts) => getSoundBuddy().startRecordMonitor(opts),
  stopRecordMonitor: () => getSoundBuddy().stopRecordMonitor(),
  onRecordMonitorEvent: (cb) => getSoundBuddy().onRecordMonitorEvent(cb),
  startTakePlayback: (takeDir) => getSoundBuddy().startTakePlayback(takeDir),
  stopTakePlayback: () => getSoundBuddy().stopTakePlayback(),
  onTakePlaybackEvent: (cb) => getSoundBuddy().onTakePlaybackEvent(cb),
});
/* c8 ignore stop */
