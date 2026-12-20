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
//
// Record tab: the armed inputs are the tab's track list (RecordTrack, which
// remembers its device by name). Every user edit is written to the
// recordTracks setting; launch restore (hydrate) and rig recall resolve
// saved tracks onto today's devices by name with Hear off, and never write
// over the saved rig or the saved list. The monitor starts lazily
// (ensureMonitor on Record tab entry) and is never stopped by leaving the
// tab, only by suspendMonitor (record flag off). Pure rules: record-tracks.ts.

import { create } from 'zustand';
import type { StoreApi, UseBoundStore } from 'zustand';
import type {
  AppSettings,
  RecordTrackSet,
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
  armedKey,
  disarmInput,
  renameArmed,
  trackName,
  defaultTrackName,
  type RecordTake,
  type RecordTakePhase,
  type TakePlaybackPhase,
} from '../record-take';
import {
  addAllTracks,
  addTrack,
  flipTrack,
  resolveRigTracks,
  restoreNotice,
  toArmedInputs,
  toRigTracks,
  trackDeviceInputs,
  DEVICE_GONE_INPUTS,
  type RecordTrack,
  type RestoreKind,
} from '../record-tracks';
import { captureOptsFromCadence } from '../measurement-device-state';
import type { PrintResolution } from '../record-print';
import { useRecordPrintStore } from './recordPrintStore';
import { getSoundBuddy } from '../useElectron';
import { useLiveCaptureStore } from './liveCaptureStore';
import { useSettingsStore } from './settingsStore';
import { useConsoleStore } from './consoleStore';
import { useConsoleCardMapStore } from './consoleCardMapStore';
import { consoleNameForDevice, type ConsoleNameResolution, type ConsoleTrackName } from '../console-card-names';

export const RECORD_TAKE_START_FAILED_ERROR = 'Could not start recording. Check both inputs in Settings ▸ Audio, then press Record again.';
export const RECORD_TAKE_STOP_FAILED_ERROR = 'Could not stop the recording. Press Stop again. If it keeps running, quit and reopen Sound Buddy.';
export const RECORD_TAKE_NO_FILE_ERROR = 'Recording stopped but no audio was written. Check both inputs are connected in Settings ▸ Audio, then record again.';

export const RECORD_MONITOR_FAILED_ERROR = 'Could not monitor the tracks. Check the interface is connected, then remove the track and add it again.';
export const TAKE_PLAYBACK_FAILED_ERROR = 'Could not play the take. Press Play again. If it still fails, open the take folder in Finder.';

// The configured recording folder could not be created (an unplugged drive),
// so main wrote the take to the platform default. Shown while usedDefaultDir.
export const RECORD_DEFAULT_DIR_NOTE = 'Saving to the default folder. Reconnect your recording folder or choose one in Settings.';

// Record tab track list and rigs.
export const ARM_DEVICE_GONE_ERROR = 'Reconnect the interface, then press Add track.';
export const RIG_NAME_REQUIRED_NOTICE = 'Name this rig.';
export const RIG_NO_TRACKS_NOTICE = 'Add a track, then save the rig.';
export const RIG_LIST_FULL_NOTICE = 'Delete a rig, then save this one.';
export const RIG_GONE_NOTICE = 'Pick a saved rig, then press Recall Rig.';
export const RIG_SAVE_FAILED_NOTICE = 'Could not save the rig. Check your Sound Buddy Pro license in Settings, then save again.';
export const RIG_DELETE_FAILED_NOTICE = 'Could not delete the rig. Check your Sound Buddy Pro license in Settings, then try again.';

// Mirrors app/electron/settings.ts MAX_RECORD_RIGS (main drops rigs past it).
export const MAX_RECORD_RIGS = 24;

export function missingSourceError(source: 'Main input' | 'Measurement Input'): string {
  return `${source} wrote no audio. Check it is connected and selected in Settings ▸ Audio, then record again.`;
}

export function missingArmedError(count: number): string {
  return `${count} track${count === 1 ? '' : 's'} wrote no audio. Check the interface is connected, then record again.`;
}

export function hearFailedError(detail: string): string {
  return `Could not open the speaker output (${detail}). Check the Mac's sound output, then turn Hear on again.`;
}

// The error's class name: a log code that never carries a message, path or body.
function errorCode(err: unknown): string {
  return err instanceof Error ? err.name : 'unknown';
}

type RecordSettings = Pick<AppSettings, 'recordRigs' | 'recordTracks'>;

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
  now(): number;
  // Record tab persistence: the Pro gated full rig list replace (returns the
  // saved settings), the generic settings patch for the track list, and the
  // loaded settings (null before the first load).
  saveRecordRigs(rigs: RecordRig[]): Promise<Pick<AppSettings, 'recordRigs'>>;
  updateSettings(patch: { recordTracks: RecordTrackSet }): Promise<void>;
  getSettings(): RecordSettings | null;
  /** ADR-0174: the Print processed mix options for these tracks — null when
   *  Print is off (the take records as before), or an error to show. */
  getPrint?(tracks: readonly RecordTrack[]): PrintResolution | null;
  /** #1942: the connected console's name for a device + channel token, or
   *  null (no console, not the console's card, or not nameable). */
  consoleName?(device: string, channels: string): ConsoleTrackName | null;
  newId(): string;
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
  // #1844: the armed inputs (the Record tab's tracks), their monitor, and
  // take playback.
  armed: RecordTrack[];
  hear: boolean;
  // Latest level per armed input (armedKey). Meter rate — components patch the
  // DOM from a subscription instead of selecting this (ADR-0005).
  levels: Record<string, ArmedLevel>;
  // #1942: names this store wrote from the console, by armedKey. A mark
  // counts only while the track still carries that exact label, so a rename,
  // a rig recall or a removal drops it (see consoleMarkFor).
  armedConsoleNamed: Record<string, { label: string; resolution: ConsoleNameResolution }>;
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
  // Whether the track monitor is running (ensureMonitor is idempotent on it).
  monitorRunning: boolean;
  start(): Promise<void>;
  stop(): Promise<void>;
  reveal(): Promise<void>;
  setMainChannels(token: string | null): void;
  setMeasurementChannels(token: string | null): void;
  arm(device: string, channels: string): Promise<void>;
  disarm(key: string): Promise<void>;
  armAll(device: string): Promise<void>;
  renameTrack(key: string, name: string): void;
  /** #1942: name tracks from the console. `onlyBlank` (the automatic fill)
   *  touches only default "Ch N" names and names it wrote itself, never a
   *  typed one. Returns how many tracks were renamed. */
  applyConsoleNames(opts: { onlyBlank: boolean }): number;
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
  // The device list changed: finish a launch restore that was waiting for it.
  onDevicesChanged(): Promise<void>;
  dismissNotice(): void;
}

type SetState = StoreApi<RecordTakeState>['setState'];
type GetState = StoreApi<RecordTakeState>['getState'];

function captureOpts(deps: RecordTakeDeps): { windowSecs: number; intervalSecs?: number } {
  const cadence = deps.getCadence();
  return captureOptsFromCadence(cadence.windowSecs, cadence.meterIntervalMs);
}

function findDevice(deps: RecordTakeDeps, device: string): LiveDevice | null {
  const dev = deps.getSources().devices.find((d) => String(d.index) === device);
  if (dev) return dev;
  console.warn('record-track', { device, code: 'device-not-found' });
  return null;
}

// The track's device inputs (record-tracks.ts trackDeviceInputs), with one
// log line when the device is gone.
function deviceInputs(deps: RecordTakeDeps, device: string | undefined): number {
  const inputs = trackDeviceInputs(deps.getSources().devices, device);
  if (inputs === DEVICE_GONE_INPUTS) console.warn('record-track', { device, code: 'device-not-found' });
  return inputs;
}

// Meter levels for the tracks still in the list (a flip, merge or removal
// changes keys; stale entries would never update again).
function keptLevels(levels: Record<string, ArmedLevel>, tracks: readonly RecordTrack[]): Record<string, ArmedLevel> {
  const keys = new Set(tracks.map((t) => armedKey(t)));
  return Object.fromEntries(Object.entries(levels).filter(([k]) => keys.has(k)));
}

async function haltPlayback(deps: RecordTakeDeps, set: SetState, get: GetState): Promise<void> {
  if (get().playback === 'stopped') return;
  set({ playback: 'stopped' });
  await deps.stopTakePlayback();
}

/** #1942: 'routed'/'assumed' when this track's label is the console name the
 *  store wrote, else null (typed, default, or changed since). */
export function consoleMarkFor(
  state: Pick<RecordTakeState, 'armedConsoleNamed'>,
  track: RecordTrack,
): ConsoleNameResolution | null {
  const mark = state.armedConsoleNamed[armedKey(track)];
  return mark && mark.label === track.label ? mark.resolution : null;
}

export function createRecordTakeStore(deps: RecordTakeDeps): UseBoundStore<StoreApi<RecordTakeState>> {
  const store = create<RecordTakeState>()((set, get) => ({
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
    armedConsoleNamed: {},
    monitorError: null,
    playback: 'stopped',
    playbackError: null,
    rigs: [],
    rigId: null,
    notice: null,
    recordDir: null,
    usedDefaultDir: false,
    monitorRunning: false,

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
      const print = deps.getPrint?.(get().armed) ?? null;
      if (print && !print.ok) {
        set({ error: print.error });
        return;
      }
      set({
        phase: 'starting', error: null, lastTake: null, sources: resolved.labels, playbackError: null,
        recordDir: null, usedDefaultDir: false,
      });
      // A take never overlaps playback of the previous one.
      await haltPlayback(deps, set, get);
      const { windowSecs, intervalSecs } = captureOpts(deps);
      // No recordDir: main writes to the recording folder (storageDir), or
      // the platform default when that folder cannot be created.
      const armed = toArmedInputs(get().armed);
      takeTrackCount = armed.length;
      let result: StartRecordTakeResult | undefined;
      try {
        result = await deps.startRecordTake({
          main: resolved.main,
          measurement: resolved.measurement,
          windowSecs,
          intervalSecs,
          ...(armed.length > 0 ? { armed } : {}),
          ...(print ? { print: print.print } : {}),
        });
      } catch (err) {
        console.warn('record-take', { action: 'start', code: errorCode(err) });
        result = undefined;
      }
      if (!result?.success) {
        set({ phase: 'idle', sources: null, error: result?.error ?? RECORD_TAKE_START_FAILED_ERROR });
        return;
      }
      set({
        phase: 'recording',
        startedAt: deps.now(),
        recordDir: result.recordDir ?? null,
        usedDefaultDir: result.usedDefaultDir === true,
      });
    },

    async stop() {
      if (get().phase !== 'recording') return;
      set({ phase: 'stopping' });
      let result: StopRecordTakeResult | undefined;
      try {
        result = await deps.stopRecordTake();
      } catch (err) {
        console.warn('record-take', { action: 'stop', code: errorCode(err) });
        result = undefined;
      }
      if (!result?.success) {
        set({ phase: 'recording', error: RECORD_TAKE_STOP_FAILED_ERROR });
        return;
      }
      const { takeDir, files } = result;
      const armedFiles = result.armed ?? [];
      // Against the tracks this take started with (merges and flips to mono
      // happen only while idle, so this is the count main was asked to record).
      const missingArmed = takeTrackCount - armedFiles.length;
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
          : {
              dir: takeDir, files, armed: armedFiles, playable: result.playable ?? false, playbackSkipped: result.playbackSkipped ?? [],
              ...(result.prints ? { prints: result.prints } : {}),
            },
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
      const dev = findDevice(deps, device);
      if (!dev) {
        set({ monitorError: ARM_DEVICE_GONE_ERROR });
        return;
      }
      const result = addTrack(get().armed, { device, deviceName: dev.name, channels }, dev.channels);
      if (!result.ok) {
        set({ monitorError: result.error });
        return;
      }
      await applyEdit(result.tracks);
    },

    async armAll(device) {
      if (get().phase !== 'idle') return;
      const dev = findDevice(deps, device);
      if (!dev) {
        set({ monitorError: ARM_DEVICE_GONE_ERROR });
        return;
      }
      const armed = addAllTracks(get().armed, device, dev.name, dev.channels);
      if (armed.length === get().armed.length) return;
      await applyEdit(armed);
    },

    // The name only reaches the stem file and session.json at record time, so
    // the running monitor is left alone.
    renameTrack(key, name) {
      if (get().phase !== 'idle') return;
      const before = get().armed;
      const armed = renameArmed(before, key, name);
      if (armed.every((t, i) => t.label === before[i].label)) return;
      userEdited();
      set({ armed });
      void persistTracks();
    },

    applyConsoleNames(opts) {
      if (get().phase !== 'idle' || !deps.consoleName) return 0;
      const state = get();
      const marks: RecordTakeState['armedConsoleNamed'] = {};
      let changed = 0;
      const armed = state.armed.map((track) => {
        const key = armedKey(track);
        const ours = consoleMarkFor(state, track) !== null;
        const name = deps.consoleName?.(track.device ?? '', track.channels) ?? null;
        const typed = track.label !== defaultTrackName(track.channels) && !ours;
        if (!name || (opts.onlyBlank && typed)) {
          if (ours) marks[key] = state.armedConsoleNamed[key];
          return track;
        }
        const label = trackName(name.label, defaultTrackName(track.channels));
        marks[key] = { label, resolution: name.resolution };
        if (label === track.label) return track;
        changed++;
        return { ...track, label };
      });
      set({ armed, armedConsoleNamed: marks });
      if (changed > 0) {
        userEdited();
        void persistTracks();
      }
      return changed;
    },

    async disarm(key) {
      if (get().phase !== 'idle') return;
      await applyEdit(disarmInput(get().armed, key));
    },

    async setHear(on) {
      // The speakers carry the armed inputs or the take, never both.
      if (on) await haltPlayback(deps, set, get);
      set({ hear: on });
      if (get().armed.length > 0) await syncMonitor();
    },

    async playTake() {
      const take = get().lastTake;
      if (get().phase !== 'idle' || !take || take.playable !== true) return;
      if (get().hear) await get().setHear(false);
      set({ playback: 'starting', playbackError: null });
      let result: OperationResult | undefined;
      try {
        result = await deps.startTakePlayback(take.dir);
      } catch (err) {
        console.warn('take-playback', { action: 'start', code: errorCode(err) });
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

    async flipWidth(key) {
      if (get().phase !== 'idle') return;
      const track = get().armed.find((t) => armedKey(t) === key);
      const result = flipTrack(get().armed, key, track ? deviceInputs(deps, track.device) : DEVICE_GONE_INPUTS);
      if (!result.ok) {
        set({ notice: result.error });
        return;
      }
      set({ notice: null });
      await applyEdit(result.tracks);
    },

    async saveRig(rawName) {
      const name = trackName(rawName, '');
      if (name === '') {
        set({ notice: RIG_NAME_REQUIRED_NOTICE });
        return;
      }
      const { armed, hear, rigs } = get();
      if (armed.length === 0) {
        set({ notice: RIG_NO_TRACKS_NOTICE });
        return;
      }
      const existing = rigs.findIndex((r) => r.name.toLocaleLowerCase() === name.toLocaleLowerCase());
      if (existing < 0 && rigs.length >= MAX_RECORD_RIGS) {
        set({ notice: RIG_LIST_FULL_NOTICE });
        return;
      }
      const rig: RecordRig = {
        id: existing >= 0 ? rigs[existing].id : deps.newId(),
        name,
        tracks: toRigTracks(armed),
        hear,
        savedAt: new Date(deps.now()).toISOString(),
      };
      const next = existing >= 0 ? rigs.map((r, i) => (i === existing ? rig : r)) : [...rigs, rig];
      const saved = await writeRigs(next, 'save');
      if (!saved) return;
      const rigId = saved.some((r) => r.id === rig.id) ? rig.id : null;
      const changed = rigId !== get().rigId;
      set({ rigs: saved, rigId, notice: null });
      if (changed) await persistTracks();
    },

    async recallRig(id) {
      if (get().phase !== 'idle') return;
      const rig = get().rigs.find((r) => r.id === id);
      if (!rig) {
        set({ notice: RIG_GONE_NOTICE });
        return;
      }
      userEdited();
      // Hear stays off on recall, as at launch (live mics near speakers).
      applyRestore(rig.tracks, rig.id, 'recall');
      // The saved list keeps the rig's full track list, so a partial recall
      // (a device not connected yet) never shrinks what is restored next launch.
      await Promise.all([
        writeTrackSet({ tracks: rig.tracks, rigId: rig.id }),
        syncMonitor(),
      ]);
    },

    async deleteRig(id) {
      const { rigs } = get();
      if (!rigs.some((r) => r.id === id)) return;
      const saved = await writeRigs(rigs.filter((r) => r.id !== id), 'delete');
      if (!saved) return;
      const forget = get().rigId === id;
      set({ rigs: saved, notice: null, ...(forget ? { rigId: null } : {}) });
      if (forget) await persistTracks();
    },

    async hydrate() {
      const settings = deps.getSettings();
      if (!settings) {
        console.warn('record-tracks', { action: 'hydrate', code: 'no-settings' });
        return;
      }
      set({ rigs: settings.recordRigs });
      if (hydrated) return;
      hydrated = true;
      // A track list the user already built wins over the saved one.
      if (get().armed.length > 0 || get().phase !== 'idle') return;
      const saved = settings.recordTracks;
      if (saved.tracks.length === 0) return;
      pendingRestore = saved;
      await resolvePending();
    },

    async ensureMonitor() {
      monitorWanted = true;
      await resolvePending();
      if (get().monitorRunning || get().armed.length === 0) return;
      await syncMonitor();
    },

    async suspendMonitor() {
      monitorWanted = false;
      // A start still awaiting main (mic prompt, spawn) is stopped too: main's
      // stop overtakes it, and its late result is ignored (monitorGeneration).
      if (!get().monitorRunning && monitorStarts === 0) return;
      monitorGeneration++;
      set({ monitorRunning: false, hear: false, levels: {} });
      await stopMonitor('suspend');
    },

    async onDevicesChanged() {
      await resolvePending();
    },

    dismissNotice() {
      set({ notice: null });
    },
  }));

  // ── Record tab internals (closures over this store's set/get) ──

  // Track count the running take was started with (missing stem check).
  let takeTrackCount = 0;
  // hydrate runs its restore once; a saved list waiting for the device list;
  // whether the Record tab wants the monitor (ensureMonitor) or suspended it.
  let hydrated = false;
  let pendingRestore: RecordTrackSet | null = null;
  let monitorWanted = false;
  // Bumped by every monitor sync and suspend, so a start that main finishes
  // after a newer sync or a suspend never writes its stale outcome; and the
  // starts still awaiting main.
  let monitorGeneration = 0;
  let monitorStarts = 0;

  async function stopMonitor(action: 'stop' | 'suspend'): Promise<void> {
    try {
      await deps.stopRecordMonitor();
    } catch (err) {
      console.warn('record-monitor', { action, code: errorCode(err) });
    }
  }

  // #1844: point the monitor at the current armed inputs + Hear choice: meters
  // for every armed input, speaker output only when hearing. Nothing armed = no
  // monitor.
  async function syncMonitor(): Promise<void> {
    const generation = ++monitorGeneration;
    const { armed, hear } = store.getState();
    if (armed.length === 0) {
      store.setState({ levels: {}, monitorRunning: false });
      await stopMonitor('stop');
      return;
    }
    let result: StartRecordTakeResult | undefined;
    monitorStarts++;
    try {
      result = await deps.startRecordMonitor({ inputs: toArmedInputs(armed), hear, ...captureOpts(deps) });
    } catch (err) {
      console.warn('record-monitor', { action: 'start', code: errorCode(err) });
      result = undefined;
    } finally {
      monitorStarts--;
    }
    if (generation !== monitorGeneration) return;
    if (!result?.success) {
      store.setState({ hear: false, monitorRunning: false, monitorError: result?.error ?? RECORD_MONITOR_FAILED_ERROR });
      return;
    }
    store.setState({ monitorError: null, monitorRunning: true });
  }

  function userEdited(): void {
    // A user edit replaces any launch restore still waiting for devices.
    pendingRestore = null;
  }

  async function writeTrackSet(trackSet: RecordTrackSet): Promise<void> {
    try {
      await deps.updateSettings({ recordTracks: trackSet });
    } catch (err) {
      console.warn('record-tracks', { action: 'persist', code: errorCode(err) });
    }
  }

  function persistTracks(): Promise<void> {
    return writeTrackSet({ tracks: toRigTracks(store.getState().armed), rigId: store.getState().rigId });
  }

  // One user edit of the list: keep meters for surviving tracks, persist, and
  // point the monitor at the new list.
  async function applyEdit(tracks: RecordTrack[]): Promise<void> {
    userEdited();
    const keys = new Set(tracks.map((t) => armedKey(t)));
    const marks = Object.fromEntries(Object.entries(store.getState().armedConsoleNamed).filter(([key]) => keys.has(key)));
    store.setState({ armed: tracks, levels: keptLevels(store.getState().levels, tracks), armedConsoleNamed: marks });
    await Promise.all([persistTracks(), syncMonitor()]);
  }

  async function writeRigs(rigs: RecordRig[], action: 'save' | 'delete'): Promise<RecordRig[] | null> {
    try {
      return (await deps.saveRecordRigs(rigs)).recordRigs;
    } catch (err) {
      console.warn('record-rigs', { action, code: errorCode(err) });
      store.setState({ notice: action === 'save' ? RIG_SAVE_FAILED_NOTICE : RIG_DELETE_FAILED_NOTICE });
      return null;
    }
  }

  // Resolve saved tracks onto today's devices, Hear off, with a notice for
  // what was skipped. Never writes anything.
  function applyRestore(saved: RecordTrackSet['tracks'], rigId: string | null, kind: RestoreKind): void {
    const resolved = resolveRigTracks(saved, deps.getSources().devices);
    store.setState({
      armed: resolved.tracks,
      hear: false,
      levels: {},
      rigId,
      notice: restoreNotice(resolved, saved.length, kind),
    });
  }

  // Finish a launch restore once devices are listed; start the monitor if
  // the Record tab already asked for it.
  async function resolvePending(): Promise<void> {
    if (!pendingRestore || deps.getSources().devices.length === 0) return;
    const saved = pendingRestore;
    pendingRestore = null;
    applyRestore(saved.tracks, saved.rigId, 'restore');
    if (monitorWanted && store.getState().armed.length > 0) await syncMonitor();
  }

  return store;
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
  now: () => Date.now(),
  saveRecordRigs: async (rigs) => {
    const settings = await getSoundBuddy().saveRecordRigs(rigs);
    useSettingsStore.setState({ settings });
    return settings;
  },
  updateSettings: (patch) => useSettingsStore.getState().updateSettings(patch),
  getSettings: () => useSettingsStore.getState().settings,
  newId: () => crypto.randomUUID(),
  startRecordMonitor: (opts) => getSoundBuddy().startRecordMonitor(opts),
  stopRecordMonitor: () => getSoundBuddy().stopRecordMonitor(),
  onRecordMonitorEvent: (cb) => getSoundBuddy().onRecordMonitorEvent(cb),
  startTakePlayback: (takeDir) => getSoundBuddy().startTakePlayback(takeDir),
  stopTakePlayback: () => getSoundBuddy().stopTakePlayback(),
  onTakePlaybackEvent: (cb) => getSoundBuddy().onTakePlaybackEvent(cb),
  getPrint: (tracks) => useRecordPrintStore.getState().printForTake(tracks),
  consoleName: (device, channels) => {
    const map = useConsoleCardMapStore.getState();
    if (map.ip === null || map.ip !== useConsoleStore.getState().selectedIp) return null;
    const deviceName = useLiveCaptureStore.getState().devices.find((d) => String(d.index) === device)?.name ?? '';
    return consoleNameForDevice(map.channels, deviceName, channels);
  },
});

// A launch restore waits for the device list (hydrate can run before the
// first list-devices lands); finish it when the list changes.
useLiveCaptureStore.subscribe((state, prev) => {
  if (state.devices !== prev.devices) void useRecordTakeStore.getState().onDevicesChanged();
});
/* c8 ignore stop */
