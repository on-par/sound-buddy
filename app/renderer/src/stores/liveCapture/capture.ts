// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Capture: capture config, the board capture transport (start/stop/monitor
// restart and its transient phases), and the live tick/window buffer fed by
// the live-event channel (liveCaptureStore slice).

import type { StartLiveOpts } from '../../../../electron/ipc/api';
import type { LiveEvent, WindowData, LiveMeterChannel } from '../../live-capture-panel';
import {
  captureOptsFromCadence,
  DEFAULT_METER_INTERVAL_MS,
  DEFAULT_WINDOW_SECS,
  type StartCaptureOpts,
} from '../../measurement-device-state';
import { monitorRestartAllowed } from '../../live-workspace-view';
import { createMainsHumTracker, advanceMainsHumTracker, type MainsHumTracker } from '../../mains-hum-warnings';
import { getArmState } from './windowHelpers';
import type { LiveCaptureApi, LiveCaptureGet, LiveCaptureSet, LiveCaptureState } from './types';

// Rolling live-window buffer cap — mirrors the inline `if (liveWindows.length
// > 10) liveWindows.shift()` (#208's report-card source).
export const LIVE_WINDOWS_CAP = 10;

export const STOP_CAPTURE_FAILED_ERROR = 'Could not stop live capture. Press Stop again; if the meters keep running, quit and reopen Sound Buddy.';

export interface StartCaptureResult {
  success: boolean;
  error?: string;
}

export interface StopCaptureResult {
  success: boolean;
  sessionDir: string | null;
}

export interface CaptureSlice {
  liveMode: 'monitor' | 'record';
  recordDir: string;

  // Capture-cadence sliders (#725), ported off inline-app.js's static
  // #meter-interval/#window-secs DOM-owned inputs — same home as the other
  // capture-config fields above (liveMode, recordDir).
  meterIntervalMs: number;
  windowSecs: number;

  isCapturing: boolean;
  // Transient: true only while a running monitor session is being promoted to
  // a recording (#458) — mirrors inline-app.js's old capturePromoting module
  // var, now store-owned (TD-001 slice 6c, #701) so LiveControls can render
  // the transport's "Starting…" state without prematurely flipping liveMode.
  promoting: boolean;
  // Transient: true only for the duration of stopLiveCapture's stopCapture()
  // await (#729) — mirrors `promoting` for the same reason, giving the
  // top-bar RecordButton (and #live-stop-btn) a genuine "Stopping…" state
  // instead of jumping straight from recording to idle. Cleared in a
  // `finally` by runStopCeremony (#1383) so a rejected stop-live IPC or a
  // throwing bridge hook can never wedge the transport in this phase.
  stopping: boolean;
  // Transient: true for the whole record→monitor demote (#847) — from just
  // before stopLiveCapture's stopCapture() until the resumed monitor session
  // has started. isCapturing is false for the stop IPC's duration, but the
  // Live tab is still monitoring by ADR-0015's contract, so the board must
  // keep rendering live — see boardRunning() in live-workspace-view.ts.
  demoting: boolean;

  liveWindows: WindowData[];
  lastTick: LiveEvent | null;
  lastLiveChannels: LiveMeterChannel[] | null;
  // Per-strip mains-hum persistence + published warnings (#1392), advanced
  // once per window tick, never per meter tick — see bindIpcEvents' window
  // branch and mains-hum-warnings.ts.
  mainsHum: MainsHumTracker;
  // Bumped whenever a tick's channel count differs from the previous tick's
  // — the island's cue to re-render the board shape instead of patch it.
  boardShapeVersion: number;
  lastError: string | null;

  setLiveMode(mode: 'monitor' | 'record'): void;
  setRecordDir(dir: string): void;
  setMeterIntervalMs(ms: number): void;
  setWindowSecs(secs: number): void;

  startCapture(opts: StartCaptureOpts): Promise<StartCaptureResult | undefined>;
  stopCapture(): Promise<StopCaptureResult | undefined>;
  // #1403: apply a channel-set edit (Mode/Source/Add track) to a RUNNING
  // monitor session by bouncing stream.py with the current tokens. Never runs
  // the LiveControls stop/start ceremony or the capture-lifecycle hooks —
  // this is a routing edit, not a session boundary. No-op unless
  // monitorRestartAllowed(); overlapping calls coalesce to one follow-up.
  restartMonitorCapture(): Promise<StartCaptureResult | undefined>;
  // Direct setter for isCapturing (TD-001 slice 6c, #701) — used by the
  // still-inline capture orchestration (playhead/waveform/rig side effects
  // that can't yet route through the async startCapture/stopCapture actions)
  // so isCapturing flips synchronously at the same point inline-app.js's old
  // `liveRunning = true/false` did.
  setRunning(running: boolean): void;
  setPromoting(promoting: boolean): void;
  setStopping(stopping: boolean): void;
  setDemoting(demoting: boolean): void;
  clearLiveWindows(): void;
  // A device switch (selectDevice/loadDevices) re-seeds channelConfig for the
  // new device, but the previous device's most-recent tick snapshot isn't
  // cleared by those actions (it's tick-ingestion state, owned by
  // bindIpcEvents) — call this alongside them so a stale reading can't leak
  // into the EQ pane / #39 label fallback for the new device (TD-001 slice
  // 6c, #701).
  clearLastLiveChannels(): void;
  bindIpcEvents(): void;
}

export function createCaptureSlice(
  set: LiveCaptureSet,
  get: LiveCaptureGet,
  getApi: () => LiveCaptureApi,
): CaptureSlice {
  // #1403: restartMonitorCapture's in-flight promise + a "one more please" flag
  // — closure state (not store state) so overlapping restart requests coalesce
  // to at most one follow-up run instead of racing stopLive/startLive pairs.
  let monitorRestart: Promise<StartCaptureResult | undefined> | null = null;
  let monitorRestartQueued = false;
  const RESTART_STOP_FAILED = 'Could not apply the routing change: the live stream did not stop. Press Record then Stop, or quit and reopen Sound Buddy.';
  const RESTART_START_FAILED = 'Could not restart live monitoring after the routing change. Press the Record button to start again.';
  return {
    liveMode: 'monitor',
    recordDir: '',

    meterIntervalMs: DEFAULT_METER_INTERVAL_MS,
    windowSecs: DEFAULT_WINDOW_SECS,

    isCapturing: false,
    promoting: false,
    stopping: false,
    demoting: false,

    liveWindows: [],
    lastTick: null,
    lastLiveChannels: null,
    mainsHum: createMainsHumTracker(),
    boardShapeVersion: 0,
    lastError: null,

    setLiveMode(mode) {
      set({ liveMode: mode === 'record' ? 'record' : 'monitor' });
    },

    setRecordDir(dir) {
      set({ recordDir: dir });
    },

    // No settings-persistence call here — this preserves "no persistence for
    // the raw slider value" exactly as today; only the rig Save/Save As path
    // persists these (rigStore.ts's currentLiveSnapshotInput/applyRigById).
    setMeterIntervalMs(ms) {
      set({ meterIntervalMs: ms });
    },

    setWindowSecs(secs) {
      set({ windowSecs: secs });
    },

    async startCapture(opts) {
      if (get().isCapturing) return undefined;
      set({ isCapturing: true, liveWindows: [], mainsHum: createMainsHumTracker() });
      const state = get();
      const arm = getArmState();
      const payload: StartLiveOpts = {
        device: state.selectedDevice || undefined,
        channels: arm.allTokens(state.channelConfig),
        windowSecs: opts.windowSecs,
        intervalSecs: opts.intervalSecs,
        mode: state.liveMode,
        recordDir: state.recordDir || undefined,
        arm: state.liveMode === 'record' ? arm.armedTokens(state.channelConfig) : undefined,
        // Record mode: carry display labels into stem filenames + session.json (#482).
        labels:
          state.liveMode === 'record'
            ? state.channelConfig.map((s) => (s.label ?? '').trim())
            : undefined,
      };
      const result = (await getApi().startLive(payload)) as StartCaptureResult;
      if (!result.success) {
        set({ isCapturing: false });
        return result;
      }
      return result;
    },

    async stopCapture() {
      // #1383: isCapturing flips false synchronously (the bridged
      // onCaptureStopping side effects are ordered against that flip), but a
      // stop that never reached the child must not leave the renderer
      // claiming an idle board over a live stream.py process — restore the
      // flag and report it instead.
      const wasCapturing = get().isCapturing;
      set({ isCapturing: false });
      try {
        const result = (await getApi().stopLive()) as StopCaptureResult;
        if (!result?.success) {
          set({
            isCapturing: wasCapturing,
            lastError: STOP_CAPTURE_FAILED_ERROR,
          });
          return { success: false, sessionDir: null };
        }
        return result;
      } catch (err) {
        set({
          isCapturing: wasCapturing,
          lastError: `Could not stop live capture: ${String(err)}. Press Stop again; if the meters keep running, quit and reopen Sound Buddy.`,
        });
        return { success: false, sessionDir: null };
      }
    },

    async restartMonitorCapture() {
      if (monitorRestart) { monitorRestartQueued = true; return monitorRestart; }
      const run = async (): Promise<StartCaptureResult | undefined> => {
        let result: StartCaptureResult | undefined;
        do {
          monitorRestartQueued = false;
          const state = get();
          if (!monitorRestartAllowed(state)) return undefined;
          const stop = (await getApi().stopLive()) as StopCaptureResult | undefined;
          if (stop && !stop.success) {
            set({ lastError: RESTART_STOP_FAILED });
            return { success: false, error: RESTART_STOP_FAILED };
          }
          const next = get();
          const opts = captureOptsFromCadence(next.windowSecs, next.meterIntervalMs);
          set({ liveWindows: [], lastLiveChannels: null });
          result = (await getApi().startLive({
            device: next.selectedDevice || undefined,
            channels: getArmState().allTokens(next.channelConfig),
            windowSecs: opts.windowSecs,
            intervalSecs: opts.intervalSecs,
            mode: 'monitor',
            recordDir: next.recordDir || undefined,
            arm: undefined,
            labels: undefined,
          })) as StartCaptureResult;
          if (!result.success) {
            set({ isCapturing: false, lastError: result.error || RESTART_START_FAILED });
            return result;
          }
        } while (monitorRestartQueued);
        return result;
      };
      monitorRestart = run().finally(() => { monitorRestart = null; monitorRestartQueued = false; });
      return monitorRestart;
    },

    setRunning(running) {
      set({ isCapturing: running });
    },

    setPromoting(promoting) {
      set({ promoting });
    },

    setStopping(stopping) {
      set({ stopping });
    },

    setDemoting(demoting) {
      set({ demoting });
    },

    clearLiveWindows() {
      set({ liveWindows: [] });
    },

    clearLastLiveChannels() {
      set({ lastLiveChannels: null, mainsHum: createMainsHumTracker() });
    },

    bindIpcEvents() {
      getApi().onLiveEvent((data) => {
        const evt = data as
          | (LiveEvent & { error?: string })
          | { error: string }
          | null;
        if (!evt || (evt as { error?: string }).error) {
          set({ lastError: (evt as { error?: string })?.error ?? null });
          return;
        }
        // 'peaks' frames (#520, ADR 0004) carry no channels — they're the DAW
        // waveform lane's data, consumed separately by the daw-shell-runtime
        // module's own onLiveEvent listener (TD-001 slice 6j, #713). Letting
        // one become lastTick blanks the live meter/EQ panel to "Waiting for
        // live audio…" every time one arrives, flickering the board at the
        // tick rate (#720). The once-per-start 'device' line carries no
        // channels either, so it must not become lastTick for the same reason.
        const evtType = (evt as { type?: string }).type;
        if (evtType === 'peaks' || evtType === 'device') return;
        const tick = evt as LiveEvent;
        const channels = tick.channels;
        set((state) => {
          const patch: Partial<LiveCaptureState> = { lastTick: tick };
          if (channels) {
            patch.lastLiveChannels = channels;
            if (!state.lastLiveChannels || state.lastLiveChannels.length !== channels.length) {
              patch.boardShapeVersion = state.boardShapeVersion + 1;
            }
          }
          return patch;
        });
        if (tick.type === 'window' || typeof (tick as { window?: number }).window === 'number') {
          const windowTick = tick as WindowData;
          set((state) => {
            const next = [...state.liveWindows, windowTick];
            if (next.length > LIVE_WINDOWS_CAP) next.shift();
            return {
              liveWindows: next,
              mainsHum: advanceMainsHumTracker(state.mainsHum, windowTick.channels ?? []),
            };
          });
        }
      });
    },
  };
}
