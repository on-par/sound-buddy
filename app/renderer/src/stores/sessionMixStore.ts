// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// The Session-tab mixer's state (ADR-0173): the loaded session's SessionMix,
// whether the mixer drives playback (mix.json exists), the bounce lifecycle,
// and the latest per-bus meters from playback.py. Every edit is hot-swapped to
// the running playback (the main process no-ops when nothing plays) and saved
// to mix.json after a short debounce. Follows the soundcheckStore factory
// pattern: the API, the timer and the clock are injected so side effects stay
// testable.
//
// Audio Unit inserts (#1951): the add-insert picker's state and the cached
// plugin list from the native helper live here too. A mix with any insert
// bounces through the native engine (render-mix-native, ADR-0171) so the
// inserts are heard; a mix without inserts keeps the Python bounce.

import { create } from 'zustand';
import { getSoundBuddy } from '../useElectron';
import { mixHasInserts } from '../session-mixer-inserts';
import type { MixEngineApi, MixEngineEvent, MixPluginDto, PlaybackApi, SessionMixDto } from '../../../electron/ipc/api';

export const SAVE_DEBOUNCE_MS = 400;
/** bounce.py's output layout, reused for native renders so "Show files" and
 *  the engineer's folder habits are the same for both engines. */
export const BOUNCES_DIR = 'bounces';
/** playback.py's warning for a mix with inserts. The panel shows its own,
 *  calmer notice instead (inserts are heard in Bounce). */
export const INSERTS_WARNING_CODE = 'inserts-need-native-engine';

export type SessionMixApi = Pick<
  PlaybackApi,
  'loadSessionMix' | 'saveSessionMix' | 'setPlaybackMix' | 'startBounce' | 'cancelBounce' | 'onBounceEvent' | 'onPlaybackEvent' | 'revealPath'
> & Pick<MixEngineApi, 'listMixPlugins' | 'renderMixNative' | 'cancelRenderMixNative' | 'onMixRenderEvent'>;

export type Schedule = (fn: () => void, ms: number) => () => void;

export type BounceEngine = 'python' | 'native';

export interface BounceState {
  phase: 'idle' | 'running' | 'done' | 'cancelled' | 'error';
  engine: BounceEngine | null;
  fraction: number;
  outDir: string | null;
  fileCount: number;
  error: string | null;
}

export interface BusLevel {
  peak: number;
  clipping: boolean;
}

export interface InsertPickerState {
  owner: string; // "track:<id>" | "bus:<id>" | "main" (session-mixer-inserts.ts)
  query: string;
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
  /** Installed AU effects, cached after the first successful list. */
  plugins: MixPluginDto[] | null;
  pluginsLoading: boolean;
  pluginsError: string | null;
  insertPicker: InsertPickerState | null;

  toggleCollapsed(): void;
  openInsertPicker(owner: string): void;
  closeInsertPicker(): void;
  setInsertQuery(query: string): void;
  loadPlugins(): Promise<void>;
  retryPlugins(): Promise<void>;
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

const IDLE_BOUNCE: BounceState = { phase: 'idle', engine: null, fraction: 0, outDir: null, fileCount: 0, error: null };

interface BounceEventData {
  type?: string;
  fraction?: number;
  outDir?: string;
  files?: unknown[];
  error?: string;
}

interface PlaybackEventData {
  type?: string;
  code?: string;
  message?: string;
  buses?: { id: string; peak: number; clipping: boolean }[];
}

const defaultSchedule: Schedule = (fn, ms) => {
  const id = setTimeout(fn, ms);
  return () => clearTimeout(id);
};

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** bounce.py's folder stamp (utc_stamp): YYYYMMDDTHHMMSSZ. */
export function bounceStamp(now: Date): string {
  return `${now.toISOString().slice(0, 19).replace(/[-:]/g, '')}Z`;
}

export function createSessionMixStore(
  getApi: () => SessionMixApi,
  schedule: Schedule = defaultSchedule,
  now: () => Date = () => new Date(),
) {
  let cancelPendingSave: (() => void) | null = null;
  let loadSeq = 0;
  let bound = false;
  let listing = false;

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

    /** Save mix.json (the helper renders the file, not the screen), then
     *  render it with the inserts into bounces/<stamp>/. */
    async function bounceNative(sessionDir: string, mix: SessionMixDto): Promise<void> {
      const seq = loadSeq;
      const outDir = `${sessionDir.replace(/\/+$/, '')}/${BOUNCES_DIR}/${bounceStamp(now())}`;
      set({ bounceState: { ...IDLE_BOUNCE, phase: 'running', engine: 'native', outDir } });
      const fail = (error: string) => set({ bounceState: { ...IDLE_BOUNCE, phase: 'error', engine: 'native', error } });
      if (!(await save(mix))) {
        fail(get().error ?? 'Could not save the mix.');
        return;
      }
      set({ enabled: true });
      let r: Awaited<ReturnType<SessionMixApi['renderMixNative']>>;
      try {
        r = await getApi().renderMixNative({ sessionDir, outDir });
      } catch (e) {
        if (seq === loadSeq) fail(`The native bounce could not run (${errText(e)}) — restart Sound Buddy and bounce again.`);
        return;
      }
      if (seq !== loadSeq) return; // the engineer moved to another session
      if (r.success) {
        set({ bounceState: { ...IDLE_BOUNCE, phase: 'done', engine: 'native', fraction: 1, outDir, fileCount: r.outputs.length } });
      } else if (r.cancelled) {
        set({ bounceState: { ...IDLE_BOUNCE, phase: 'cancelled', engine: 'native' } });
      } else {
        fail(r.error);
      }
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
      plugins: null,
      pluginsLoading: false,
      pluginsError: null,
      insertPicker: null,

      toggleCollapsed() {
        set({ collapsed: !get().collapsed });
      },

      openInsertPicker(owner) {
        set({ insertPicker: { owner, query: '' } });
        if (get().plugins === null) void get().loadPlugins();
      },

      closeInsertPicker() {
        set({ insertPicker: null });
      },

      setInsertQuery(query) {
        const picker = get().insertPicker;
        if (picker) set({ insertPicker: { ...picker, query } });
      },

      async loadPlugins() {
        if (get().plugins !== null || listing) return;
        set({ pluginsLoading: true, pluginsError: null });
        listing = true;
        try {
          const r = await getApi().listMixPlugins();
          if (r.success) set({ plugins: r.plugins });
          else set({ pluginsError: r.error });
        } catch (e) {
          set({ pluginsError: `Could not list Audio Units (${errText(e)}) — restart Sound Buddy and try again.` });
        } finally {
          listing = false;
          set({ pluginsLoading: false });
        }
      },

      async retryPlugins() {
        if (listing) return;
        set({ plugins: null });
        await get().loadPlugins();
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
        set({ sessionDir, mix: null, enabled: false, error: null, warning: null, bounceState: IDLE_BOUNCE, busLevels: {}, insertPicker: null });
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
        if (mixHasInserts(mix)) {
          await bounceNative(sessionDir, mix);
          return;
        }
        set({ bounceState: { ...IDLE_BOUNCE, phase: 'running', engine: 'python' } });
        const result = await getApi().startBounce({ sessionDir, mix });
        if (!result.success) {
          set({ bounceState: { ...IDLE_BOUNCE, phase: 'error', error: result.error ?? 'Could not start the bounce.' } });
          return;
        }
        // The bounce saved the mix, so the mixer is now on for this session.
        set({ enabled: true });
      },

      async cancelBounce() {
        if (get().bounceState.engine === 'native') await getApi().cancelRenderMixNative();
        else await getApi().cancelBounce();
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
        // The render's outcome comes from renderMixNative's result; events
        // only move the progress bar and carry the helper's warnings.
        getApi().onMixRenderEvent((evt: MixEngineEvent | null) => {
          if (!evt || get().bounceState.engine !== 'native') return;
          if (evt.type === 'progress') set({ bounceState: { ...get().bounceState, fraction: evt.fraction } });
          else if (evt.type === 'warning') set({ warning: evt.message });
        });
        getApi().onPlaybackEvent((data) => {
          const evt = data as PlaybackEventData | null;
          if (!evt) return;
          if (evt.type === 'level' && evt.buses) {
            set({ busLevels: Object.fromEntries(evt.buses.map((b) => [b.id, { peak: b.peak, clipping: b.clipping }])) });
          } else if (evt.type === 'warning') {
            if (evt.code !== INSERTS_WARNING_CODE) set({ warning: evt.message ?? null });
          } else if (evt.type === 'ended') {
            set({ busLevels: {} });
          }
        });
      },
    };
  });
}

export const useSessionMixStore = createSessionMixStore(getSoundBuddy);
