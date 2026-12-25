// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// The session's own rules: when it opens a socket, how it orders console work,
// and what it does on the way down. The runs on top are in orchestrator.test.ts.

import { describe, expect, it, vi } from 'vitest';
import { decodeOscMessage } from '@sound-buddy/console/dist-cjs/index.js';
import { GRID_FREQS } from '@sound-buddy/audio-engine/dist-cjs/profiles/index.js';
import { encodeOscBytes } from '@sound-buddy/console/dist-cjs/osc-encode.js';

vi.mock('electron', () => ({ app: { isPackaged: false } }));

import type { ConsoleDiscoverySocket } from '../ipc/console-discovery';
import type { ConsoleLiveTapLink, ConsoleLiveTapListener } from '../ipc/console-live-tap';
import { createSharedConsoleSocket } from '../ipc/console-shared-socket';
import { SOUNDCHECK_WRITE_COPY as WRITER } from '../ipc/console-soundcheck-write';
import { SOUNDCHECK_COPY as COPY } from './copy';
import { createSoundcheckSession, type OpenSoundcheckSession, type SoundcheckSessionDeps, type SoundcheckSessionHooks } from './session';

const IP = '192.168.1.77';
const OPEN: OpenSoundcheckSession = {
  sessionId: 's1',
  sessionDir: '/recordings/sunday',
  mode: 'apply',
  ip: IP,
  tracks: [{ trackIndex: 0, channel: 5, confirmed: true }],
};
const online = (ip: string | null, status: 'online' | 'offline' = 'online'): ConsoleLiveTapLink => ({
  type: 'link',
  ip,
  link: { status, metersDegraded: false },
});
const GRID_POINTS = GRID_FREQS.length;
const meterLine = (extra: object = {}) => ({
  type: 'meter',
  ts: 1,
  channels: [{ rms: -30, peak: -18, clipping: false, curve: Array.from({ length: GRID_POINTS }, () => -40) }],
  ...extra,
});

function setup() {
  const policy = { featureEnabled: true, entitled: true, consentGranted: true, applyEnabled: true };
  /** Datagrams in the order they left. */
  const asked: string[] = [];
  const raw = { opened: 0, closed: 0 };
  const taps = new Set<ConsoleLiveTapListener>();
  const mics = new Set<(line: Record<string, unknown>) => void>();
  const powers = new Set<(event: 'suspend' | 'lock-screen') => void>();
  let link = online(IP);
  const createRaw = (): ConsoleDiscoverySocket => {
    raw.opened += 1;
    let onMessage: (msg: Buffer, rinfo: { address: string }) => void = () => undefined;
    return {
      bind: (cb) => cb(),
      setBroadcast: () => undefined,
      close: () => void (raw.closed += 1),
      on: (event: string, listener: unknown) => {
        if (event === 'message') onMessage = listener as typeof onMessage;
      },
      send: (msg) => {
        const { address, args } = decodeOscMessage(new Uint8Array(msg));
        const path = String(args[0]?.value ?? address);
        asked.push(path);
        if (path.includes('silent')) return;
        const reply = encodeOscBytes({ address: '/node', args: [{ type: 's', value: `${path} ON\n` }] });
        setImmediate(() => onMessage(Buffer.from(reply), { address: IP }));
      },
    };
  };
  const deps = {
    getPolicy: () => ({ ...policy }),
    openSocket: vi.fn((ip: string) => createSharedConsoleSocket({ log: vi.fn(), createSocket: createRaw }, ip)),
    onLiveTap: (listener) => (taps.add(listener), () => void taps.delete(listener)),
    latestLink: () => link,
    onMeasurementLine: (listener) => (mics.add(listener), () => void mics.delete(listener)),
    onPowerEvent: (listener) => (powers.add(listener), () => void powers.delete(listener)),
    capturesDir: '/captures',
    writeFile: async () => undefined,
    now: () => 5000,
    sleep: async () => undefined,
    startTimer: () => () => undefined,
    log: vi.fn(),
    logWarn: vi.fn(),
    queryOptions: { timeoutMs: 5, maxRetries: 0 },
  } satisfies SoundcheckSessionDeps;
  const hooks = {
    getStep: () => null,
    onArmState: vi.fn(),
    onTick: vi.fn(),
    onMeters: vi.fn(),
    onLinkLost: vi.fn(),
  } satisfies SoundcheckSessionHooks;
  return {
    session: createSoundcheckSession(deps, hooks),
    deps,
    hooks,
    policy,
    asked,
    raw,
    setLink: (next: ConsoleLiveTapLink) => void (link = next),
    tap: (event: Parameters<ConsoleLiveTapListener>[0]) => taps.forEach((listener) => listener(event)),
    mic: (line: Record<string, unknown>) => mics.forEach((listener) => listener(line)),
    listeners: () => taps.size + mics.size + powers.size,
  };
}

describe('starting a session', () => {
  it.each<[string, (s: ReturnType<typeof setup>) => void, string]>([
    ['no console watch runs', (s) => s.setLink(online(null)), COPY.needsConsole],
    ['the watch is offline', (s) => s.setLink(online(IP, 'offline')), COPY.needsConsole],
    ['the watch is on another console', (s) => s.setLink(online('10.0.0.9')), COPY.otherConsole],
    ['network consent is missing', (s) => void (s.policy.consentGranted = false), WRITER.needsConsent],
  ])('refuses and opens no socket when %s', (_name, change, error) => {
    const s = setup();
    change(s);
    expect(s.session.start(OPEN)).toEqual({ success: false, error });
    expect(s.deps.openSocket).not.toHaveBeenCalled();
    expect(s.listeners()).toBe(0);
    expect(s.session.current()).toBeNull();
  });

  it('holds one session at a time', () => {
    const s = setup();
    expect(s.session.start(OPEN)).toEqual({ success: true });
    expect(s.session.start({ ...OPEN, sessionId: 's2' })).toEqual({ success: false, error: COPY.sessionActive });
    expect(s.session.current()!.sessionId).toBe('s1');
    expect(s.deps.openSocket).toHaveBeenCalledExactlyOnceWith(IP);
  });
});

describe('the console queue', () => {
  it('runs one job at a time, in order, over one socket', async () => {
    const s = setup();
    s.session.start(OPEN);
    const paths = [['/a/1', '/a/2'], ['/b/1', '/b/2'], ['/c/1']];
    const results = await Promise.all(paths.map((p) => s.session.readLines(p)));
    expect(s.asked).toEqual(paths.flat());
    expect(results.map((lines) => [...lines.keys()])).toEqual(paths);
    expect(s.raw.opened).toBe(1);
  });

  it('carries on after a job that failed, and gives the failure to its own caller', async () => {
    const s = setup();
    s.session.start(OPEN);
    const broken = s.session.readLines(['/silent']);
    const next = s.session.readLines(['/b/1']);
    await expect(broken).rejects.toThrow();
    expect((await next).get('/b/1')).toContain('ON');
  });

  it('checks consent again before every read', async () => {
    const s = setup();
    s.session.start(OPEN);
    s.policy.consentGranted = false;
    await expect(s.session.readLines(['/a/1'])).rejects.toThrow();
    expect(s.asked).toEqual([]);
  });

  it('refuses a read without a session, and one still waiting when the session stops', async () => {
    const s = setup();
    await expect(s.session.readLines(['/a/1'])).rejects.toThrow(COPY.needsSession);
    s.session.start(OPEN);
    const running = s.session.readLines(['/a/1', '/a/2']);
    const waiting = s.session.readLines(['/b/1']);
    waiting.catch(() => undefined);
    while (s.asked.length === 0) await Promise.resolve();
    const stopped = s.session.stop();
    expect((await running).size).toBe(2);
    await expect(waiting).rejects.toThrow(COPY.needsSession);
    await stopped;
    expect(s.asked).toEqual(['/a/1', '/a/2']);
  });
});

describe('a suggest session', () => {
  it('cannot be armed, whoever asks', async () => {
    const s = setup();
    s.session.start({ ...OPEN, mode: 'suggest' });
    expect(await s.session.arm()).toEqual({ success: false, error: WRITER.needsSetting });
    expect(s.asked).toEqual([]);
  });
});

describe('stopping a session', () => {
  it('closes the socket and drops every listener, once', async () => {
    const s = setup();
    s.session.start(OPEN);
    await s.session.readLines(['/a/1']);
    await Promise.all([s.session.stop(), s.session.stop()]);
    expect(s.raw).toEqual({ opened: 1, closed: 1 });
    expect(s.listeners()).toBe(0);
    expect(s.session.current()).toBeNull();
    expect(s.session.isLinkOnline()).toBe(false);
  });

  it('does nothing without a session', async () => {
    const s = setup();
    await s.session.stop();
    expect(s.deps.log).not.toHaveBeenCalled();
  });
});

describe('live events', () => {
  it('passes good ticks on and warns once for a field that stays broken', () => {
    const s = setup();
    s.session.start(OPEN);
    expect(s.session.lastTickAt()).toBeNull();
    for (let i = 0; i < 3; i++) s.mic(meterLine({ channels: [] }));
    s.mic({ type: 'status' });
    expect(s.hooks.onTick).not.toHaveBeenCalled();
    expect(s.session.lastTickAt()).toBeNull();
    expect(s.deps.logWarn).toHaveBeenCalledTimes(1);
    s.mic(meterLine());
    expect(s.hooks.onTick).toHaveBeenCalledTimes(1);
    expect(s.session.lastTickAt()).toBe(5000);
  });

  it('takes meters from its own console only', () => {
    const s = setup();
    s.session.start(OPEN);
    const meters = { inputs: [0.5], gateGainReduction: [], dynamicsGainReduction: [] };
    s.tap({ type: 'meters', ip: '10.0.0.9', meters });
    expect(s.session.lastMetersAt()).toBeNull();
    s.tap({ type: 'meters', ip: IP, meters });
    expect(s.hooks.onMeters).toHaveBeenCalledExactlyOnceWith([0.5]);
    expect(s.session.lastMetersAt()).toBe(5000);
  });

  it.each([online(IP, 'offline'), online(null), online('10.0.0.9')])('reports a lost link: %o', (event) => {
    const s = setup();
    s.session.start(OPEN);
    s.tap(online(IP));
    expect(s.hooks.onLinkLost).not.toHaveBeenCalled();
    s.tap(event);
    expect(s.hooks.onLinkLost).toHaveBeenCalledTimes(1);
  });
});
