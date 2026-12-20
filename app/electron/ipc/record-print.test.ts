// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, vi, beforeEach } from 'vitest';

const handlers = new Map<string, (...args: unknown[]) => unknown>();
vi.mock('electron', () => ({
  ipcMain: { handle: (ch: string, fn: (...args: unknown[]) => unknown) => handlers.set(ch, fn) },
  app: { isPackaged: false },
  dialog: {},
}));
vi.mock('../logger', () => ({ log: vi.fn() }));
vi.mock('../license', () => ({ isEntitled: () => true }));
vi.mock('./shared', () => ({ REPO_ROOT: '/repo', childEnv: () => ({}) }));

import {
  PRINT_MIX_UNREADABLE_ERROR,
  PRINT_NOT_ENTITLED_ERROR,
  loadPrintMixFile,
  registerRecordPrintHandlers,
} from './record-print';

const MIX = {
  version: 1,
  tracks: [{ trackId: 't1' }, { trackId: 't2' }],
  buses: [],
  main: { gainDb: 0, mute: false, output: [0, 1], inserts: [] },
};

function setup(over: { entitled?: boolean; picked?: string | null; file?: string } = {}) {
  handlers.clear();
  const runner = { setMix: vi.fn(() => ({ success: true as const })) };
  registerRecordPrintHandlers({
    runner: runner as never,
    pickFile: async () => (over.picked === undefined ? '/m/mix.json' : over.picked),
    readFile: () => over.file ?? JSON.stringify(MIX),
    entitled: () => over.entitled ?? true,
  });
  const call = (ch: string, arg: unknown) => (handlers.get(ch) as (e: unknown, a: unknown) => Promise<unknown>)({}, arg);
  return { runner, call };
}

beforeEach(() => handlers.clear());

describe('loadPrintMixFile', () => {
  it('returns the mix when it has one strip per armed track', () => {
    expect(loadPrintMixFile('/m/mix.json', 2, () => JSON.stringify(MIX))).toEqual({ success: true, mix: MIX, path: '/m/mix.json' });
  });

  it('refuses unreadable files and mixes for other tracks', () => {
    expect(loadPrintMixFile('/m/x', 2, () => 'nope')).toEqual({ success: false, error: PRINT_MIX_UNREADABLE_ERROR });
    expect(loadPrintMixFile('/m/x', 2, () => { throw new Error('ENOENT'); })).toEqual({ success: false, error: PRINT_MIX_UNREADABLE_ERROR });
    expect(loadPrintMixFile('/m/x', 3, () => JSON.stringify(MIX))).toMatchObject({ success: false, error: expect.stringMatching(/3 tracks are armed/) });
  });
});

describe('set-record-print-mix', () => {
  it('forwards a well-formed mix to the running print', async () => {
    const { runner, call } = setup();
    expect(await call('set-record-print-mix', MIX)).toEqual({ success: true });
    expect(runner.setMix).toHaveBeenCalledWith(MIX);
  });

  it('refuses garbage and an unlicensed caller', async () => {
    const a = setup();
    expect(await a.call('set-record-print-mix', { version: 1 })).toMatchObject({ success: false });
    expect(await a.call('set-record-print-mix', null)).toMatchObject({ success: false });
    expect(a.runner.setMix).not.toHaveBeenCalled();
    const b = setup({ entitled: false });
    expect(await b.call('set-record-print-mix', MIX)).toEqual({ success: false, error: PRINT_NOT_ENTITLED_ERROR });
  });
});

describe('load-record-print-mix', () => {
  it('picks, reads and checks a mix.json against the armed track count', async () => {
    expect(await setup().call('load-record-print-mix', 2)).toEqual({ success: true, mix: MIX, path: '/m/mix.json' });
    expect(await setup().call('load-record-print-mix', 'two')).toMatchObject({ success: false, error: expect.stringMatching(/0 tracks are armed/) });
  });

  it('is null when the picker is cancelled, and Pro only', async () => {
    expect(await setup({ picked: null }).call('load-record-print-mix', 2)).toBeNull();
    expect(await setup({ entitled: false }).call('load-record-print-mix', 2)).toEqual({ success: false, error: PRINT_NOT_ENTITLED_ERROR });
  });
});
