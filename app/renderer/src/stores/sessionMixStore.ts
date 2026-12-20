// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// The Session-tab mixer's state (ADR-0173): the loaded session's SessionMix,
// whether the mixer drives playback (mix.json exists), the bounce lifecycle,
// and the latest per-bus meters from playback.py. Every edit is hot-swapped to
// the running playback (the main process no-ops when nothing plays) and saved
// to mix.json after a short debounce. Follows the soundcheckStore factory
// pattern: the API and the timer are injected so side effects stay testable.

import { create } from 'zustand';
import { getSoundBuddy } from '../useElectron';
import type { PlaybackApi, SessionMixDto } from '../../../electron/ipc/api';

export const SAVE_DEBOUNCE_MS = 400;

export type SessionMixApi = Pick<
  PlaybackApi,
  'loadSessionMix' | 'saveSessionMix' | 'setPlaybackMix' | 'startBounce' | 'cancelBounce' | 'onBounceEvent' | 'onPlaybackEvent' | 'revealPath'
>;

export type Schedule = (fn: () => void, ms: number) => () => void;

export interface BounceState {
  phase: 'idle' | 'running' | 'done' | 'cancelled' | 'error';
  fraction: number;
  outDir: string | null;
  fileCount: number;
  error: string | null;
}

export interface BusLevel {
  peak: number;
  clipping: boolean;
}

export interface SessionMixState {
  sessionDir: string | null;
  mix: SessionMixDto | null;
  enabled: boolean;
  error: string | null;
  warning: string | null;
  bounceState: BounceState;
  busLevels: Record<string, BusLevel>;
  collapsed: boolean;

  toggleCollapsed(): void;
  load(sessionDir: string): Promise<void>;
  enable(): Promise<void>;
  disable(): Promise<void>;
  edit(fn: (mix: SessionMixDto) => SessionMixDto): void;
  flushSave(): Promise<void>;
  /** The mix playback should use, or undefined when the mixer is off. */
  playbackMix(): SessionMixDto | undefined;
  bounce(): Promise<void>;
  cancelBounce(): Promise<void>;
  revealBounce(): Promise<void>;
  bindEvents(): void;
}

const IDLE_BOUNCE: BounceState = { phase: 'idle', fraction: 0, outDir: null, fileCount: 0, error: null };

interface BounceEventData {
  type?: string;
  fraction?: number;
  outDir?: string;
  files?: unknown[];
  error?: string;
}

interface PlaybackEventData {
  type?: string;
  message?: string;
  buses?: { id: string; peak: number; clipping: boolean }[];
}

const defaultSchedule: Schedule = (fn, ms) => {
  const id = setTimeout(fn, ms);
  return () => clearTimeout(id);
};

export function createSessionMixStore(getApi: () => SessionMixApi, schedule: Schedule = defaultSchedule) {
  let cancelPendingSave: (() => void) | null = null;
  let loadSeq = 0;
  let bound = false;

  return create<SessionMixState>()((set, get) => {
    async function save(mix: SessionMixDto | null): Promise<boolean> {
      const dir = get().sessionDir;
      if (!dir) return false;
      const result = await getApi().saveSessionMix({ sessionDir: dir, mix });
      if (!result.success) {
        set({ error: result.error ?? 'Could not save the mix.' });
        return false;
      }
      return true;
    }

    function dropPendingSave(): void {
      cancelPendingSave?.();
      cancelPendingSave = null;
    }

    return {
      sessionDir: null,
      mix: null,
      enabled: false,
      error: null,
      warning: null,
      bounceState: IDLE_BOUNCE,
      busLevels: {},
      collapsed: false,

      toggleCollapsed() {
        set({ collapsed: !get().collapsed });
      },

      async load(sessionDir) {
        if (!sessionDir) return;
        // An edit still inside the save debounce belongs to the session being
        // left: write it now (save() reads that session's dir before awaiting).
        if (cancelPendingSave) {
          dropPendingSave();
          void save(get().mix);
        }
        const seq = ++loadSeq;
        set({ sessionDir, mix: null, enabled: false, error: null, warning: null, bounceState: IDLE_BOUNCE, busLevels: {} });
        const result = await getApi().loadSessionMix(sessionDir);
        if (seq !== loadSeq) return; // a newer session took over meanwhile
        if (result.success) set({ mix: result.mix, enabled: result.saved });
        else set({ error: result.error });
      },

      async enable() {
        const mix = get().mix;
        if (!mix) return;
        set({ error: null });
        if (await save(mix)) set({ enabled: true });
      },

      async disable() {
        dropPendingSave();
        if (!(await save(null))) return;
        set({ enabled: false, error: null });
        // A mix.json that could not load left no mix; with it removed, start
        // the engineer over from the session's default mix.
        const dir = get().sessionDir;
        if (!get().mix && dir) await get().load(dir);
      },

      edit(fn) {
        const { mix, enabled, sessionDir } = get();
        if (!mix || !sessionDir) return;
        const next = fn(mix);
        set({ mix: next });
        if (!enabled) return;
        void getApi().setPlaybackMix({ sessionDir, mix: next }).then((r) => {
          if (!r.success) set({ error: r.error ?? 'Could not apply the mix change.' });
        });
        dropPendingSave();
        cancelPendingSave = schedule(() => {
          cancelPendingSave = null;
          void save(get().mix);
        }, SAVE_DEBOUNCE_MS);
      },

      async flushSave() {
        if (!cancelPendingSave) return;
        dropPendingSave();
        await save(get().mix);
      },

      playbackMix() {
        const { mix, enabled } = get();
        return enabled && mix ? mix : undefined;
      },

      async bounce() {
        const { mix, sessionDir } = get();
        if (!mix || !sessionDir) return;
        dropPendingSave();
        // TODO(#1933 native-engine UI slice): a mix with Audio Unit inserts
        // should bounce through the native engine's render-mix-native IPC
        // (ADR-0171) so the inserts are heard. This UI cannot add inserts yet,
        // so every mix it makes renders identically on the Python path.
        set({ bounceState: { ...IDLE_BOUNCE, phase: 'running' } });
        const result = await getApi().startBounce({ sessionDir, mix });
        if (!result.success) {
          set({ bounceState: { ...IDLE_BOUNCE, phase: 'error', error: result.error ?? 'Could not start the bounce.' } });
          return;
        }
        // The bounce saved the mix, so the mixer is now on for this session.
        set({ enabled: true });
      },

      async cancelBounce() {
        await getApi().cancelBounce();
      },

      async revealBounce() {
        const dir = get().bounceState.outDir;
        if (dir) await getApi().revealPath(dir);
      },

      bindEvents() {
        if (bound) return;
        bound = true;
        getApi().onBounceEvent((data) => {
          const evt = data as BounceEventData | null;
          if (!evt) return;
          if (evt.error) {
            set({ bounceState: { ...IDLE_BOUNCE, phase: 'error', error: String(evt.error) } });
          } else if (evt.type === 'progress') {
            set({ bounceState: { ...get().bounceState, phase: 'running', fraction: evt.fraction ?? 0 } });
          } else if (evt.type === 'done') {
            set({ bounceState: { ...IDLE_BOUNCE, phase: 'done', fraction: 1, outDir: evt.outDir ?? null, fileCount: evt.files?.length ?? 0 } });
          } else if (evt.type === 'cancelled') {
            set({ bounceState: { ...IDLE_BOUNCE, phase: 'cancelled' } });
          }
        });
        getApi().onPlaybackEvent((data) => {
          const evt = data as PlaybackEventData | null;
          if (!evt) return;
          if (evt.type === 'level' && evt.buses) {
            set({ busLevels: Object.fromEntries(evt.buses.map((b) => [b.id, { peak: b.peak, clipping: b.clipping }])) });
          } else if (evt.type === 'warning') {
            set({ warning: evt.message ?? null });
          } else if (evt.type === 'ended') {
            set({ busLevels: {} });
          }
        });
      },
    };
  });
}

export const useSessionMixStore = createSessionMixStore(getSoundBuddy);
