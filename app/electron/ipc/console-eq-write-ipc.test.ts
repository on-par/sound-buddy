// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, vi, beforeEach } from 'vitest';

const handlers = new Map<string, (...args: unknown[]) => unknown>();
vi.mock('electron', () => ({
  app: { isPackaged: false },
  ipcMain: { handle: (ch: string, fn: (...args: unknown[]) => unknown) => handlers.set(ch, fn) },
}));
vi.mock('../logger', () => ({ log: vi.fn() }));
const getSettingsMock = vi.hoisted(() => vi.fn());
vi.mock('../settings', () => ({ getSettings: () => getSettingsMock() }));
vi.mock('./console', () => ({ isValidConsoleIp: (ip: unknown) => ip === '192.168.1.50' }));
const readNodeLineMock = vi.hoisted(() => vi.fn());
vi.mock('./console-channel-state', () => ({ readNodeLine: (...a: unknown[]) => readNodeLineMock(...a) }));
const sentPackets = vi.hoisted(() => [] as Uint8Array[]);
vi.mock('dgram', () => ({
  createSocket: (type: string) => {
    expect(type).toBe('udp4');
    return {
      bind: (cb: () => void) => cb(),
      send: (msg: Uint8Array, _port: number, _ip: string, cb: (err: Error | null) => void) => {
        sentPackets.push(msg);
        cb(null);
      },
      on: () => {},
      close: () => {},
    };
  },
}));

import { registerConsoleEqWriteHandlers, EQ_WRITE_READ_ATTEMPTS } from './console-eq-write-ipc';
import type { VocalEqConsoleWriter } from './console-eq-write';

const IP = '192.168.1.50';
const LINES: Record<string, string> = {
  '/ch/02/mix': '/ch/02/mix ON -10.0 OFF +0 OFF -oo',
  '/ch/02/preamp': '/ch/02/preamp +0.0 OFF ON 24 80',
  '/ch/02/eq': '/ch/02/eq ON',
  '/ch/02/eq/1': '/ch/02/eq/1 PEQ 200.0 -2.00 2.0',
  '/ch/02/eq/2': '/ch/02/eq/2 PEQ 1k00 +0.00 2.0',
  '/ch/02/eq/3': '/ch/02/eq/3 PEQ 3k00 +1.00 2.0',
  '/ch/02/eq/4': '/ch/02/eq/4 HShv 10k00 +2.00 0.7',
};

beforeEach(() => {
  handlers.clear();
  sentPackets.length = 0;
  readNodeLineMock.mockReset();
  getSettingsMock.mockReturnValue({ consoleNetworkConsentGranted: true, vocalAutoEqConsoleWriteEnabled: true });
});

describe('registerConsoleEqWriteHandlers', () => {
  it('registers exactly the apply and undo channels', () => {
    registerConsoleEqWriteHandlers();
    expect([...handlers.keys()]).toEqual(['apply-vocal-eq-to-console', 'undo-vocal-eq-on-console']);
  });

  it('delegates each call to the writer with settings read fresh in main', async () => {
    const writer: VocalEqConsoleWriter = {
      apply: vi.fn(async () => ({ success: true as const, mismatches: [], undoAvailable: true })),
      undo: vi.fn(async () => ({ success: true as const, mismatches: [], undoAvailable: false })),
      hasSnapshot: () => false,
    };
    registerConsoleEqWriteHandlers(writer);
    await handlers.get('apply-vocal-eq-to-console')!({}, { ip: IP });
    getSettingsMock.mockReturnValue({ consoleNetworkConsentGranted: false });
    await handlers.get('undo-vocal-eq-on-console')!({}, { ip: IP, channel: 2 });
    expect(writer.apply).toHaveBeenCalledWith({ consoleNetworkConsentGranted: true, vocalAutoEqConsoleWriteEnabled: true }, { ip: IP });
    expect(writer.undo).toHaveBeenCalledWith({ consoleNetworkConsentGranted: false }, { ip: IP, channel: 2 });
  });

  it('the default writer reads over /node, sends real UDP datagrams and settles before readback', async () => {
    readNodeLineMock.mockImplementation(async (_deps: unknown, _ip: string, path: string, _opts: unknown, attempts: number) => {
      expect(attempts).toBe(EQ_WRITE_READ_ATTEMPTS);
      return LINES[path];
    });
    registerConsoleEqWriteHandlers();
    const result = await handlers.get('apply-vocal-eq-to-console')!({}, {
      ip: IP,
      channel: 2,
      hpf: { freqHz: 80, slope: 24 },
      bands: [{ type: 'peq', freqHz: 200, gainDb: -2, q: 2 }],
    });
    // The fake console never changes, so readback reports bands 2-4 and EQ
    // still differing from the plan — proving the full send + read path ran.
    expect(result).toMatchObject({ success: true, undoAvailable: true });
    expect(sentPackets.length).toBeGreaterThan(0);
    expect(readNodeLineMock).toHaveBeenCalledTimes(2 * Object.keys(LINES).length);
  });

  it('the default writer refuses an invalid IP through the injected check', async () => {
    registerConsoleEqWriteHandlers();
    const result = await handlers.get('undo-vocal-eq-on-console')!({}, { ip: '10.0.0.9', channel: 2 });
    expect(result).toMatchObject({ success: false, error: expect.stringMatching(/console IP/) });
  });
});
