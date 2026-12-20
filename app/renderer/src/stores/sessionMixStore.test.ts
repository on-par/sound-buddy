// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, vi } from 'vitest';
import { bounceStamp, createSessionMixStore, SAVE_DEBOUNCE_MS, type SessionMixApi } from './sessionMixStore';
import { createMockSoundBuddy } from '../mock-sound-buddy';
import { updateTrack } from '../session-mixer-state';
import type { MixPluginDto, SessionMixDto, SoundBuddyApi } from '../../../electron/ipc/api';

const DIR = '/rec/sunday';
const NOW = new Date('2026-12-20T12:00:00Z');

function mix(gainDb = 0): SessionMixDto {
  return {
    version: 1,
    tracks: [{ trackId: 't1', gainDb, pan: 0, mute: false, solo: false, destination: 'main', sends: [], inserts: [], directOut: null }],
    buses: [],
    main: { gainDb: 0, mute: false, output: [0, 1], inserts: [] },
  };
}

/** A manual scheduler: timers run only when the test flushes them. */
function manualTimers() {
  const pending: { fn: () => void; ms: number; cancelled: boolean }[] = [];
  return {
    pending,
    schedule: (fn: () => void, ms: number) => {
      const t = { fn, ms, cancelled: false };
      pending.push(t);
      return () => { t.cancelled = true; };
    },
    runAll() {
      for (const t of pending.splice(0)) if (!t.cancelled) t.fn();
    },
    live() {
      return pending.filter((t) => !t.cancelled).length;
    },
  };
}

function makeStore(overrides: Partial<SoundBuddyApi> = {}) {
  const mock = createMockSoundBuddy({
    loadSessionMix: async () => ({ success: true as const, saved: false, mix: mix() }),
    ...overrides,
  });
  const timers = manualTimers();
  const store = createSessionMixStore(() => mock.api as unknown as SessionMixApi, timers.schedule, () => NOW);
  const calls = (method: string) => mock.calls.filter((c) => c.method === method).map((c) => c.args[0]);
  return { store, mock, timers, calls };
}

describe('load', () => {
  it('holds the default mix, mixer off, for a session without mix.json', async () => {
    const { store } = makeStore();
    await store.getState().load(DIR);
    expect(store.getState()).toMatchObject({ sessionDir: DIR, mix: mix(), enabled: false, error: null });
  });

  it('turns the mixer on when the session has a saved mix', async () => {
    const { store } = makeStore({ loadSessionMix: async () => ({ success: true as const, saved: true, mix: mix(-6) }) });
    await store.getState().load(DIR);
    expect(store.getState()).toMatchObject({ enabled: true, mix: mix(-6) });
    expect(store.getState().playbackMix()).toEqual(mix(-6));
  });

  it('shows why a saved mix could not load and keeps the mixer off', async () => {
    const { store } = makeStore({ loadSessionMix: async () => ({ success: false as const, error: 'Track "t2" has no mixer strip' }) });
    await store.getState().load(DIR);
    expect(store.getState()).toMatchObject({ mix: null, enabled: false, error: 'Track "t2" has no mixer strip' });
    expect(store.getState().playbackMix()).toBeUndefined();
  });

  it('switching sessions writes the previous session\'s pending edit first', async () => {
    const { store, timers, calls } = makeStore({ loadSessionMix: async () => ({ success: true as const, saved: true, mix: mix() }) });
    await store.getState().load('/rec/old');
    store.getState().edit((m) => updateTrack(m, 't1', { gainDb: -6 }));
    await store.getState().load(DIR);
    timers.runAll();
    expect(calls('saveSessionMix')).toEqual([{ sessionDir: '/rec/old', mix: mix(-6) }]);
  });

  it('ignores an empty session dir', async () => {
    const { store, calls } = makeStore();
    await store.getState().load('');
    expect(calls('loadSessionMix')).toEqual([]);
  });

  it('a stale load for a previous session is dropped', async () => {
    let resolveFirst: (v: unknown) => void = () => {};
    let n = 0;
    const { store } = makeStore({
      loadSessionMix: () => {
        n += 1;
        if (n === 1) return new Promise((r) => { resolveFirst = r; }) as never;
        return Promise.resolve({ success: true as const, saved: true, mix: mix(-3) });
      },
    });
    const first = store.getState().load('/old');
    await store.getState().load(DIR);
    resolveFirst({ success: true, saved: true, mix: mix(-20) });
    await first;
    expect(store.getState()).toMatchObject({ sessionDir: DIR, mix: mix(-3) });
  });
});

describe('enable / disable', () => {
  it('enable saves the current mix at once; disable removes mix.json', async () => {
    const { store, calls } = makeStore();
    await store.getState().load(DIR);
    await store.getState().enable();
    expect(store.getState().enabled).toBe(true);
    expect(calls('saveSessionMix')).toEqual([{ sessionDir: DIR, mix: mix() }]);
    await store.getState().disable();
    expect(store.getState().enabled).toBe(false);
    expect(calls('saveSessionMix').at(-1)).toEqual({ sessionDir: DIR, mix: null });
  });

  it('a failed save is shown and leaves the mixer state as it was', async () => {
    const { store } = makeStore({ saveSessionMix: async () => ({ success: false, error: 'Could not save the mix (EACCES).' }) });
    await store.getState().load(DIR);
    await store.getState().enable();
    expect(store.getState()).toMatchObject({ enabled: false, error: 'Could not save the mix (EACCES).' });
  });

  it('enable without a loaded mix does nothing', async () => {
    const { store, calls } = makeStore();
    await store.getState().enable();
    expect(calls('saveSessionMix')).toEqual([]);
  });

  it('disable after an unreadable mix reloads the default so the engineer can start over', async () => {
    let n = 0;
    const { store } = makeStore({
      loadSessionMix: async () => {
        n += 1;
        return n === 1
          ? { success: false as const, error: 'mix.json could not be read' }
          : { success: true as const, saved: false, mix: mix() };
      },
    });
    await store.getState().load(DIR);
    await store.getState().disable();
    expect(store.getState()).toMatchObject({ mix: mix(), enabled: false, error: null });
  });

  it('toggleCollapsed folds the panel', () => {
    const { store } = makeStore();
    store.getState().toggleCollapsed();
    expect(store.getState().collapsed).toBe(true);
    store.getState().toggleCollapsed();
    expect(store.getState().collapsed).toBe(false);
  });

  it('disable drops a pending debounced save', async () => {
    const { store, timers, calls } = makeStore({ loadSessionMix: async () => ({ success: true as const, saved: true, mix: mix() }) });
    await store.getState().load(DIR);
    store.getState().edit((m) => updateTrack(m, 't1', { gainDb: -6 }));
    await store.getState().disable();
    timers.runAll();
    expect(calls('saveSessionMix')).toEqual([{ sessionDir: DIR, mix: null }]);
  });
});

describe('edit', () => {
  it('applies the edit, hot-swaps it to playback, and saves once after the debounce', async () => {
    const { store, timers, calls } = makeStore({ loadSessionMix: async () => ({ success: true as const, saved: true, mix: mix() }) });
    await store.getState().load(DIR);
    store.getState().edit((m) => updateTrack(m, 't1', { gainDb: -3 }));
    store.getState().edit((m) => updateTrack(m, 't1', { gainDb: -6 }));
    expect(store.getState().mix).toEqual(mix(-6));
    expect(calls('setPlaybackMix')).toEqual([{ sessionDir: DIR, mix: mix(-3) }, { sessionDir: DIR, mix: mix(-6) }]);
    expect(timers.pending[0].ms).toBe(SAVE_DEBOUNCE_MS);
    expect(timers.live()).toBe(1);
    timers.runAll();
    expect(calls('saveSessionMix')).toEqual([{ sessionDir: DIR, mix: mix(-6) }]);
  });

  it('while the mixer is off, edits stay local (nothing played or saved)', async () => {
    const { store, timers, calls } = makeStore();
    await store.getState().load(DIR);
    store.getState().edit((m) => updateTrack(m, 't1', { gainDb: -6 }));
    expect(store.getState().mix).toEqual(mix(-6));
    expect(timers.live()).toBe(0);
    expect(calls('setPlaybackMix')).toEqual([]);
  });

  it('an edit with nothing loaded is ignored', () => {
    const { store } = makeStore();
    store.getState().edit((m) => updateTrack(m, 't1', { gainDb: -6 }));
    expect(store.getState().mix).toBeNull();
  });

  it('a rejected hot-swap is shown', async () => {
    const { store } = makeStore({
      loadSessionMix: async () => ({ success: true as const, saved: true, mix: mix() }),
      setPlaybackMix: async () => ({ success: false, error: 'Bus "x" does not exist' }),
    });
    await store.getState().load(DIR);
    store.getState().edit((m) => updateTrack(m, 't1', { gainDb: -6 }));
    await Promise.resolve();
    await Promise.resolve();
    expect(store.getState().error).toBe('Bus "x" does not exist');
  });

  it('flushSave writes a pending save immediately and only once', async () => {
    const { store, timers, calls } = makeStore({ loadSessionMix: async () => ({ success: true as const, saved: true, mix: mix() }) });
    await store.getState().load(DIR);
    store.getState().edit((m) => updateTrack(m, 't1', { gainDb: -6 }));
    await store.getState().flushSave();
    timers.runAll();
    await store.getState().flushSave();
    expect(calls('saveSessionMix')).toEqual([{ sessionDir: DIR, mix: mix(-6) }]);
  });
});

describe('bounce', () => {
  async function loaded(overrides: Partial<SoundBuddyApi> = {}) {
    const made = makeStore({ loadSessionMix: async () => ({ success: true as const, saved: true, mix: mix() }), ...overrides });
    await made.store.getState().load(DIR);
    made.store.getState().bindEvents();
    return made;
  }

  it('starts with the on-screen mix and tracks progress to done', async () => {
    const { store, mock, calls } = await loaded();
    await store.getState().bounce();
    expect(calls('startBounce')).toEqual([{ sessionDir: DIR, mix: mix() }]);
    expect(store.getState().bounceState.phase).toBe('running');
    mock.emit('onBounceEvent', { type: 'progress', fraction: 0.4 });
    expect(store.getState().bounceState.fraction).toBeCloseTo(0.4, 9);
    mock.emit('onBounceEvent', { type: 'done', outDir: '/rec/sunday/bounces/x', files: [{ busId: 'main', name: 'Main', path: '/p' }] });
    expect(store.getState().bounceState).toMatchObject({ phase: 'done', outDir: '/rec/sunday/bounces/x', fileCount: 1 });
  });

  it('reports cancel, a refused start and a mid-bounce error', async () => {
    const { store, mock, calls } = await loaded();
    await store.getState().bounce();
    await store.getState().cancelBounce();
    expect(calls('cancelBounce')).toHaveLength(1);
    mock.emit('onBounceEvent', { type: 'cancelled' });
    expect(store.getState().bounceState.phase).toBe('cancelled');
    mock.emit('onBounceEvent', { error: 'stem not found' });
    expect(store.getState().bounceState).toMatchObject({ phase: 'error', error: 'stem not found' });

    const refused = await loaded({ startBounce: async () => ({ success: false, error: 'requires a Pro license' }) });
    await refused.store.getState().bounce();
    expect(refused.store.getState().bounceState).toMatchObject({ phase: 'error', error: 'requires a Pro license' });
  });

  it('ignores malformed bounce events and needs a loaded mix', async () => {
    const { store, mock } = await loaded();
    mock.emit('onBounceEvent', null);
    mock.emit('onBounceEvent', { type: 'start' });
    expect(store.getState().bounceState.phase).toBe('idle');
    const empty = makeStore();
    await empty.store.getState().bounce();
    expect(empty.calls('startBounce')).toEqual([]);
  });

  it('revealBounce opens the output folder', async () => {
    const { store, mock, calls } = await loaded();
    await store.getState().revealBounce();
    expect(calls('revealPath')).toEqual([]);
    mock.emit('onBounceEvent', { type: 'done', outDir: '/out', files: [] });
    await store.getState().revealBounce();
    expect(calls('revealPath')).toEqual(['/out']);
  });
});

describe('playback events', () => {
  it('keeps the latest bus peaks and engine warnings', async () => {
    const { store, mock } = makeStore();
    store.getState().bindEvents();
    store.getState().bindEvents(); // idempotent
    mock.emit('onPlaybackEvent', { type: 'level', tracks: [], buses: [{ id: 'main', name: 'Main', rms: -20, peak: -6, clipping: false }] });
    expect(store.getState().busLevels).toEqual({ main: { peak: -6, clipping: false } });
    mock.emit('onPlaybackEvent', { type: 'level', tracks: [] });
    expect(store.getState().busLevels).toEqual({ main: { peak: -6, clipping: false } });
    mock.emit('onPlaybackEvent', { type: 'warning', code: 'device-fold', message: 'folded to stereo' });
    expect(store.getState().warning).toBe('folded to stereo');
    mock.emit('onPlaybackEvent', { type: 'ended' });
    expect(store.getState().busLevels).toEqual({});
    mock.emit('onPlaybackEvent', null);
    expect(store.getState().warning).toBe('folded to stereo');
  });

  it('drops playback.py\'s inserts warning: the panel explains inserts in its own words (#1951)', () => {
    const { store, mock } = makeStore();
    store.getState().bindEvents();
    mock.emit('onPlaybackEvent', { type: 'warning', code: 'inserts-need-native-engine', message: 'The bounce skips them' });
    expect(store.getState().warning).toBeNull();
  });
});

describe('default scheduler', () => {
  it('debounces saves on a real timer and cancels a superseded one', async () => {
    vi.useFakeTimers();
    try {
      const mock = createMockSoundBuddy({ loadSessionMix: async () => ({ success: true as const, saved: true, mix: mix() }) });
      const store = createSessionMixStore(() => mock.api as unknown as SessionMixApi);
      await store.getState().load(DIR);
      store.getState().edit((m) => updateTrack(m, 't1', { gainDb: -3 }));
      store.getState().edit((m) => updateTrack(m, 't1', { gainDb: -6 }));
      vi.advanceTimersByTime(SAVE_DEBOUNCE_MS);
      const saves = mock.calls.filter((c) => c.method === 'saveSessionMix').map((c) => c.args[0]);
      expect(saves).toEqual([{ sessionDir: DIR, mix: mix(-6) }]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('fallback messages and sparse events', () => {
  it('uses actionable defaults when the main process gives no error text', async () => {
    const { store, mock } = makeStore({
      loadSessionMix: async () => ({ success: true as const, saved: true, mix: mix() }),
      saveSessionMix: async () => ({ success: false }),
      setPlaybackMix: async () => ({ success: false }),
      startBounce: async () => ({ success: false }),
    });
    await store.getState().load(DIR);
    await store.getState().disable(); // save fails → stays on
    expect(store.getState()).toMatchObject({ enabled: true, error: 'Could not save the mix.' });
    store.getState().edit((m) => updateTrack(m, 't1', { gainDb: -6 }));
    await Promise.resolve();
    await Promise.resolve();
    expect(store.getState().error).toBe('Could not apply the mix change.');
    await store.getState().bounce();
    expect(store.getState().bounceState.error).toBe('Could not start the bounce.');
    store.getState().bindEvents();
    mock.emit('onBounceEvent', { type: 'progress' });
    expect(store.getState().bounceState).toMatchObject({ phase: 'running', fraction: 0 });
    mock.emit('onBounceEvent', { type: 'done' });
    expect(store.getState().bounceState).toMatchObject({ phase: 'done', outDir: null, fileCount: 0 });
    mock.emit('onPlaybackEvent', { type: 'warning' });
    expect(store.getState().warning).toBeNull();
  });

  it('never saves without a session folder', async () => {
    const { store, calls } = makeStore();
    store.setState({ mix: mix(), sessionDir: null });
    await store.getState().enable();
    expect(calls('saveSessionMix')).toEqual([]);
    expect(store.getState().enabled).toBe(false);
  });
});

const DYN: MixPluginDto = { componentId: 'aufx:dcmp:appl', name: 'AUDynamicsProcessor', manufacturer: 'Apple', hasCustomView: false };

function withInsert(m: SessionMixDto): SessionMixDto {
  return { ...m, main: { ...m.main, inserts: [{ kind: 'au', componentId: DYN.componentId, name: DYN.name, bypass: false }] } };
}

describe('insert picker and plugin list (#1951)', () => {
  it('opening the picker lists plugins once and caches them', async () => {
    let lists = 0;
    const { store } = makeStore({ listMixPlugins: async () => { lists += 1; return { success: true as const, plugins: [DYN] }; } });
    store.getState().openInsertPicker('track:t1');
    expect(store.getState()).toMatchObject({ insertPicker: { owner: 'track:t1', query: '' }, pluginsLoading: true });
    await store.getState().loadPlugins();
    expect(store.getState()).toMatchObject({ plugins: [DYN], pluginsLoading: false, pluginsError: null });
    store.getState().closeInsertPicker();
    expect(store.getState().insertPicker).toBeNull();
    store.getState().openInsertPicker('main');
    await store.getState().loadPlugins();
    expect(lists).toBe(1);
  });

  it('search keeps the owner; a query with no picker open is ignored', () => {
    const { store } = makeStore({ listMixPlugins: async () => ({ success: true as const, plugins: [] }) });
    store.getState().setInsertQuery('verb');
    expect(store.getState().insertPicker).toBeNull();
    store.getState().openInsertPicker('bus:aux-1');
    store.getState().setInsertQuery('verb');
    expect(store.getState().insertPicker).toEqual({ owner: 'bus:aux-1', query: 'verb' });
  });

  it('shows the helper\'s actionable error and retries on request', async () => {
    let fail = true;
    const { store } = makeStore({
      listMixPlugins: async () => (fail
        ? { success: false as const, error: 'The Sound Buddy mix engine is missing from this install — reinstall Sound Buddy' }
        : { success: true as const, plugins: [DYN] }),
    });
    await store.getState().loadPlugins();
    expect(store.getState()).toMatchObject({ plugins: null, pluginsLoading: false, pluginsError: expect.stringContaining('reinstall Sound Buddy') });
    fail = false;
    await store.getState().retryPlugins();
    expect(store.getState()).toMatchObject({ plugins: [DYN], pluginsError: null });
  });

  it('a thrown list call becomes an actionable error, and a list in flight is not started twice', async () => {
    let release: () => void = () => {};
    let n = 0;
    const { store } = makeStore({
      listMixPlugins: () => {
        n += 1;
        return new Promise((_res, rej) => { release = () => rej(new Error('ipc gone')); });
      },
    });
    const first = store.getState().loadPlugins();
    await store.getState().loadPlugins();
    expect(n).toBe(1);
    release();
    await first;
    expect(store.getState().pluginsError).toMatch(/Could not list Audio Units \(ipc gone\)/);
  });

  it('switching sessions closes the picker but keeps the plugin cache', async () => {
    const { store } = makeStore({ listMixPlugins: async () => ({ success: true as const, plugins: [DYN] }) });
    await store.getState().loadPlugins();
    store.getState().openInsertPicker('main');
    await store.getState().load(DIR);
    expect(store.getState()).toMatchObject({ insertPicker: null, plugins: [DYN] });
  });
});

describe('bounce with inserts → native engine (#1951)', () => {
  async function loadedWithInserts(overrides: Partial<SoundBuddyApi> = {}) {
    const made = makeStore({ loadSessionMix: async () => ({ success: true as const, saved: true, mix: withInsert(mix()) }), ...overrides });
    await made.store.getState().load(DIR);
    made.store.getState().bindEvents();
    return made;
  }

  it('saves the mix, renders it natively into bounces/<stamp>, and tracks progress to done', async () => {
    let finish: (v: unknown) => void = () => {};
    const renders: unknown[] = [];
    const { store, mock, calls } = await loadedWithInserts({
      renderMixNative: (opts) => { renders.push(opts); return new Promise((res) => { finish = res; }) as never; },
    });
    const running = store.getState().bounce();
    await Promise.resolve();
    await Promise.resolve();
    expect(calls('saveSessionMix')).toEqual([{ sessionDir: DIR, mix: withInsert(mix()) }]);
    expect(calls('startBounce')).toEqual([]);
    expect(renders).toEqual([{ sessionDir: DIR, outDir: `${DIR}/bounces/20261220T120000Z` }]);
    expect(store.getState().bounceState).toMatchObject({ phase: 'running', engine: 'native' });
    mock.emit('onMixRenderEvent', { type: 'progress', fraction: 0.25, renderedSeconds: 3 });
    expect(store.getState().bounceState.fraction).toBeCloseTo(0.25, 9);
    mock.emit('onMixRenderEvent', { type: 'warning', message: 'Pro-Q 3 is not installed — it was bypassed.' });
    expect(store.getState().warning).toBe('Pro-Q 3 is not installed — it was bypassed.');
    finish({ success: true, seconds: 12, outputs: [{ id: 'main', path: `${DIR}/bounces/20261220T120000Z/main.wav` }, { id: 'aux-1', path: '/x' }] });
    await running;
    expect(store.getState().bounceState).toMatchObject({ phase: 'done', fraction: 1, fileCount: 2, outDir: `${DIR}/bounces/20261220T120000Z` });
  });

  it('cancel stops the native render, not bounce.py', async () => {
    let finish: (v: unknown) => void = () => {};
    let cancels = 0;
    const { store, calls } = await loadedWithInserts({
      renderMixNative: () => new Promise((res) => { finish = res; }) as never,
      cancelRenderMixNative: async () => { cancels += 1; finish({ success: false, cancelled: true, error: 'Render cancelled.' }); return { success: true as const }; },
    });
    const running = store.getState().bounce();
    await Promise.resolve();
    await Promise.resolve();
    await store.getState().cancelBounce();
    await running;
    expect(cancels).toBe(1);
    expect(calls('cancelBounce')).toEqual([]);
    expect(store.getState().bounceState.phase).toBe('cancelled');
  });

  it('surfaces the helper\'s actionable error', async () => {
    const { store } = await loadedWithInserts({
      renderMixNative: async () => ({ success: false as const, code: 'plugin', error: 'Could not load "Pro-Q 3" — reinstall it or remove the insert.' }),
    });
    await store.getState().bounce();
    expect(store.getState().bounceState).toMatchObject({ phase: 'error', error: 'Could not load "Pro-Q 3" — reinstall it or remove the insert.' });
  });

  it('a thrown render call and a failed save both become bounce errors', async () => {
    const thrown = await loadedWithInserts({ renderMixNative: async () => { throw new Error('ipc gone'); } });
    await thrown.store.getState().bounce();
    expect(thrown.store.getState().bounceState.error).toMatch(/The native bounce could not run \(ipc gone\)/);

    const unsaved = await loadedWithInserts({ saveSessionMix: async () => ({ success: false, error: 'Disk full — free some space.' }) });
    await unsaved.store.getState().bounce();
    expect(unsaved.calls('renderMixNative')).toEqual([]);
    expect(unsaved.store.getState().bounceState).toMatchObject({ phase: 'error', error: 'Disk full — free some space.' });
  });

  it('a render that finishes after a session switch does not touch the new session', async () => {
    let finish: (v: unknown) => void = () => {};
    const { store } = await loadedWithInserts({ renderMixNative: () => new Promise((res) => { finish = res; }) as never });
    const running = store.getState().bounce();
    await Promise.resolve();
    await Promise.resolve();
    await store.getState().load('/rec/other');
    finish({ success: true, seconds: 1, outputs: [] });
    await running;
    expect(store.getState().bounceState.phase).toBe('idle');
  });

  it('render events while bounce.py runs are ignored, and malformed ones too', async () => {
    const { store, mock } = makeStore({ loadSessionMix: async () => ({ success: true as const, saved: true, mix: mix() }) });
    await store.getState().load(DIR);
    store.getState().bindEvents();
    await store.getState().bounce();
    expect(store.getState().bounceState.engine).toBe('python');
    mock.emit('onMixRenderEvent', { type: 'progress', fraction: 0.9, renderedSeconds: 1 });
    mock.emit('onMixRenderEvent', null);
    expect(store.getState().bounceState.fraction).toBe(0);
  });
});

describe('native bounce folder', () => {
  it('stamps like bounce.py (UTC, YYYYMMDDTHHMMSSZ)', () => {
    expect(bounceStamp(new Date('2026-03-04T05:06:07.890Z'))).toBe('20260304T050607Z');
  });

  it('uses the real clock by default and tolerates a trailing slash on the session dir', async () => {
    const renders: { outDir?: string }[] = [];
    const mock = createMockSoundBuddy({
      loadSessionMix: async () => ({ success: true as const, saved: true, mix: withInsert(mix()) }),
      renderMixNative: async (opts) => { renders.push(opts); return { success: true as const, seconds: 1, outputs: [] }; },
    });
    const store = createSessionMixStore(() => mock.api as unknown as SessionMixApi);
    await store.getState().load(`${DIR}/`);
    await store.getState().bounce();
    expect(renders[0].outDir).toMatch(/^\/rec\/sunday\/bounces\/\d{8}T\d{6}Z$/);
    expect(store.getState().bounceState).toMatchObject({ phase: 'done', fileCount: 0 });
  });
});
