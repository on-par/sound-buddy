// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'events';
import { readCardChannelMap } from './console-card-map';
import type { ConsoleDiscoverySocket, ConsoleDiscoveryDeps } from './console-discovery';
import { ConsoleNetworkConsentError } from '../console-network-consent';
import {
  encodeOscMessage,
  decodeOscMessage,
  CARD_CHANNEL_MAP_NODE_PATHS,
} from '@sound-buddy/console/dist-cjs/index.js';

type FakeSocket = ConsoleDiscoverySocket & {
  bind: ReturnType<typeof vi.fn>;
  send: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  emit: EventEmitter['emit'];
};

const IP = '192.168.1.77';
const GRANTED = { consoleNetworkConsentGranted: true };
const DENIED = { consoleNetworkConsentGranted: false };
const FAST = { timeoutMs: 5, maxRetries: 0 };

// The owner's rig (#1942): card 1-30 = strips 1-30 through user routing, card
// 31/32 = console Outputs 1/2 = Main L/R.
function ownerLine(path: string): string | null {
  if (path === '/config/routing') return '/config/routing REC';
  if (path === '/config/routing/IN') return '/config/routing/IN UIN1-8 UIN9-16 UIN17-24 UIN25-32 AUX1-4';
  if (path === '/config/routing/CARD') return '/config/routing/CARD UOUT1-8 UOUT9-16 UOUT17-24 UOUT25-32';
  if (path === '/config/userrout/in') return `/config/userrout/in ${Array.from({ length: 32 }, (_, i) => i + 1).join(' ')}`;
  if (path === '/config/userrout/out') {
    return `/config/userrout/out ${[...Array.from({ length: 30 }, (_, i) => i + 1), 169, 170].join(' ')}`;
  }
  if (path === '/outputs/main/01') return '/outputs/main/01 1 POST OFF';
  if (path === '/outputs/main/02') return '/outputs/main/02 2 POST OFF';
  const ch = /^\/ch\/(\d+)\/config$/.exec(path);
  if (ch) return `${path} "Strip ${Number(ch[1])}" 1 RD ${Number(ch[1])}`;
  return `${path} 0 POST OFF`;
}

function responder(line: (path: string) => string | null, sent: string[]): ConsoleDiscoveryDeps['createSocket'] {
  return () => {
    const emitter = new EventEmitter();
    const socket = emitter as unknown as FakeSocket;
    socket.bind = vi.fn((cb: () => void) => cb());
    socket.close = vi.fn();
    socket.send = vi.fn((msg: Uint8Array) => {
      const decoded = decodeOscMessage(new Uint8Array(msg));
      const arg = decoded.args[0];
      const path = arg && arg.type === 's' ? arg.value : '';
      sent.push(`${decoded.address} ${path}`);
      const reply = line(path);
      if (reply === null) return;
      queueMicrotask(() =>
        socket.emit(
          'message',
          Buffer.from(encodeOscMessage({ address: '/node', args: [{ type: 's', value: `${reply}\n` }] })),
          { address: IP }
        )
      );
    });
    return socket;
  };
}

describe('readCardChannelMap', () => {
  it('refuses before opening any socket when console network consent is not granted', async () => {
    const createSocket = vi.fn();
    await expect(readCardChannelMap({ createSocket, log: vi.fn() }, DENIED, IP)).rejects.toBeInstanceOf(
      ConsoleNetworkConsentError
    );
    expect(createSocket).not.toHaveBeenCalled();
  });

  it("reads only /node and resolves the owner's card layout", async () => {
    const sent: string[] = [];
    const map = await readCardChannelMap({ createSocket: responder(ownerLine, sent), log: vi.fn() }, GRANTED, IP);

    expect(map).toHaveLength(32);
    expect(map[0]).toEqual({ cardChannel: 1, label: 'Strip 1', kind: 'channel', stripIndex: 1, resolution: 'routed' });
    expect(map[29]).toMatchObject({ label: 'Strip 30', stripIndex: 30, resolution: 'routed' });
    expect(map[30]).toMatchObject({ label: 'Main L', kind: 'main-l', resolution: 'routed' });
    expect(map[31]).toMatchObject({ label: 'Main R', kind: 'main-r', resolution: 'routed' });
    expect(new Set(sent.map((s) => s.split(' ')[0]))).toEqual(new Set(['/node']));
    expect(sent).toHaveLength(CARD_CHANNEL_MAP_NODE_PATHS.length + 2);
  });

  it('treats unanswered user routing (firmware before 4) as unknown and falls back to assumed', async () => {
    const sent: string[] = [];
    const log = vi.fn();
    const line = (path: string) => (path.startsWith('/config/userrout') ? null : ownerLine(path));
    const map = await readCardChannelMap({ createSocket: responder(line, sent), log }, GRANTED, IP, { queryOptions: FAST });

    expect(map[0]).toMatchObject({ label: 'Strip 1', resolution: 'assumed' });
    expect(map[31]).toMatchObject({ label: 'Strip 32', resolution: 'assumed' });
    expect(log).toHaveBeenCalledWith(expect.stringContaining('/config/userrout/in'));
  });

  it('rejects with an actionable message when a required node does not answer', async () => {
    const line = (path: string) => (path === '/config/routing/CARD' ? null : ownerLine(path));
    await expect(
      readCardChannelMap({ createSocket: responder(line, []), log: vi.fn() }, GRANTED, IP, { queryOptions: FAST })
    ).rejects.toThrow(/did not answer "\/config\/routing\/CARD".*Check the console is powered on/);
  });
});
