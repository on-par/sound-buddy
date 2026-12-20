// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Vocal EQ coach store (#1938, #1939). Buffers the listened channel's 48-point
// RTA frames for one Learn pass, hands them to the pure coach, and saves or
// deletes singer profiles through injected deps. Everything that touches
// Electron or other stores is a dep, so the whole store is unit-testable.

import { create } from 'zustand';
import type { StoreApi, UseBoundStore } from 'zustand';
import type { ChannelEq } from '@sound-buddy/audio-engine/dist/vocal-eq/index.js';
import type { VocalProfileRecord } from '../../../electron/ipc/api';
import {
  analyzeVocal,
  coachConsoleEq,
  profileFromOutcome,
  LEARN_DURATION_MS,
  MAX_LEARN_FRAMES,
  type CoachOutcome,
} from '../vocal-eq/coach';
import { getSoundBuddy } from '../useElectron';
import { useSettingsStore } from './settingsStore';
import { useConsoleStore } from './consoleStore';
import { useAnalyzeEntryStore } from './analyzeEntryStore';

export type CoachPhase = 'idle' | 'learning' | 'done';

export const SAVE_NEEDS_RESULT_COPY = 'Press Learn and let the vocalist sing first, then save the profile.';
export const SAVE_NEEDS_ABSOLUTE_COPY =
  'This result was measured after the channel EQ without reading the console EQ, so it is not the singer\'s own sound. Untick "Capture is after the channel EQ" (or connect the console), Learn again, then save.';

export interface VocalCoachDeps {
  getProfiles(): readonly VocalProfileRecord[];
  getCurrentEq(): ChannelEq | null;
  /** Persists the full list; resolves with what was stored. */
  saveProfiles(profiles: VocalProfileRecord[]): Promise<readonly VocalProfileRecord[]>;
  newId(): string;
  nowIso(): string;
}

export interface VocalCoachState {
  phase: CoachPhase;
  startedAt: number | null;
  frames: (readonly number[])[];
  lastCurve: readonly number[] | null;
  outcome: CoachOutcome | null;
  selectedProfileId: string | null;
  captureIsPostEq: boolean;
  saveError: string | null;
  /** True while a save or delete is writing settings; further writes are ignored. */
  saving: boolean;
  start(now: number): void;
  tick(curve: readonly number[] | null | undefined, now: number): void;
  finish(): void;
  cancel(): void;
  selectProfile(id: string | null): void;
  setCaptureIsPostEq(on: boolean): void;
  saveProfile(name: string, mic: string): Promise<void>;
  deleteProfile(id: string): Promise<void>;
}

export type VocalCoachStore = UseBoundStore<StoreApi<VocalCoachState>>;

function saveErrorCopy(err: unknown): string {
  const detail = err instanceof Error ? err.message : String(err);
  return `Could not save the singer profile (${detail}). Check that Sound Buddy can write its settings, then try again.`;
}

export function createVocalCoachStore(deps: VocalCoachDeps): VocalCoachStore {
  return create<VocalCoachState>()((set, get) => ({
    phase: 'idle',
    startedAt: null,
    frames: [],
    lastCurve: null,
    outcome: null,
    selectedProfileId: null,
    captureIsPostEq: false,
    saveError: null,
    saving: false,

    start: (now) => set({ phase: 'learning', startedAt: now, frames: [], lastCurve: null, outcome: null, saveError: null }),

    tick: (curve, now) => {
      const s = get();
      if (s.phase !== 'learning' || !curve || curve === s.lastCurve) return;
      const frames = s.frames.length < MAX_LEARN_FRAMES ? [...s.frames, curve] : s.frames;
      set({ frames, lastCurve: curve });
      if (s.startedAt !== null && now - s.startedAt >= LEARN_DURATION_MS) get().finish();
    },

    finish: () => {
      const s = get();
      if (s.phase !== 'learning') return;
      const profile = deps.getProfiles().find((p) => p.id === s.selectedProfileId) ?? null;
      const outcome = analyzeVocal(s.frames, { profile, currentEq: deps.getCurrentEq(), captureIsPostEq: s.captureIsPostEq });
      set({ phase: 'done', outcome, frames: [], lastCurve: null });
    },

    cancel: () => set({ phase: 'idle', startedAt: null, frames: [], lastCurve: null, outcome: null }),

    selectProfile: (id) => set({ selectedProfileId: id }),

    setCaptureIsPostEq: (on) => set({ captureIsPostEq: on }),

    saveProfile: async (name, mic) => {
      const { outcome, saving } = get();
      if (saving) return;
      if (!outcome || outcome.kind !== 'ok') {
        set({ saveError: SAVE_NEEDS_RESULT_COPY });
        return;
      }
      if (outcome.suggestion.mode === 'relative') {
        set({ saveError: SAVE_NEEDS_ABSOLUTE_COPY });
        return;
      }
      const record = profileFromOutcome(outcome, { id: deps.newId(), name, mic, now: deps.nowIso() });
      set({ saving: true });
      try {
        await deps.saveProfiles([...deps.getProfiles(), record]);
        set({ selectedProfileId: record.id, saveError: null });
      } catch (err) {
        set({ saveError: saveErrorCopy(err) });
      } finally {
        set({ saving: false });
      }
    },

    deleteProfile: async (id) => {
      if (get().saving) return;
      set({ saving: true });
      try {
        await deps.saveProfiles(deps.getProfiles().filter((p) => p.id !== id));
        set((s) => ({ selectedProfileId: s.selectedProfileId === id ? null : s.selectedProfileId, saveError: null }));
      } catch (err) {
        set({ saveError: saveErrorCopy(err) });
      } finally {
        set({ saving: false });
      }
    },
  }));
}

/** Share (0–1) of the Learn window that has elapsed. */
export function learnProgress(s: Pick<VocalCoachState, 'phase' | 'startedAt'>, now: number): number {
  if (s.phase !== 'learning' || s.startedAt === null) return 0;
  return Math.min(1, (now - s.startedAt) / LEARN_DURATION_MS);
}

export interface VocalCoachSources {
  subscribe(listener: () => void): () => void;
  readCurve(): readonly number[] | null | undefined;
  now(): number;
}

/**
 * Feeds every source change (a live meter tick) into the coach. The returned
 * unbind also cancels a Learn still in progress, so a pass interrupted by the
 * panel unmounting never resumes with a stale start time.
 */
export function bindVocalCoach(store: VocalCoachStore, sources: VocalCoachSources): () => void {
  const unsubscribe = sources.subscribe(() => store.getState().tick(sources.readCurve(), sources.now()));
  return () => {
    unsubscribe();
    if (store.getState().phase === 'learning') store.getState().cancel();
  };
}

// ── App singleton ────────────────────────────────────────────────────────────
// Profiles live in persisted settings (save-vocal-profiles validates and caps
// them in main). The console EQ comes from the Mixer's live strip detail when
// it is running and has read the listened channel; otherwise it is null and a
// post-EQ capture yields a relative suggestion.
export const useVocalCoachStore = createVocalCoachStore({
  getProfiles: () => useSettingsStore.getState().settings?.vocalProfiles ?? [],
  getCurrentEq: () => coachConsoleEq(useConsoleStore.getState().liveStripDetail, useAnalyzeEntryStore.getState().listenChannel),
  saveProfiles: async (profiles) => {
    const settings = await getSoundBuddy().saveVocalProfiles(profiles);
    useSettingsStore.setState({ settings });
    return settings.vocalProfiles;
  },
  newId: () => crypto.randomUUID(),
  nowIso: () => new Date().toISOString(),
});
