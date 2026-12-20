// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Single source of truth for the Virtual Soundcheck playback tab (TD-001
// slice 6d, #702): session/device/routing/transport state, ported from
// inline-app.js's sc* module vars and function family (scManifest/
// scSessionDir/scRoutes/scDeviceChannels/scPlaying, scLoadDevices/
// scChooseSession/scPlay/scStop/the sb.onPlaybackEvent handler). Follows
// liveCaptureStore.ts's factory pattern — an injected API so side effects
// stay testable — and reads the pure playback-routing.js classic-script off
// `window` via soundcheck-panel.ts's typed accessor, same convention as
// liveCaptureStore.ts's armState/groupState/rigKind reads. `lastElapsedTick`
// is a bypass field (ADR-0005): soundcheck-transport-controller.ts reads it
// directly and patches the DOM, never through a React re-render. The per-track
// meter stream was dropped in #760 — the playback view is tracks + playhead
// only, so the 'level' playback-event branch no longer exists.

import { create } from 'zustand';
import { getSoundBuddy } from '../useElectron';
import { useSpectrumStore } from './spectrumStore';
import type {
  PlaybackApi,
  DialogApi,
  GenerateSessionPeaksResult,
  RecordedSessionSummary,
  SessionPeaksDto,
  SessionMixDto,
} from '../../../electron/ipc/api';
import {
  outputDeviceListView,
  mixdownNoticeText,
  getPlaybackRouting,
  sameTrackShape,
  applyBusRoutes,
  type SessionManifest,
  type SoundcheckOutputDevice,
} from '../soundcheck-panel';
import { useSettingsStore } from './settingsStore';
import { useSessionMixStore } from './sessionMixStore';

/** The slice of the session mixer (ADR-0173) the transport needs: which mix
 *  to play (undefined = mixer off, route mode) and loading a session's mix. */
export interface SoundcheckMixer {
  playbackMix(): SessionMixDto | undefined;
  load(sessionDir: string): Promise<void>;
}

const defaultMixer = (): SoundcheckMixer => useSessionMixStore.getState();

export const STOP_BEFORE_LOAD_MESSAGE = 'Stop playback before loading a different session.';
export const READ_SESSION_FAILED_MESSAGE = 'Could not read that session.';
export const START_PLAYBACK_FAILED_MESSAGE = 'Could not start playback.';

export type SoundcheckApi = Pick<
  PlaybackApi,
  | 'listOutputDevices'
  | 'startPlayback'
  | 'stopPlayback'
  | 'setPlaybackRoutes'
  | 'readSession'
  | 'listRecordedSessions'
  | 'onPlaybackEvent'
  | 'generateSessionPeaks'
> &
  Pick<DialogApi, 'openDirDialog'>;

export interface SoundcheckState {
  manifest: SessionManifest | null;
  sessionDir: string | null;
  recordedSessions: RecordedSessionSummary[];
  recordedSessionsLoaded: boolean;
  routes: number[][];
  devices: SoundcheckOutputDevice[];
  devicesLoaded: boolean;
  selectedDevice: string;
  deviceChannels: number;
  master: boolean;
  playing: boolean;
  looping: boolean;
  elapsedText: string | null;
  mixdownNotice: string | null;
  statusMessage: string | null;
  lastElapsedTick: { elapsed: number; duration: number } | null;
  // Per-track waveform peaks (#734), generated in the background after a
  // successful read-session. Auxiliary: generation failure is silent and never
  // blocks the soundcheck workflow (story 3 renders these, not this slice).
  peaks: SessionPeaksDto | null;
  peaksStatus: 'idle' | 'generating' | 'ready' | 'error';

  loadDevices(): Promise<void>;
  loadRecordedSessions(): Promise<void>;
  selectDevice(value: string): void;
  loadSession(sessionDir: string): Promise<boolean>;
  chooseSession(): Promise<void>;
  setRoute(trackIndex: number, base: number): void;
  setMaster(master: boolean): void;
  play(): Promise<void>;
  toggleLoop(): void;
  returnToStart(): Promise<void>;
  seekTo(seconds: number): Promise<void>;
  stop(): Promise<void>;
  resetTransport(): void;
  bindIpcEvents(): void;
}

// The selected output device's channel count (0 = default output/unknown) —
// port of scSyncDeviceChannels's `<select>` dataset lookup, now reading
// devices[].channels off state instead of an option's dataset.ch.
function deviceChannelsFor(selectedValue: string, devices: SoundcheckOutputDevice[]): number {
  const dev = devices.find((d) => String(d.index) === selectedValue);
  return dev ? dev.channels : 0;
}

interface PlaybackEventData {
  error?: string;
  type?: string;
  active?: boolean;
  elapsed?: number;
  duration?: number;
  requiredChannels?: number;
  outputChannels?: number;
}

export function createSoundcheckStore(getApi: () => SoundcheckApi, getMixer: () => SoundcheckMixer = defaultMixer) {
  function withMix(): { mix?: SessionMixDto } {
    const mix = getMixer().playbackMix();
    return mix ? { mix } : {};
  }

  return create<SoundcheckState>()((set, get) => ({
    manifest: null,
    sessionDir: null,
    recordedSessions: [],
    recordedSessionsLoaded: false,
    routes: [],
    devices: [],
    devicesLoaded: false,
    selectedDevice: '',
    deviceChannels: 0,
    master: false,
    playing: false,
    looping: false,
    elapsedText: null,
    mixdownNotice: null,
    statusMessage: null,
    lastElapsedTick: null,
    peaks: null,
    peaksStatus: 'idle',

    async loadDevices() {
      const result = await getApi().listOutputDevices();
      const view = outputDeviceListView(result);
      const deviceChannels = deviceChannelsFor(get().selectedDevice, view.devices);
      set({
        devices: view.devices,
        devicesLoaded: true,
        deviceChannels,
        mixdownNotice: mixdownNoticeText(get().manifest, get().routes, deviceChannels, get().master),
      });
    },

    async loadRecordedSessions() {
      if (get().recordedSessionsLoaded) return;
      // Mark before awaiting so a second render cannot start a duplicate
      // discovery request while the first one is in flight.
      set({ recordedSessionsLoaded: true });
      try {
        const result = await getApi().listRecordedSessions() as { success?: boolean; sessions?: RecordedSessionSummary[] } | null;
        set({ recordedSessions: result?.success && Array.isArray(result.sessions) ? result.sessions : [] });
      } catch {
        // Discovery is optional picker data; an unavailable root remains an
        // empty usable picker rather than an error/retry loop.
        set({ recordedSessions: [] });
      }
    },

    selectDevice(value) {
      const deviceChannels = deviceChannelsFor(value, get().devices);
      set({
        selectedDevice: value,
        deviceChannels,
        mixdownNotice: mixdownNoticeText(get().manifest, get().routes, deviceChannels, get().master),
      });
    },

    async loadSession(dir) {
      if (get().playing) {
        set({ statusMessage: STOP_BEFORE_LOAD_MESSAGE });
        return false;
      }
      const result = (await getApi().readSession(dir)) as { success?: boolean; error?: string; manifest?: SessionManifest } | null;
      if (!result || !result.success) {
        set({ statusMessage: (result && result.error) || READ_SESSION_FAILED_MESSAGE });
        return false;
      }
      const manifest = result.manifest ?? null;
      const prev = get();
      // #755: re-importing the same session with an unchanged track layout must
      // preserve the routing the user set via setRoute — only reseed defaults
      // for a new session or a changed track shape.
      const keepPriorRoutes =
        manifest !== null && dir === prev.sessionDir && sameTrackShape(prev.manifest, manifest);
      // #756: on the route-(re)seed path only, layer the persisted saved-bus
      // routing over the seeded defaults so always-the-same tracks (e.g. an
      // "AG" stem) auto-route to their saved outputs. The keepPriorRoutes
      // branch is byte-unchanged (ADR-0012) — bus matching never clobbers the
      // user's manual setRoute overrides.
      const buses = useSettingsStore.getState().settings?.soundcheckBuses || [];
      const routes = manifest
        ? keepPriorRoutes
          ? prev.routes
          : applyBusRoutes(manifest.tracks, getPlaybackRouting().defaultRoutes(manifest.tracks), buses)
        : [];
      set({
        statusMessage: null,
        sessionDir: dir,
        manifest,
        routes,
        mixdownNotice: mixdownNoticeText(manifest, routes, prev.deviceChannels, prev.master),
        lastElapsedTick: { elapsed: 0, duration: 0 },
        looping: false,
      });
      // The session's mix.json (ADR-0173) loads beside the manifest; it never
      // blocks or fails the session load (load() reports its own errors).
      void getMixer().load(dir);

      // #734: trigger background per-track waveform-peak generation after a
      // successful read-session. The manifest/routes are already set above, so
      // the load itself never blocks on the (minutes-scale for a full-length
      // session) decode. Failure is deliberately SILENT — waveform is an
      // auxiliary background artifact and must not clobber the workflow's
      // statusMessage or block soundcheck.
      set({ peaks: null, peaksStatus: 'generating' });
      const peaksResult = (await getApi().generateSessionPeaks(dir)) as GenerateSessionPeaksResult | null | undefined;
      if (peaksResult?.success) {
        set({ peaks: peaksResult.peaks, peaksStatus: 'ready' });
      } else {
        set({ peaksStatus: 'error' });
      }
      return true;
    },

    async chooseSession() {
      const dir = await getApi().openDirDialog();
      if (!dir) return;
      await get().loadSession(dir);
    },

    setRoute(trackIndex, base) {
      const state = get();
      const track = state.manifest?.tracks[trackIndex];
      if (!track) return;
      const nextRoute = track.kind === 'stereo' ? [base, base + 1] : [base];
      const routes = state.routes.map((r, i) => (i === trackIndex ? nextRoute : r));
      set({ routes, mixdownNotice: mixdownNoticeText(state.manifest, routes, state.deviceChannels, state.master) });
      // Hot-swap while playing (#759): push the FULL routing spec to the
      // running playback.py (idempotent, last-wins) so audio actually moves.
      // zustand `set` is synchronous, so `get().playing` reflects the new
      // state here. Nothing is sent while stopped — the next play() already
      // sends the full spec via startPlayback.
      // While the session mixer drives playback, routes don't apply live —
      // playback.py would reject them; the mixer's outputs are the routing.
      if (get().playing && !getMixer().playbackMix()) {
        void getApi().setPlaybackRoutes({ route: getPlaybackRouting().routeSpec(routes) });
      }
    },

    setMaster(master) {
      const state = get();
      set({ master, mixdownNotice: mixdownNoticeText(state.manifest, state.routes, state.deviceChannels, master) });
    },

    async play() {
      const state = get();
      if (!state.manifest) return;
      set({ statusMessage: null });
      const startOffsetSecs = state.lastElapsedTick?.elapsed ?? 0;
      const result = (await getApi().startPlayback({
        sessionDir: state.sessionDir ?? '',
        device: state.selectedDevice || undefined,
        route: getPlaybackRouting().routeSpec(state.routes),
        master: state.master || undefined,
        ...(startOffsetSecs > 0 ? { startOffsetSecs } : {}),
        ...withMix(),
      })) as { success?: boolean; error?: string } | undefined;
      if (result?.success === false) {
        set({ statusMessage: result.error || START_PLAYBACK_FAILED_MESSAGE });
        return;
      }
      set({ playing: true, elapsedText: '0:00 / 0:00', lastElapsedTick: state.lastElapsedTick ?? { elapsed: 0, duration: 0 } });
      useSpectrumStore.getState().setPanelState('empty', 'Buffering…');
    },

    toggleLoop() {
      if (!get().manifest) return;
      set((state) => ({ looping: !state.looping }));
    },

    async returnToStart() {
      const state = get();
      if (!state.manifest) return;
      if (state.playing) {
        await get().seekTo(0);
        return;
      }
      set({ lastElapsedTick: { elapsed: 0, duration: state.lastElapsedTick?.duration ?? 0 } });
    },

    // #736 scrub-seek: the ONLY seek mechanism is ADR-0013's restart-with-
    // start-offset — re-invoke startPlayback with startOffsetSecs and the
    // ADR-0010 playbackSlot SIGTERMs the in-flight child and re-spawns at the
    // offset. Body deliberately mirrors play() (same guards/success/failure
    // handling) but is NOT refactored to share — play() stays byte-identical
    // so play-from-start argv is unchanged (#733's contract).
    async seekTo(seconds) {
      const state = get();
      if (!state.manifest) return;
      set({ statusMessage: null });
      const startOffsetSecs = Math.max(0, seconds);
      const result = (await getApi().startPlayback({
        sessionDir: state.sessionDir ?? '',
        device: state.selectedDevice || undefined,
        route: getPlaybackRouting().routeSpec(state.routes),
        master: state.master || undefined,
        startOffsetSecs,
        ...withMix(),
      })) as { success?: boolean; error?: string } | undefined;
      if (result?.success === false) {
        set({ statusMessage: result.error || START_PLAYBACK_FAILED_MESSAGE });
        return;
      }
      set({ playing: true, elapsedText: '0:00 / 0:00', lastElapsedTick: { elapsed: startOffsetSecs, duration: 0 } });
      useSpectrumStore.getState().setPanelState('empty', 'Buffering…');
    },

    async stop() {
      await getApi().stopPlayback();
      get().resetTransport();
    },

    resetTransport() {
      set({ playing: false, elapsedText: null });
    },

    bindIpcEvents() {
      getApi().onPlaybackEvent((data) => {
        const evt = data as PlaybackEventData | null;
        if (!evt) return;
        if (evt.error) {
          set({ statusMessage: String(evt.error) });
          get().resetTransport();
          return;
        }
        if (evt.type === 'mixdown') {
          if (evt.active) {
            set({ mixdownNotice: `Stereo master mixdown — routing needed ${evt.requiredChannels} channels, device has ${evt.outputChannels}.` });
          }
          return;
        }
        if (evt.type === 'progress') {
          if (get().playing) {
            set({ lastElapsedTick: { elapsed: evt.elapsed ?? 0, duration: evt.duration ?? 0 } });
          }
          return;
        }
        if (evt.type === 'ended') {
          get().resetTransport();
        }
      });
    },
  }));
}

export const useSoundcheckStore = createSoundcheckStore(getSoundBuddy);
