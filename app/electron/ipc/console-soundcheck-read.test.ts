// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { encodeOscMessage, decodeOscMessage } from '@sound-buddy/console/dist-cjs/index.js';
import {
  SOUNDCHECK_STATIC_NODE_PATHS,
  soundcheckChannelNodePaths,
} from '@sound-buddy/console/dist-cjs/soundcheck-read.js';
import { ConsoleNetworkConsentError } from '../console-network-consent';
import type { ConsoleDiscoverySocket } from './console-discovery';
import { createSharedConsoleSocket } from './console-shared-socket';
import { SoundcheckReadError, readSoundcheckChannel, readSoundcheckStatic } from './console-soundcheck-read';

const IP = '192.168.1.77';
const GRANTED = { consoleNetworkConsentGranted: true };
const DENIED = { consoleNetworkConsentGranted: false };
const FAST = { queryOptions: { timeoutMs: 5, maxRetries: 0 } };
const MAX_CHANNEL_QUERIES = 45;

const captured = new Map(
  fs
    .readFileSync(fileURLToPath(new URL('../../../packages/console/src/capture-2026-08-16.scn', import.meta.url)), 'utf8')
    .split('\n')
    .filter((line) => line.startsWith('/'))
    .map((line) => [line.split(/\s/, 1)[0], line])
);

/** A desk behind one real shared socket. `changes` overrides a line; null leaves it unanswered. */
function fakeDesk(changes: Record<string, string | null> = {}) {
  const sent: Array<{ address: string; path: string }> = [];
  const stats = { rawSockets: 0, inFlight: 0, maxInFlight: 0 };
  const createRaw = (): ConsoleDiscoverySocket => {
    stats.rawSockets += 1;
    let onMessage: (msg: Buffer, rinfo: { address: string }) => void = () => undefined;
    return {
      bind: (cb) => cb(),
      setBroadcast: () => undefined,
      close: () => undefined,
      on: (event: string, listener: unknown) => {
        if (event === 'message') onMessage = listener as typeof onMessage;
      },
      send: (msg) => {
        const { address, args } = decodeOscMessage(new Uint8Array(msg));
        const path = args[0]?.type === 's' ? args[0].value : '';
        sent.push({ address, path });
        const reply = path in changes ? changes[path] : captured.get(path);
        if (reply === null || reply === undefined) return;
        stats.inFlight += 1;
        stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
        queueMicrotask(() => {
          stats.inFlight -= 1;
          onMessage(Buffer.from(encodeOscMessage({ address: '/node', args: [{ type: 's', value: `${reply}\n` }] })), {
            address: IP,
          });
        });
      },
    };
  };
  const log = vi.fn();
  const shared = createSharedConsoleSocket({ log, createSocket: createRaw }, IP);
  const logWarn = vi.fn();
  return { deps: { log, logWarn, createSocket: shared.createSocket }, log, logWarn, sent, stats };
}

async function failure(read: Promise<unknown>): Promise<SoundcheckReadError> {
  const err = await read.then(
    () => null,
    (e: unknown) => e
  );
  expect(err).toBeInstanceOf(SoundcheckReadError);
  return err as SoundcheckReadError;
}

describe('readSoundcheckChannel', () => {
  it('refuses before opening a socket without consent', async () => {
    const createSocket = vi.fn();
    await expect(readSoundcheckChannel({ createSocket, log: vi.fn(), logWarn: vi.fn() }, DENIED, IP, 1)).rejects.toBeInstanceOf(
      ConsoleNetworkConsentError
    );
    expect(createSocket).not.toHaveBeenCalled();
  });

  it('reads one channel with at most 45 sequential /node queries over one socket', async () => {
    const { deps, sent, stats } = fakeDesk();
    const read = await readSoundcheckChannel(deps, GRANTED, IP, 1);

    expect(sent.every((s) => s.address === '/node')).toBe(true);
    expect(sent.map((s) => s.path)).toEqual(soundcheckChannelNodePaths(1));
    expect(sent.length).toBeLessThanOrEqual(MAX_CHANNEL_QUERIES);
    expect(stats).toEqual({ rawSockets: 1, inFlight: 0, maxInFlight: 1 });
    expect(read.strip.dynamics.thr).toBe(-23);
    expect(read.mute).toEqual({ muted: true, reason: 'strip-off' });
  });

  it('fails the whole read on an unanswered line, even after an earlier good read', async () => {
    const changes: Record<string, string | null> = {};
    const { deps, logWarn, sent } = fakeDesk(changes);
    await readSoundcheckChannel(deps, GRANTED, IP, 1, FAST);
    sent.length = 0;
    changes['/ch/01/gate'] = null;

    const err = await failure(readSoundcheckChannel(deps, GRANTED, IP, 1, FAST));
    expect(err.message).toContain('"/ch/01/gate"');
    expect(err.cause).toBeInstanceOf(Error);
    expect(sent.at(-1)?.path).toBe('/ch/01/gate');
    expect(logWarn).toHaveBeenCalledTimes(1);
    expect(logWarn).toHaveBeenCalledWith(expect.stringMatching(/console-soundcheck-read: .*\/ch\/01\/gate.*192\.168\.1\.77/));
  });

  it('fails the read on a line that does not parse and keeps the line text out of the log', async () => {
    const { deps, log, logWarn } = fakeDesk({ '/ch/01/config': '/ch/01/config Secret' });
    const err = await failure(readSoundcheckChannel(deps, GRANTED, IP, 1));
    expect(err.message).toContain('"/ch/01/config"');
    expect(logWarn).toHaveBeenCalledTimes(1);
    const logged = [...log.mock.calls, ...logWarn.mock.calls].flat().join('\n');
    expect(logged).toContain('/ch/01/config');
    expect(logged).not.toContain('Secret');
  });

  it('refuses a channel outside 1 to 32 before opening a socket', async () => {
    const { deps, stats } = fakeDesk();
    await expect(readSoundcheckChannel(deps, GRANTED, IP, 33)).rejects.toThrow('from 1 to 32');
    expect(stats.rawSockets).toBe(0);
  });
});

describe('readSoundcheckStatic', () => {
  it('refuses before opening a socket without consent', async () => {
    const createSocket = vi.fn();
    await expect(readSoundcheckStatic({ createSocket, log: vi.fn(), logWarn: vi.fn() }, DENIED, IP)).rejects.toBeInstanceOf(
      ConsoleNetworkConsentError
    );
    expect(createSocket).not.toHaveBeenCalled();
  });

  it('reads the FX slots alone when no channel is focused', async () => {
    const { deps, sent } = fakeDesk();
    const { fxSlots } = await readSoundcheckStatic(deps, GRANTED, IP);
    expect(sent).toEqual(SOUNDCHECK_STATIC_NODE_PATHS.map((path) => ({ address: '/node', path })));
    expect(fxSlots.map((s) => s.type)).toEqual(['VRM', 'PLAT', 'PLAT', 'DLY', 'GEQ2', 'GEQ2', 'GEQ2', 'ENH']);
    expect(fxSlots.every((s) => s.par === null)).toBe(true);
  });

  it('adds /fx/N/par only for the slots the focused channel feeds', async () => {
    const { deps, sent } = fakeDesk();
    const focus = await readSoundcheckChannel(deps, GRANTED, IP, 1);
    sent.length = 0;
    const { fxSlots } = await readSoundcheckStatic(deps, GRANTED, IP, focus);
    expect(sent.slice(SOUNDCHECK_STATIC_NODE_PATHS.length)).toEqual([
      { address: '/node', path: '/fx/3/par' },
      { address: '/node', path: '/fx/4/par' },
    ]);
    expect(fxSlots.filter((s) => s.par !== null).map((s) => s.slot)).toEqual([3, 4]);
  });

  it('fails on an unanswered or unreadable line, naming the path', async () => {
    const silent = fakeDesk({ '/fx/2/source': null });
    expect((await failure(readSoundcheckStatic(silent.deps, GRANTED, IP, undefined, FAST))).message).toContain('"/fx/2/source"');

    const garbled = fakeDesk({ '/fx/3/par': '/fx/3/par 1 2' });
    const focus = await readSoundcheckChannel(garbled.deps, GRANTED, IP, 1);
    expect((await failure(readSoundcheckStatic(garbled.deps, GRANTED, IP, focus))).message).toContain('"/fx/3/par"');
  });
});
