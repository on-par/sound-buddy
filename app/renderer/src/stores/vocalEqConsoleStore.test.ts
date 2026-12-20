// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, vi } from 'vitest';
import type { VocalEqSuggestion } from '@sound-buddy/audio-engine/dist/vocal-eq/index.js';
import type { VocalEqConsoleWriteResult } from '../../../electron/ipc/api';
import {
  createVocalEqConsoleStore,
  applyRequestFor,
  useVocalEqConsoleStore,
  APPLY_FAILED_COPY,
  type VocalEqConsoleDeps,
} from './vocalEqConsoleStore';

const IP = '192.168.1.50';
const suggestion: VocalEqSuggestion = {
  mode: 'absolute',
  hpf: { freqHz: 95, slope: 18 },
  bands: [
    { type: 'peq', freqHz: 3150, gainDb: -3.5, q: 2, reason: 'resonance' },
    { type: 'peq', freqHz: 250, gainDb: -2, q: 1.4, reason: 'over-target' },
  ],
  lowFundamentalHz: 120,
  errorBeforeDb: 4,
  errorAfterDb: 1,
  deviationDb: [],
  predictedDeviationDb: [],
};

const ok = (undoAvailable: boolean, mismatches: string[] = []): VocalEqConsoleWriteResult => ({ success: true, mismatches, undoAvailable });

function setup(over: Partial<VocalEqConsoleDeps> = {}) {
  const deps: VocalEqConsoleDeps = {
    apply: vi.fn(async () => ok(true)),
    undo: vi.fn(async () => ok(false)),
    ...over,
  };
  return { store: createVocalEqConsoleStore(deps), deps };
}

describe('applyRequestFor', () => {
  it('sends only the HPF and the bell bands’ numbers, never reasons or curves', () => {
    expect(applyRequestFor(IP, 5, suggestion)).toEqual({
      ip: IP,
      channel: 5,
      hpf: { freqHz: 95, slope: 18 },
      bands: [
        { type: 'peq', freqHz: 3150, gainDb: -3.5, q: 2 },
        { type: 'peq', freqHz: 250, gainDb: -2, q: 1.4 },
      ],
    });
  });
});

describe('vocalEqConsoleStore', () => {
  it('starts idle with no channel picked and nothing to undo', () => {
    const { store } = setup();
    expect(store.getState()).toMatchObject({ channel: null, status: 'idle', undoTarget: null, message: null, error: null });
  });

  it('remembers the picked channel and clears an old error', () => {
    const { store } = setup();
    store.setState({ error: 'x' });
    store.getState().setChannel(7);
    expect(store.getState()).toMatchObject({ channel: 7, error: null });
    store.getState().setChannel(null);
    expect(store.getState().channel).toBeNull();
  });

  it('apply: sends the request, then offers Undo for that console and channel', async () => {
    const { store, deps } = setup();
    store.getState().setChannel(5);
    const pending = store.getState().apply(IP, suggestion);
    expect(store.getState().status).toBe('applying');
    await pending;
    expect(deps.apply).toHaveBeenCalledWith(applyRequestFor(IP, 5, suggestion));
    expect(store.getState()).toMatchObject({
      status: 'idle',
      undoTarget: { ip: IP, channel: 5 },
      error: null,
      message: expect.stringMatching(/Applied to channel 5/),
    });
  });

  it('apply: says which values did not land', async () => {
    const { store } = setup({ apply: vi.fn(async () => ok(true, ['band 1 gain (wanted -3.5 dB, console has -2.0 dB)'])) });
    store.getState().setChannel(5);
    await store.getState().apply(IP, suggestion);
    expect(store.getState().message).toMatch(/band 1 gain .*Undo on console/);
  });

  it('apply: shows main’s refusal and keeps Undo only if main still holds a snapshot', async () => {
    const { store } = setup({ apply: vi.fn(async () => ({ success: false as const, error: 'Channel 5 is muted…', undoAvailable: false })) });
    store.getState().setChannel(5);
    await store.getState().apply(IP, suggestion);
    expect(store.getState()).toMatchObject({ status: 'idle', error: 'Channel 5 is muted…', undoTarget: null, message: null });

    const partial = setup({ apply: vi.fn(async () => ({ success: false as const, error: 'send failed', undoAvailable: true })) });
    partial.store.getState().setChannel(2);
    await partial.store.getState().apply(IP, suggestion);
    expect(partial.store.getState().undoTarget).toEqual({ ip: IP, channel: 2 });
  });

  it('apply: a thrown bridge error becomes actionable copy', async () => {
    const { store } = setup({ apply: vi.fn(async () => { throw new Error('ipc gone'); }) });
    store.getState().setChannel(5);
    await store.getState().apply(IP, suggestion);
    expect(store.getState()).toMatchObject({ status: 'idle', error: APPLY_FAILED_COPY });
  });

  it('apply: does nothing without a channel or while busy', async () => {
    const { store, deps } = setup();
    await store.getState().apply(IP, suggestion);
    expect(deps.apply).not.toHaveBeenCalled();
    store.getState().setChannel(5);
    store.setState({ status: 'undoing' });
    await store.getState().apply(IP, suggestion);
    expect(deps.apply).not.toHaveBeenCalled();
  });

  it('undo: targets the console and channel that were applied, with no EQ values', async () => {
    const { store, deps } = setup();
    store.getState().setChannel(5);
    await store.getState().apply(IP, suggestion);
    store.getState().setChannel(9);
    const pending = store.getState().undo();
    expect(store.getState().status).toBe('undoing');
    await pending;
    expect(deps.undo).toHaveBeenCalledWith({ ip: IP, channel: 5 });
    expect(store.getState()).toMatchObject({ status: 'idle', undoTarget: null, message: expect.stringMatching(/Channel 5 is back/) });
  });

  it('undo: keeps the target when the restore did not fully land or failed', async () => {
    const mismatch = setup({ undo: vi.fn(async () => ok(true, ['EQ on (wanted off, console has on)'])) });
    mismatch.store.getState().setChannel(5);
    await mismatch.store.getState().apply(IP, suggestion);
    await mismatch.store.getState().undo();
    expect(mismatch.store.getState()).toMatchObject({ undoTarget: { ip: IP, channel: 5 }, message: expect.stringMatching(/EQ on .*Undo on console again/) });

    const failed = setup({ undo: vi.fn(async () => ({ success: false as const, error: 'unreachable', undoAvailable: true })) });
    failed.store.getState().setChannel(5);
    await failed.store.getState().apply(IP, suggestion);
    await failed.store.getState().undo();
    expect(failed.store.getState()).toMatchObject({ error: 'unreachable', undoTarget: { ip: IP, channel: 5 } });

    const thrown = setup({ undo: vi.fn(async () => { throw new Error('x'); }) });
    thrown.store.getState().setChannel(5);
    await thrown.store.getState().apply(IP, suggestion);
    await thrown.store.getState().undo();
    expect(thrown.store.getState()).toMatchObject({ error: APPLY_FAILED_COPY, undoTarget: { ip: IP, channel: 5 } });
  });

  it('undo: does nothing with no target or while busy', async () => {
    const { store, deps } = setup();
    await store.getState().undo();
    store.setState({ undoTarget: { ip: IP, channel: 1 }, status: 'applying' });
    await store.getState().undo();
    expect(deps.undo).not.toHaveBeenCalled();
  });

  it('the app singleton applies and undoes through the preload bridge', async () => {
    const calls: [string, unknown][] = [];
    vi.stubGlobal('window', {
      soundBuddy: {
        applyVocalEqToConsole: async (r: unknown) => { calls.push(['apply', r]); return ok(true); },
        undoVocalEqOnConsole: async (r: unknown) => { calls.push(['undo', r]); return ok(false); },
      },
    });
    const store = useVocalEqConsoleStore;
    expect(store.getState().status).toBe('idle');
    store.getState().setChannel(4);
    await store.getState().apply(IP, suggestion);
    await store.getState().undo();
    expect(calls).toEqual([['apply', applyRequestFor(IP, 4, suggestion)], ['undo', { ip: IP, channel: 4 }]]);
    vi.unstubAllGlobals();
  });
});
