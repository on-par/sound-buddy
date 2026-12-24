// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, afterEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const createSocketMock = vi.hoisted(() => vi.fn());
vi.mock('dgram', () => ({ createSocket: (...args: unknown[]) => createSocketMock(...args) }));

import { createSharedConsoleSocket } from './console-shared-socket';
import { queryConsole, parseStatusReply, startConsoleHeartbeat } from './console-connection';
import { startChannelStateSubscription, type ConsoleChannelState } from './console-channel-state';
import type { ConsoleDiscoverySocket } from './console-discovery';
import { decodeOscMessage } from '@sound-buddy/console/dist-cjs/index.js';

const GRANTED = { consoleNetworkConsentGranted: true };
const IP = '10.0.0.5';
const CONSOLE_CLIENT_CAP = 4; // ADR-0063: a fifth client is refused in silence

type RawSocket = ConsoleDiscoverySocket & EventEmitter & {
  bind: ReturnType<typeof vi.fn>;
  setBroadcast: ReturnType<typeof vi.fn>;
  send: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
};

function rawSocket(): RawSocket {
  const socket = new EventEmitter() as unknown as RawSocket;
  socket.bind = vi.fn((cb: () => void) => cb());
  socket.setBroadcast = vi.fn();
  socket.send = vi.fn();
  socket.close = vi.fn();
  return socket;
}

// Incoming /node and /status replies, built by hand: the read-only OSC encoder
// refuses to encode addresses the app never sends with args.
function oscReply(address: string, values: string[]): Buffer {
  const padded = (s: string) => {
    const bytes = Buffer.from(s, 'utf8');
    return Buffer.concat([bytes, Buffer.alloc(4 - (bytes.length % 4))]);
  };
  return Buffer.concat([padded(address), padded(`,${'s'.repeat(values.length)}`), ...values.map(padded)]);
}

const sceneLines = fs
  .readFileSync(fileURLToPath(new URL('../../../packages/console/src/capture-2026-08-16.scn', import.meta.url)), 'utf8')
  .split('\n')
  .map((l) => l.trim());

/** A console that answers the first CONSOLE_CLIENT_CAP source ports it hears
 *  from and stays silent to every later one. */
function cappedConsole(): { createSocket: () => ConsoleDiscoverySocket; opened: () => number } {
  const known = new Set<RawSocket>();
  let opened = 0;
  return {
    opened: () => opened,
    createSocket: () => {
      opened += 1;
      const socket = rawSocket();
      socket.send = vi.fn((msg: Uint8Array) => {
        if (!known.has(socket) && known.size >= CONSOLE_CLIENT_CAP) return;
        known.add(socket);
        const request = decodeOscMessage(msg);
        const reply =
          request.address === '/status'
            ? oscReply('/status', ['active', IP, 'FOH'])
            : oscReply('node', [`${sceneLines.find((l) => l.startsWith(`${(request.args[0] as { value: string }).value} `))}\n`]);
        queueMicrotask(() => socket.emit('message', reply, { address: IP }));
      });
      return socket;
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  createSocketMock.mockReset();
});

describe('a console watch against a desk that caps clients at four (v0.10.2 drop)', () => {
  it('reads all 32 channels and stays online because poll and heartbeat share one source port', async () => {
    vi.useFakeTimers();
    const desk = cappedConsole();
    const log = vi.fn();
    const shared = createSharedConsoleSocket({ createSocket: desk.createSocket, log }, IP);
    const deps = { log, createSocket: shared.createSocket };
    const snapshots: ConsoleChannelState[][] = [];
    const errors: string[] = [];
    const link: string[] = [];

    const poll = startChannelStateSubscription(deps, GRANTED, IP, (c) => snapshots.push(c), (e) => errors.push(e));
    const stopHeartbeat = startConsoleHeartbeat(deps, GRANTED, IP, (s) => link.push(s));
    await vi.advanceTimersByTimeAsync(11_000);
    poll.stop();
    stopHeartbeat();
    shared.close();

    expect(errors).toEqual([]);
    expect(snapshots.length).toBeGreaterThan(5);
    expect(snapshots.every((c) => c.length === 32)).toBe(true);
    expect(link).toEqual(['online', 'online', 'online']);
    expect(desk.opened()).toBe(1);
  });

  it('the same desk goes silent when every query opens its own socket, which is what v0.10.2 did', async () => {
    vi.useFakeTimers();
    const desk = cappedConsole();
    const errors: string[] = [];

    const poll = startChannelStateSubscription({ log: vi.fn(), createSocket: desk.createSocket }, GRANTED, IP, vi.fn(), (e) => errors.push(e));
    await vi.advanceTimersByTimeAsync(10_000);
    poll.stop();

    expect(errors[0]).toContain('(4 of 96 reads completed)');
  });
});

describe('createSharedConsoleSocket', () => {
  it('opens a default udp4 socket lazily, binds it once, and keeps it open between queries', async () => {
    const raw = rawSocket();
    createSocketMock.mockReturnValue(raw);
    const shared = createSharedConsoleSocket({ log: vi.fn() }, IP);
    expect(createSocketMock).not.toHaveBeenCalled();

    for (let i = 0; i < 2; i++) {
      const pending = queryConsole({ log: vi.fn(), createSocket: shared.createSocket }, IP, '/status', parseStatusReply);
      raw.emit('message', oscReply('/status', ['active', IP, 'FOH']), { address: IP });
      await expect(pending).resolves.toMatchObject({ name: 'FOH' });
    }

    expect(createSocketMock).toHaveBeenCalledExactlyOnceWith('udp4');
    expect(raw.bind).toHaveBeenCalledTimes(1);
    expect(raw.close).not.toHaveBeenCalled();
    shared.close();
    expect(raw.close).toHaveBeenCalledTimes(1);
  });

  it('holds every waiting query until the one bind completes', () => {
    const raw = rawSocket();
    let bound!: () => void;
    raw.bind = vi.fn((cb: () => void) => {
      bound = cb;
    });
    const shared = createSharedConsoleSocket({ createSocket: () => raw, log: vi.fn() }, IP);
    const ready = [vi.fn(), vi.fn()];

    for (const cb of ready) shared.createSocket().bind(cb);
    expect(ready[0]).not.toHaveBeenCalled();
    bound();

    expect(ready[0]).toHaveBeenCalledTimes(1);
    expect(ready[1]).toHaveBeenCalledTimes(1);
    expect(raw.bind).toHaveBeenCalledTimes(1);
  });

  it('forwards setBroadcast and send to the real socket', () => {
    const raw = rawSocket();
    const client = createSharedConsoleSocket({ createSocket: () => raw, log: vi.fn() }, IP).createSocket();
    client.bind(() => {});

    client.setBroadcast(true);
    client.send(new Uint8Array([1]), 10023, IP);

    expect(raw.setBroadcast).toHaveBeenCalledWith(true);
    expect(raw.send).toHaveBeenCalledWith(new Uint8Array([1]), 10023, IP);
  });

  it('a socket error fails the waiting query, logs its code, and the next query gets a fresh socket', async () => {
    const raws = [rawSocket(), rawSocket()];
    let next = 0;
    const log = vi.fn();
    const shared = createSharedConsoleSocket({ createSocket: () => raws[next++], log }, IP);
    const deps = { log, createSocket: shared.createSocket };

    const failed = queryConsole(deps, IP, '/status', parseStatusReply);
    raws[0].emit('error', Object.assign(new Error('send EHOSTUNREACH'), { code: 'EHOSTUNREACH' }));
    await expect(failed).rejects.toThrow('EHOSTUNREACH');
    raws[0].emit('error', new Error('late error from the retired socket'));

    expect(raws[0].close).toHaveBeenCalledTimes(1);
    expect(log.mock.calls.filter(([m]) => String(m).includes('EHOSTUNREACH'))).toHaveLength(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining(`socket error EHOSTUNREACH for ${IP}`));
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/closed socket for 10\.0\.0\.5: late error/));
    const recovered = queryConsole(deps, IP, '/status', parseStatusReply);
    raws[1].emit('message', oscReply('/status', ['active', IP, 'FOH']), { address: IP });
    await expect(recovered).resolves.toMatchObject({ state: 'active' });
  });

  it('logs an error that carries no code by its message', () => {
    const raw = rawSocket();
    const log = vi.fn();
    createSharedConsoleSocket({ createSocket: () => raw, log }, IP).createSocket();

    raw.emit('error', new Error('odd failure'));

    expect(log).toHaveBeenCalledWith(expect.stringContaining('odd failure'));
  });

  it('close() fails in-flight and later queries at once and opens no new socket', async () => {
    const create = vi.fn(() => rawSocket());
    const shared = createSharedConsoleSocket({ createSocket: create, log: vi.fn() }, IP);
    const deps = { log: vi.fn(), createSocket: shared.createSocket };
    const inFlight = queryConsole(deps, IP, '/status', parseStatusReply);

    shared.close();

    await expect(inFlight).rejects.toThrow('watch stopped');
    await expect(queryConsole(deps, IP, '/status', parseStatusReply)).rejects.toThrow('watch stopped');
    expect(create).toHaveBeenCalledTimes(1);
  });
});
