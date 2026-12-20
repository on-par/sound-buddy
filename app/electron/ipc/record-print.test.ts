// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, vi, beforeEach } from 'vitest';

const handlers = new Map<string, (...args: unknown[]) => unknown>();
vi.mock('electron', () => ({
  ipcMain: { handle: (ch: string, fn: (...args: unknown[]) => unknown) => handlers.set(ch, fn) },
  app: { isPackaged: false },
}));
vi.mock('../logger', () => ({ log: vi.fn() }));
vi.mock('../license', () => ({ isEntitled: () => true }));
vi.mock('./shared', () => ({ REPO_ROOT: '/repo', childEnv: () => ({}) }));

import { PRINT_NOT_ENTITLED_ERROR, registerRecordPrintHandlers } from './record-print';

const MIX = {
  version: 1,
  tracks: [{ trackId: 't1' }, { trackId: 't2' }],
  buses: [],
  main: { gainDb: 0, mute: false, output: [0, 1], inserts: [] },
};

function setup(entitled = true) {
  handlers.clear();
  const runner = { setMix: vi.fn(() => ({ success: true as const })) };
  registerRecordPrintHandlers({ runner: runner as never, entitled: () => entitled });
  const call = (arg: unknown) => (handlers.get('set-record-print-mix') as (e: unknown, a: unknown) => Promise<unknown>)({}, arg);
  return { runner, call };
}

beforeEach(() => handlers.clear());

describe('set-record-print-mix', () => {
  it('forwards a well-formed mix to the running print', async () => {
    const { runner, call } = setup();
    expect(await call(MIX)).toEqual({ success: true });
    expect(runner.setMix).toHaveBeenCalledWith(MIX);
  });

  it('refuses garbage, a mix with other track ids, and an unlicensed caller', async () => {
    const a = setup();
    expect(await a.call({ version: 1 })).toMatchObject({ success: false });
    expect(await a.call(null)).toMatchObject({ success: false });
    expect(await a.call({ ...MIX, tracks: [{ trackId: 'kick' }] })).toMatchObject({ success: false, error: expect.stringMatching(/t1/) });
    expect(a.runner.setMix).not.toHaveBeenCalled();
    expect(await setup(false).call(MIX)).toEqual({ success: false, error: PRINT_NOT_ENTITLED_ERROR });
  });
});
