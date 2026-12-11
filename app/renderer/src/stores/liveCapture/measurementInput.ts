// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Measurement Input: the secondary measurement-device stream, its status
// machine and its own window buffer (liveCaptureStore slice; code still says
// "secondary measurement", see docs/domain/glossary.md).

import { useSettingsStore } from '../settingsStore';
import {
  deviceListView,
  type LiveEvent,
  type ChannelWindowData,
  type ListDevicesResult,
} from '../../live-capture-panel';
import {
  measurementDeviceArg,
  applyStartResult,
  applyStreamEnded,
  reconnectDecision,
  type SecondaryMeasurementState,
  type StartCaptureOpts,
} from '../../measurement-device-state';
import { LIVE_WINDOWS_CAP } from './capture';
import type { LiveCaptureApi, LiveCaptureGet, LiveCaptureSet } from './types';

export interface MeasurementInputSlice {
  // Experimental secondary measurement-device source (#460, ADR 0003). Fully
  // independent of the board capture above: its own status machine and its own
  // rolling window buffer (channel 0 = the room mic). All transitions go
  // through the pure helpers in measurement-device-state.ts.
  secondaryMeasurement: SecondaryMeasurementState;
  secondaryWindows: LiveEvent[];
  // The most recent measurement tick's channels (meter cadence — mirrors
  // lastLiveChannels for the board), so the EQ pane's Room slot (#460 visual
  // swap) moves at tick rate instead of the slower window cadence. Cleared on
  // start/stop so a stale reading can't leak across device switches.
  lastMeasurementChannels: ChannelWindowData[] | null;

  setSecondaryDeviceName(name: string): void;
  startSecondaryMeasurement(opts: StartCaptureOpts): Promise<void>;
  stopSecondaryMeasurement(): Promise<void>;
  pollSecondaryReconnect(opts: StartCaptureOpts): Promise<boolean>;
  bindMeasurementEvents(): void;
}

export function createMeasurementInputSlice(
  set: LiveCaptureSet,
  get: LiveCaptureGet,
  getApi: () => LiveCaptureApi,
): MeasurementInputSlice {
  return {
    secondaryMeasurement: { status: 'off', deviceName: '' },
    secondaryWindows: [],
    lastMeasurementChannels: null,

    // ── Secondary measurement source (#460) ──────────────────────────────────

    // Set (or clear with '') the preferred device and persist it by NAME so it
    // survives restart and disconnect/reconnect cycles — mirrors setStripLabel's
    // write path (#482). The running stream, if any, is left untouched here;
    // callers drive start/stop separately. The opened name belonged to the old
    // source, so it is dropped until the next stream reports its own.
    setSecondaryDeviceName(name) {
      set((state) => {
        const next = { ...state.secondaryMeasurement, deviceName: name };
        delete next.openedDeviceName;
        return { secondaryMeasurement: next };
      });
      void useSettingsStore.getState().updateSettings({ measurementDeviceName: name });
    },

    // Start the secondary stream for the currently-remembered device. Resolving
    // the persisted NAME to a live index can fail (device absent) — that is a
    // surfaced 'disconnected' state with NO API call and NO fallback to the
    // board source, per ADR 0003. #1646: an empty name (no device ever chosen)
    // starts the system default input instead — Analyze's Live default.
    async startSecondaryMeasurement(opts) {
      const { deviceName } = get().secondaryMeasurement;
      const device = measurementDeviceArg(get().devices, deviceName);
      if (device === null) {
        set({
          secondaryMeasurement: { status: 'disconnected', deviceName },
          secondaryWindows: [],
          lastMeasurementChannels: null,
        });
        return;
      }
      set({
        secondaryMeasurement: { status: 'starting', deviceName },
        secondaryWindows: [],
        lastMeasurementChannels: null,
      });
      const result = (await getApi().startMeasurement({
        device,
        windowSecs: opts.windowSecs,
        intervalSecs: opts.intervalSecs,
        ...(opts.channel !== undefined ? { channel: opts.channel } : {}),
      })) as { success: boolean; micAccess?: string; error?: string };
      set((state) => ({ secondaryMeasurement: applyStartResult(state.secondaryMeasurement, result) }));
    },

    // Explicit stop — clears only the running stream and its window buffer, not
    // the persisted device preference (so re-selecting resumes the same device).
    async stopSecondaryMeasurement() {
      await getApi().stopMeasurement();
      set((state) => ({
        secondaryMeasurement: { status: 'off', deviceName: state.secondaryMeasurement.deviceName },
        secondaryWindows: [],
        lastMeasurementChannels: null,
      }));
    },

    // One reconnect-poll tick (#460, #724): re-enumerate devices, and if the
    // remembered device has reappeared, restart the stream via the existing
    // startSecondaryMeasurement action. Mirrors inline-app.js's old
    // startSecondaryReconnectPoll interval body; the setInterval scheduling
    // itself now lives in SecondaryMeasurementPanel.tsx.
    async pollSecondaryReconnect(opts) {
      const result = (await getApi().listDevices()) as ListDevicesResult;
      const view = deviceListView(result);
      set({ devices: view.devices });
      const decision = reconnectDecision(get().secondaryMeasurement, view.devices);
      if (decision.shouldRestart) {
        await get().startSecondaryMeasurement(opts);
      }
      return decision.shouldRestart;
    },

    // Bind the separate measurement-event channel (ADR 0003 namespacing). An
    // unexpected end flags 'disconnected'; error payloads store the error; every
    // channel-carrying tick refreshes lastMeasurementChannels (the EQ pane's
    // meter-cadence Room reading, #460 visual swap); window ticks buffer into
    // secondaryWindows with the same cap as the board buffer.
    bindMeasurementEvents() {
      getApi().onMeasurementEvent((data) => {
        const evt = data as
          | (LiveEvent & { error?: string; measurementEnded?: boolean })
          | { error: string }
          | { measurementEnded: boolean }
          | null;
        if (!evt) return;
        if ((evt as { measurementEnded?: boolean }).measurementEnded) {
          set((state) => ({ secondaryMeasurement: applyStreamEnded(state.secondaryMeasurement, false) }));
          return;
        }
        if ((evt as { error?: string }).error) {
          set({ lastError: (evt as { error: string }).error });
          return;
        }
        // stream.py names the input it opened once at start (the label shows it
        // on the system default). A malformed one leaves the label as it was.
        const device = evt as { type?: string; name?: unknown };
        if (device.type === 'device') {
          if (typeof device.name !== 'string') {
            console.warn(`measurement-event: device event ignored (name is ${typeof device.name})`);
            return;
          }
          const openedDeviceName = device.name;
          set((state) => ({ secondaryMeasurement: { ...state.secondaryMeasurement, openedDeviceName } }));
          return;
        }
        const tick = evt as LiveEvent;
        if (tick.channels && tick.channels.length > 0) {
          set({ lastMeasurementChannels: tick.channels });
        }
        if (tick.type === 'window' || typeof (tick as { window?: number }).window === 'number') {
          set((state) => {
            const next = [...state.secondaryWindows, tick];
            if (next.length > LIVE_WINDOWS_CAP) next.shift();
            return { secondaryWindows: next };
          });
        }
      });
    },
  };
}
