// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'events';
import { decodeOscMessage, encodeOscMessage } from '@sound-buddy/console/dist-cjs/index.js';
import { ConsoleNetworkConsentError } from '../console-network-consent';
import { readOneChannel } from './console-channel-read';
import type { ConsoleDiscoverySocket } from './console-discovery';

const IP = '192.168.1.77';
const GRANTED = { consoleNetworkConsentGranted: true };
const FAST = { timeoutMs: 5, maxRetries: 0 };

function consoleLine(path: string): string | null {
  const lines: Record<string, string> = {
    '/ch/03/config': '/ch/03/config "Pastor" 1 RD 3',
    '/ch/03/mix': '/ch/03/mix ON -10.5 OFF +0',
    '/ch/03/dyn': '/ch/03/dyn ON COMP PEAK LOG -23.0 5.0 1 0.00 10 10.0  151 POST 0 100 OFF',
    '/ch/03/preamp': '/ch/03/preamp +1.0 OFF ON 24 100',
  };
  const send = /^\/ch\/03\/mix\/(\d\d)$/.exec(path);
  return lines[path] ?? (send ? `${path} ON -5.0 +0 PRE` : null);
}

function setup(line: (path: string) => string | null) {
  const sent: string[] = [];
  const createSocket = vi.fn(() => {
    const socket = new EventEmitter() as unknown as ConsoleDiscoverySocket & EventEmitter;
    socket.bind = (cb: () => void) => cb();
    socket.close = () => undefined;
    socket.send = (msg: Uint8Array) => {
      const { address, args } = decodeOscMessage(new Uint8Array(msg));
      const path = String((args[0] as { value: unknown }).value);
      sent.push(`${address} ${path}`);
      const reply = line(path);
      if (reply === null) return;
      const packet = Buffer.from(encodeOscMessage({ address: '/node', args: [{ type: 's', value: `${reply}\n` }] }));
      queueMicrotask(() => socket.emit('message', packet, { address: IP }));
    };
    return socket;
  });
  return { sent, createSocket, deps: { createSocket, log: vi.fn() } };
}

describe('readOneChannel', () => {
  it('opens no socket without consent', async () => {
    const { deps, createSocket } = setup(consoleLine);
    await expect(readOneChannel(deps, { consoleNetworkConsentGranted: false }, IP, 3)).rejects.toBeInstanceOf(ConsoleNetworkConsentError);
    expect(createSocket).not.toHaveBeenCalled();
  });

  it('reads only the asked channel with /node, and leaves unanswered sections null', async () => {
    const { deps, sent } = setup(consoleLine);
    const { state, detail } = await readOneChannel(deps, GRANTED, IP, 3, { queryOptions: FAST, now: () => 42 });
    expect(state).toMatchObject({ index: 3, name: 'Pastor', faderDb: -10.5, on: true, dynamics: { on: true, thr: -23, ratio: 5 } });
    expect(detail.preamp).toMatchObject({ readAt: 42 });
    expect(detail.sends?.value).toHaveLength(16);
    expect(detail.gate).toBeNull();
    expect(detail.eq).toBeNull();
    expect(sent.every((s) => s.startsWith('/node /ch/03/'))).toBe(true);
    expect(deps.log).toHaveBeenCalledWith(expect.stringContaining('/ch/03/gate unanswered'));
  });

  it('fails with an actionable message when the channel itself does not answer', async () => {
    const { deps } = setup(() => null);
    await expect(readOneChannel(deps, GRANTED, IP, 3, { queryOptions: FAST })).rejects.toThrow(/No reply from console.*check the IP/);
  });
});
