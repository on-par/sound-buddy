// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, vi } from 'vitest';
import { GRID_FREQS } from '@sound-buddy/audio-engine/dist/profiles/index.js';
import { vocalTarget } from '@sound-buddy/audio-engine/dist/vocal-eq/index.js';
import type { AppSettings, VocalProfileRecord } from '../../../electron/ipc/api';
import { useSettingsStore } from './settingsStore';
import { useConsoleStore } from './consoleStore';
import { useAnalyzeEntryStore } from './analyzeEntryStore';
import { LEARN_DURATION_MS, MAX_LEARN_FRAMES, MIN_VOICED_FRAMES } from '../vocal-eq/coach';
import {
  bindVocalCoach,
  createVocalCoachStore,
  useVocalCoachStore,
  learnProgress,
  SAVE_NEEDS_RESULT_COPY,
  SAVE_NEEDS_ABSOLUTE_COPY,
  type VocalCoachDeps,
} from './vocalCoachStore';

const target = vocalTarget();
const bell = (f: number) => 7 * Math.exp(-0.5 * Math.pow(Math.log2(f / 3000) / 0.15, 2));
const voice = () => GRID_FREQS.map((f: number, i: number) => -30 + target.dbOffsets[i] + bell(f));

function setup(over: Partial<VocalCoachDeps> = {}) {
  let stored: VocalProfileRecord[] = [];
  const deps: VocalCoachDeps = {
    getProfiles: () => stored,
    getCurrentEq: () => null,
    saveProfiles: vi.fn(async (list: VocalProfileRecord[]) => {
      stored = list;
      return list;
    }),
    newId: () => 'vp-1',
    nowIso: () => '2026-12-20T10:00:00.000Z',
    ...over,
  };
  return { store: createVocalCoachStore(deps), deps, profiles: () => stored };
}

function learn(store: ReturnType<typeof setup>['store'], frames = MIN_VOICED_FRAMES) {
  store.getState().start(0);
  for (let i = 0; i < frames; i++) store.getState().tick(voice(), i * 100);
  store.getState().finish();
}

describe('vocalCoachStore learning', () => {
  it('starts idle with no outcome', () => {
    const { store } = setup();
    expect(store.getState().phase).toBe('idle');
    expect(store.getState().outcome).toBeNull();
  });

  it('ignores ticks while idle, null curves, and a repeated curve object', () => {
    const { store } = setup();
    const c = voice();
    store.getState().tick(c, 0);
    expect(store.getState().frames).toHaveLength(0);
    store.getState().start(0);
    store.getState().tick(null, 1);
    store.getState().tick(c, 2);
    store.getState().tick(c, 3);
    expect(store.getState().frames).toHaveLength(1);
  });

  it('finishes on its own once the learn window has elapsed', () => {
    const { store } = setup();
    store.getState().start(1000);
    for (let i = 0; i < MIN_VOICED_FRAMES; i++) store.getState().tick(voice(), 1000 + i);
    expect(store.getState().phase).toBe('learning');
    store.getState().tick(voice(), 1000 + LEARN_DURATION_MS);
    expect(store.getState().phase).toBe('done');
    expect(store.getState().outcome!.kind).toBe('ok');
    expect(store.getState().frames).toHaveLength(0);
  });

  it('caps the buffered frames', () => {
    const { store } = setup();
    store.getState().start(0);
    for (let i = 0; i < MAX_LEARN_FRAMES + 5; i++) store.getState().tick(voice(), 0);
    expect(store.getState().frames).toHaveLength(MAX_LEARN_FRAMES);
  });

  it('reports not enough voice for a short pass', () => {
    const { store } = setup();
    learn(store, 3);
    expect(store.getState().outcome!.kind).toBe('not-enough-voice');
  });

  it('finish is a no-op unless learning, so a late Finish click keeps the result', () => {
    const { store } = setup();
    learn(store);
    const out = store.getState().outcome;
    store.getState().finish();
    expect(store.getState().outcome).toBe(out);
  });

  it('cancel drops the buffer and the outcome', () => {
    const { store } = setup();
    learn(store);
    store.getState().cancel();
    expect(store.getState()).toMatchObject({ phase: 'idle', outcome: null, frames: [], startedAt: null });
  });

  it('passes the current EQ and the post-EQ choice to the analysis', () => {
    const getCurrentEq = vi.fn(() => ({ hpf: null, bands: [] }));
    const { store } = setup({ getCurrentEq });
    store.getState().setCaptureIsPostEq(true);
    learn(store);
    expect(getCurrentEq).toHaveBeenCalled();
    expect(store.getState().captureIsPostEq).toBe(true);
    const out = store.getState().outcome!;
    expect(out.kind === 'ok' && out.suggestion.mode).toBe('absolute');
  });
});

describe('learnProgress', () => {
  it('is 0 when idle, the elapsed share while learning, capped at 1', () => {
    const { store } = setup();
    expect(learnProgress(store.getState(), 5)).toBe(0);
    store.getState().start(0);
    expect(learnProgress(store.getState(), LEARN_DURATION_MS / 2)).toBeCloseTo(0.5, 9);
    expect(learnProgress(store.getState(), LEARN_DURATION_MS * 2)).toBe(1);
  });
});

describe('vocalCoachStore profiles', () => {
  it('saves a profile from the result and selects it', async () => {
    const { store, profiles, deps } = setup();
    learn(store);
    await store.getState().saveProfile('Sarah', 'SM58');
    expect(deps.saveProfiles).toHaveBeenCalledTimes(1);
    expect(profiles()).toHaveLength(1);
    expect(profiles()[0]).toMatchObject({ id: 'vp-1', name: 'Sarah', mic: 'SM58' });
    expect(store.getState().selectedProfileId).toBe('vp-1');
    expect(store.getState().saveError).toBeNull();
  });

  it('refuses to save a relative (post-EQ, console EQ unknown) result', async () => {
    const { store, deps } = setup();
    store.getState().setCaptureIsPostEq(true);
    learn(store);
    await store.getState().saveProfile('Sarah', 'SM58');
    expect(store.getState().saveError).toBe(SAVE_NEEDS_ABSOLUTE_COPY);
    expect(deps.saveProfiles).not.toHaveBeenCalled();
  });

  it('ignores a second save or delete while one is in flight', async () => {
    let release: () => void = () => {};
    const saveProfiles = vi.fn(() => new Promise<VocalProfileRecord[]>((r) => { release = () => r([]); }));
    const { store } = setup({ saveProfiles });
    learn(store);
    const first = store.getState().saveProfile('Sarah', 'SM58');
    await store.getState().saveProfile('Sarah', 'SM58');
    await store.getState().deleteProfile('vp-1');
    expect(saveProfiles).toHaveBeenCalledTimes(1);
    release();
    await first;
    expect(store.getState().saving).toBe(false);
  });

  it('refuses to save without a usable result', async () => {
    const { store, deps } = setup();
    await store.getState().saveProfile('Sarah', 'SM58');
    expect(store.getState().saveError).toBe(SAVE_NEEDS_RESULT_COPY);
    expect(deps.saveProfiles).not.toHaveBeenCalled();
  });

  it('surfaces an actionable error when saving fails', async () => {
    const { store } = setup({ saveProfiles: vi.fn(async () => { throw new Error('disk full'); }) });
    learn(store);
    await store.getState().saveProfile('Sarah', 'SM58');
    expect(store.getState().saveError).toMatch(/Could not save the singer profile \(disk full\)/);
  });

  it('a recalled profile drives the next analysis', () => {
    const existing: VocalProfileRecord = {
      version: 1, id: 'vp-9', name: 'Ben', mic: 'Beta 58', createdAt: '', freqs: [...GRID_FREQS],
      rawDb: GRID_FREQS.map(() => 0), approvedEq: null, lowFundamentalHz: 110, persistentPeaks: [],
    };
    const { store } = setup({ getProfiles: () => [existing] });
    store.getState().selectProfile('vp-9');
    learn(store);
    const out = store.getState().outcome!;
    expect(out.kind === 'ok' && out.drift).not.toBeNull();
    expect(out.kind === 'ok' && out.suggestion.lowFundamentalHz).toBe(110);
  });

  it('deletes a profile and clears the selection when it was selected', async () => {
    const { store, profiles } = setup();
    learn(store);
    await store.getState().saveProfile('Sarah', 'SM58');
    await store.getState().deleteProfile('vp-1');
    expect(profiles()).toEqual([]);
    expect(store.getState().selectedProfileId).toBeNull();
  });

  it('keeps the selection when a different profile is deleted', async () => {
    const { store } = setup();
    store.getState().selectProfile('keep');
    await store.getState().deleteProfile('other');
    expect(store.getState().selectedProfileId).toBe('keep');
  });

  it('surfaces an actionable error when deleting fails', async () => {
    const { store } = setup({ saveProfiles: vi.fn(async () => { throw 'nope'; }) });
    await store.getState().deleteProfile('x');
    expect(store.getState().saveError).toMatch(/Could not save the singer profile \(nope\)/);
  });
});

describe('bindVocalCoach', () => {
  it('feeds each store change to tick and unsubscribes', () => {
    const { store } = setup();
    let listener: () => void = () => {};
    const unsubscribe = vi.fn();
    const curve = voice();
    store.getState().start(0);
    const stop = bindVocalCoach(store, {
      subscribe: (l) => { listener = l; return unsubscribe; },
      readCurve: () => curve,
      now: () => 50,
    });
    listener();
    expect(store.getState().frames).toEqual([curve]);
    stop();
    expect(unsubscribe).toHaveBeenCalled();
    // Unbinding mid-Learn (panel gone, setting off) cancels the pass instead of
    // leaving a stale startedAt that would finish on the next tick.
    expect(store.getState().phase).toBe('idle');
  });

  it('unbinding after a finished Learn keeps the result', () => {
    const { store } = setup();
    learn(store);
    const stop = bindVocalCoach(store, { subscribe: () => () => {}, readCurve: () => null, now: () => 0 });
    stop();
    expect(store.getState().phase).toBe('done');
  });
});

describe('useVocalCoachStore (app singleton wiring)', () => {
  it('reads profiles from settings, the console EQ for the listened channel, and saves through the bridge', async () => {
    const saved: VocalProfileRecord[][] = [];
    const settings = { vocalProfiles: [] } as unknown as AppSettings;
    vi.stubGlobal('window', {
      soundBuddy: {
        saveVocalProfiles: async (list: VocalProfileRecord[]) => {
          saved.push(list);
          return { ...settings, vocalProfiles: list };
        },
      },
    });
    useSettingsStore.setState({ settings });
    useAnalyzeEntryStore.setState({ listenChannel: 2 });
    useConsoleStore.setState({
      liveStripDetail: [{ index: 2, preamp: null, gate: null, sends: null, eq: { value: { on: true, bands: [] }, readAt: 0 } }],
    });
    const store = useVocalCoachStore;
    store.getState().setCaptureIsPostEq(true);
    learn(store);
    const out = store.getState().outcome!;
    expect(out.kind === 'ok' && out.suggestion.mode).toBe('absolute');
    await store.getState().saveProfile('Sarah', 'SM58');
    expect(saved).toHaveLength(1);
    expect(saved[0][0].id).toMatch(/^[0-9a-f-]{36}$/);
    expect(saved[0][0].createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(useSettingsStore.getState().settings!.vocalProfiles).toHaveLength(1);
    useSettingsStore.setState({ settings: null });
    expect(store.getState().selectedProfileId).toBe(saved[0][0].id);
    store.getState().start(0);
    store.getState().finish();
    expect(store.getState().outcome!.kind).toBe('not-enough-voice');
    vi.unstubAllGlobals();
  });
});
