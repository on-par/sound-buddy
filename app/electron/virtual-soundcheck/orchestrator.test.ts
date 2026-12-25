// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// The state machine against a simulated desk, room, mic and player on a virtual
// clock. The session, the queue, the shared socket, the armed writer, the OSC
// bytes and the DSP engines are the real ones: only the outside world is fake.

import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { decodeOscMessage, parseChannelStrips } from '@sound-buddy/console/dist-cjs/index.js';
import { encodeOscBytes } from '@sound-buddy/console/dist-cjs/osc-encode.js';
import { SOUNDCHECK_GRIDS as G } from '@sound-buddy/console/dist-cjs/soundcheck-scaling.js';

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => '/tmp/sound-buddy-test' },
  ipcMain: { handle: vi.fn() },
  powerMonitor: { on: vi.fn(), off: vi.fn() },
}));
vi.mock('../logger', () => ({ log: vi.fn(), logWarn: vi.fn(), logError: vi.fn() }));

import type { PlaybackOptions } from '../ipc/engine-loader';
import type { PlaybackLineListener, PlaybackSource } from '../ipc/playback';
import type { SessionPeaksDto } from '../ipc/api';
import type { ConsoleDiscoverySocket } from '../ipc/console-discovery';
import type { ConsoleLiveTapLink, ConsoleLiveTapListener } from '../ipc/console-live-tap';
import { createSharedConsoleSocket } from '../ipc/console-shared-socket';
import { SOUNDCHECK_IDLE_RELOCK_MS, SOUNDCHECK_WRITE_COPY as WRITER } from '../ipc/console-soundcheck-write';
import type { SoundcheckChannelRead } from '../ipc/console-soundcheck-read';
import type { SoundcheckResult, SoundcheckSessionState, StartSoundcheckSessionRequest } from '../ipc/virtual-soundcheck-contract';
import { loadSoundcheckEngines } from '../ipc/virtual-soundcheck-ipc';
import { SOUNDCHECK_COPY as COPY } from './copy';
import {
  LOOP_SECS,
  MAX_STAGE_ITERATIONS,
  PHASE_TRANSITIONS,
  createSoundcheckOrchestrator,
  currentEqOf,
  deskChanges,
  isOwnTrack,
  oneStep,
  pickLoop,
  playbackRoute,
  type SoundcheckManifestTrack,
  type SoundcheckOrchestratorDeps,
  type SoundcheckPhase,
} from './orchestrator';

const engines = loadSoundcheckEngines();
const FREQS = engines.pass.gridFreqs;
const IP = '192.168.1.77';
const CH = 5;
const STEP_MS = 100;
const READ_ADDRESSES = ['/node', '/xinfo'];

// ── The desk ─────────────────────────────────────────────────────────────────

const captured = fs
  .readFileSync(fileURLToPath(new URL('../../../packages/console/src/capture-2026-08-16.scn', import.meta.url)), 'utf8')
  .split('\n')
  .filter((line) => line.startsWith('/'))
  .map((line): [string, string] => [line.split(/\s/, 1)[0], line]);

/** One open channel with a flat EQ and the high-pass off. */
const openChannel = (channel: number, name: string): Record<string, string> => {
  const at = `/ch/${String(channel).padStart(2, '0')}`;
  return {
    [`${at}/config`]: `"${name}" 1 MG ${channel}`,
    [`${at}/mix`]: 'ON -10.0 ON +0 OFF   -oo',
    [`${at}/preamp`]: '+0.0 OFF OFF 24 100',
    [`${at}/gate`]: 'OFF GATE -40.0 20.0 10 50.2  258 0',
    [`${at}/dyn`]: 'OFF COMP PEAK LOG -23.0 3.0 1 3.00 10 10.0  151 POST 0 100 OFF',
    [`${at}/eq`]: 'ON',
    [`${at}/eq/1`]: 'PEQ 202.3 +0.00 2.0',
    [`${at}/eq/2`]: 'PEQ 496.6 +0.00 2.0',
    [`${at}/eq/3`]: 'PEQ 1k97 +0.00 2.0',
    [`${at}/eq/4`]: 'PEQ 5k04 +0.00 2.0',
    [`${at}/grp`]: '%00000001 %000001',
    [`${at}/mix/13`]: 'ON -20.0 +0 POST 0',
  };
};
const DESK: Record<string, string> = {
  ...openChannel(CH, 'Lead Vox'),
  ...openChannel(6, 'BGV 1'),
  ...openChannel(7, 'Kick'),
  '/config/mute': 'OFF OFF OFF OFF OFF OFF',
  '/dca/1': 'ON   0.0',
  '/fx/1/source': 'MIX13 MIX13',
  '/fxrtn/01/mix': 'ON -20.0 ON -100 OFF   -oo',
  '/fxrtn/02/mix': 'ON   -oo ON +100 OFF   -oo',
};

const freqText = (hz: number): string => (hz < 1000 ? hz.toFixed(1) : (hz / 1000).toFixed(2).replace('.', 'k'));
const onOff = (v: number): string => (v === 1 ? 'ON' : 'OFF');
type Show = [node: string, token: number, text: (raw: number) => string];
const SHOW: Record<string, Show> = {
  'eq/on': ['eq', 1, onOff],
  'preamp/hpon': ['preamp', 3, onOff],
  'preamp/hpslope': ['preamp', 4, (v) => ['12', '18', '24'][v]],
  'preamp/hpf': ['preamp', 5, (f) => G.hpfHz.toValue(f).toFixed(0)],
};
const BAND: Record<string, [number, (raw: number) => string]> = {
  type: [1, (v) => ['LCut', 'LShv', 'PEQ', 'VEQ', 'HShv', 'HCut'][v]],
  f: [2, (f) => freqText(G.eqFreqHz.toValue(f))],
  g: [3, (f) => `${G.eqGainDb.toValue(f) < 0 ? '' : '+'}${G.eqGainDb.toValue(f).toFixed(2)}`],
  q: [4, (f) => G.eqQ.toValue(f).toFixed(1)],
};

function createDesk(overrides: Record<string, string>) {
  const lines = new Map(captured);
  const set = (path: string, rest: string): void => void lines.set(path, `${path} ${rest}`);
  for (const [path, rest] of Object.entries({ ...DESK, ...overrides })) set(path, rest);
  const sent: string[] = [];
  const desk = {
    lines,
    set,
    sent,
    writes: () => sent.filter((address) => !READ_ADDRESSES.includes(address)),
    text: (path: string) => lines.get(path)!.slice(path.length).trim().replace(/\s+/g, ' '),
    silent: new Set<string>(),
    sockets: 0,
    /** Return false to lose the write. */
    onWrite: (_address: string): boolean => true,
    onSilence: (): void => undefined,
    /** How a reply is delivered. setImmediate lets a test act between two reads. */
    deliver: (reply: () => void): void => queueMicrotask(reply),
  };
  const createRaw = (): ConsoleDiscoverySocket => {
    desk.sockets += 1;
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
        const value = args[0]?.value as number | string;
        sent.push(address);
        const reply = (to: string, texts: string[]): void => {
          const packet = encodeOscBytes({ address: to, args: texts.map((text) => ({ type: 's', value: text })) });
          desk.deliver(() => onMessage(Buffer.from(packet), { address: IP }));
        };
        if (address === '/xinfo') return reply('/xinfo', [IP, 'FOH', 'M32R', '4.06']);
        if (address === '/node') {
          const line = lines.get(String(value));
          if (line === undefined || desk.silent.has(String(value))) return desk.onSilence();
          return reply('/node', [`${line}\n`]);
        }
        if (!desk.onWrite(address)) return;
        const [, strip, n, ...rest] = address.split('/');
        const leaf = rest.join('/');
        const band = /^eq\/([1-4])\/(\w+)$/.exec(leaf);
        const [node, token, text] = band ? ([`eq/${band[1]}`, ...BAND[band[2]]] as Show) : SHOW[leaf];
        const path = `/${strip}/${n}/${node}`;
        const tokens = lines.get(path)!.split(/\s+/);
        tokens[token] = text(value as number);
        lines.set(path, tokens.join(' '));
      },
    };
  };
  return { desk, createRaw };
}

// ── The recording ────────────────────────────────────────────────────────────

const TRACKS: SoundcheckManifestTrack[] = [
  { kind: 'mono', sourceChannels: [4] },
  { kind: 'mono', sourceChannels: [5] },
  { kind: 'mono', sourceChannels: [6] },
];
const REQUEST: StartSoundcheckSessionRequest = {
  sessionDir: '/recordings/sunday',
  mode: 'apply',
  ip: IP,
  tracks: [{ trackIndex: 0, channel: CH, confirmed: true }],
};

/** Peaks where the only loud part of every track starts at `loudFrom` seconds. */
function peaksOf(seconds: number, loudFrom = 0, tracks = 3): SessionPeaksDto {
  const perSecond = 10;
  const data = Buffer.alloc((seconds * perSecond + 1) * 2, 128);
  for (let b = loudFrom * perSecond; b < Math.min(seconds, loudFrom + LOOP_SECS) * perSecond; b++) data.set([20, 235], b * 2);
  return {
    bucketsPerSecond: perSecond,
    tracks: Array.from({ length: tracks }, (_, index) => ({
      index,
      label: `Track ${index}`,
      kind: 'mono' as const,
      bucketCount: seconds * perSecond + 1,
      data: data.toString('base64'),
    })),
  };
}

const target = engines.soundcheck.eqTargetForRole('lead-vocal');
/** A voice that matches its target apart from 5 dB too much around 500 Hz. */
const VOICE = FREQS.map((f) => {
  const shape = engines.vocal.logInterp(target.freqs, target.dbOffsets, f);
  const bump = 5 * Math.exp(-((Math.log2(f / 500) / 0.5) ** 2));
  return (f < 140 ? shape - 30 : shape) + bump - 45;
});

// ── The world ────────────────────────────────────────────────────────────────

interface WorldOptions {
  desk?: Record<string, string>;
  tracks?: SoundcheckManifestTrack[] | null;
  peaks?: SessionPeaksDto | null;
}

const worlds: Array<{ stop: () => void }> = [];
afterEach(() => {
  for (const world of worlds.splice(0)) world.stop();
});

function createWorld(options: WorldOptions = {}) {
  const { desk, createRaw } = createDesk(options.desk ?? {});
  const policy = { featureEnabled: true, entitled: true, consentGranted: true, applyEnabled: true };
  let now = Date.UTC(2026, 11, 24, 12);
  const timers = new Set<{ at: number; callback: () => void }>();
  const startTimer = (ms: number, callback: () => void): (() => void) => {
    const timer = { at: now + ms, callback };
    timers.add(timer);
    return () => void timers.delete(timer);
  };
  const taps = new Set<ConsoleLiveTapListener>();
  const mics = new Set<(line: Record<string, unknown>) => void>();
  const powers = new Set<(event: 'suspend' | 'lock-screen') => void>();
  const players = new Set<PlaybackLineListener>();
  let link: ConsoleLiveTapLink = { type: 'link', ip: IP, link: { status: 'online', metersDegraded: false } };
  let playing: { opts: PlaybackOptions; startedAt: number; pass: number } | null = null;
  const states: SoundcheckSessionState[] = [];
  const log = vi.fn();
  const logWarn = vi.fn();

  const world = {
    desk,
    policy,
    states,
    log,
    logWarn,
    starts: [] as PlaybackOptions[],
    stops: 0,
    files: [] as string[],
    /** Extra level (dB) of the room on the pass grid, from the EQ the desk holds. */
    room: (eqDb: number[]): number[] => eqDb,
    levelDb: 0,
    ambientDb: -120,
    mic: true,
    micClips: false,
    meters: true,
    /** The console channel each track really feeds. */
    wiring: [CH, 6, 7],
    trackClips: false,
    trackCurve: true,
    trackRms: (_tick: number): number => -20,
    loops: true,
    playbackError: null as string | null,
    /** Runs before every 100 ms of virtual time. */
    onStep: (): void => undefined,
    now: () => now,
    isPlaying: () => playing !== null,
    passNumber: () => playing?.pass ?? 0,
    setLink(ip: string | null, status: 'online' | 'offline' | 'unknown') {
      link = { type: 'link', ip, link: { status, metersDegraded: false } };
      for (const listener of [...taps]) listener(link);
    },
    power: (event: 'suspend' | 'lock-screen') => powers.forEach((listener) => listener(event)),
    line: (line: Record<string, unknown>, source: PlaybackSource = 'soundcheck') => [...players].forEach((listener) => listener(line, source)),
    listeners: () => taps.size + mics.size + powers.size + players.size,
    phases: () => log.mock.calls.flatMap(([m]) => /channel \d+ ([a-z]+)$/.exec(m as string)?.[1] ?? []) as SoundcheckPhase[],
    haltReasons: () => log.mock.calls.flatMap(([m]) => /halted in \w+ \(([\w-]+)\)/.exec(m as string)?.[1] ?? []),
    warned: (text: string) => logWarn.mock.calls.some(([m]) => String(m).includes(text)),
  };

  const curves = new Map<string, number[]>();
  /** What the channel's own EQ does to the room, from the text the desk holds now. */
  const heardEqDb = (channel: number): number[] => {
    const at = `/ch/${String(channel).padStart(2, '0')}`;
    const text = ['preamp', 'eq', 'eq/1', 'eq/2', 'eq/3', 'eq/4'].map((node) => desk.lines.get(`${at}/${node}`)).join('\n');
    const known = curves.get(text);
    if (known) return known;
    const eq = currentEqOf(parseChannelStrips(text)[0]);
    const curve = eq ? engines.vocal.eqCurveDb(eq, FREQS) : FREQS.map(() => 0);
    curves.set(text, curve);
    return curve;
  };

  function emit(): void {
    const track = playing?.opts.solo?.[0];
    const channel = track === undefined ? undefined : world.wiring[track];
    if (world.mic) {
      const heard = channel === undefined ? null : world.room(heardEqDb(channel));
      const curve = FREQS.map((_, i) => (heard ? Math.max(world.ambientDb, VOICE[i] + heard[i] + world.levelDb) : world.ambientDb));
      const rms = heard ? -30 + world.levelDb : -80;
      const line = { type: 'meter', ts: now / 1000, channels: [{ rms, peak: rms + 12, clipping: world.micClips, curve }] };
      for (const listener of [...mics]) listener(line);
    }
    if (world.meters) {
      const inputs = Array.from({ length: 32 }, (_, i) => (i + 1 === channel ? 0.1 : 0.0005));
      const meters = { inputs, gateGainReduction: inputs, dynamicsGainReduction: inputs };
      for (const listener of [...taps]) listener({ type: 'meters', ip: IP, meters });
    }
    if (!playing) return;
    if (world.playbackError) {
      playing = null;
      return world.line({ error: world.playbackError });
    }
    const loop = playing.opts.loop!;
    const tick = Math.round((now - playing.startedAt) / STEP_MS);
    if (world.loops && (tick * STEP_MS) % ((loop.endSecs - loop.startSecs) * 1000) === 0) {
      playing.pass += 1;
      world.line({ type: 'loop-pass', pass: playing.pass, ts: now / 1000, ...loop });
    }
    if (!playing) return;
    const rms = world.trackRms(tick);
    world.line({
      type: 'level',
      tracks: TRACKS.map((_, i) =>
        i === track
          ? { label: '', rms, peak: Math.min(0, rms + 14), clipping: world.trackClips, ...(world.trackCurve && { curve: VOICE }) }
          : { label: '', rms: -Infinity, peak: -Infinity, clipping: false }
      ),
    });
    world.line({ type: 'progress', elapsed: 0, duration: 60 });
  }

  // A silent desk is waited out in real time, so the virtual clock holds still for it.
  let stallMs = 0;
  desk.onSilence = () => void (stallMs = 12);
  let running = true;
  async function pump(): Promise<void> {
    while (running) {
      await new Promise((resolve) => (stallMs > 0 ? setTimeout(resolve, stallMs) : setImmediate(resolve)));
      stallMs = 0;
      now += STEP_MS;
      world.onStep();
      for (const timer of [...timers].filter((t) => t.at <= now).sort((a, b) => a.at - b.at)) {
        if (timers.delete(timer)) timer.callback();
      }
      emit();
    }
  }
  worlds.push({ stop: () => void (running = false) });

  const deps: SoundcheckOrchestratorDeps = {
    engines,
    getPolicy: () => ({ ...policy }),
    openSocket: (ip) => createSharedConsoleSocket({ log: vi.fn(), createSocket: createRaw }, ip),
    onLiveTap: (listener) => (taps.add(listener), () => void taps.delete(listener)),
    latestLink: () => link,
    onMeasurementLine: (listener) => (mics.add(listener), () => void mics.delete(listener)),
    onPowerEvent: (listener) => (powers.add(listener), () => void powers.delete(listener)),
    capturesDir: '/captures',
    writeFile: async (file) => void world.files.push(file),
    now: () => now,
    sleep: (ms) => new Promise((resolve) => void startTimer(ms, resolve)),
    startTimer,
    log,
    logWarn,
    queryOptions: { timeoutMs: 5, maxRetries: 0 },
    playback: {
      start: vi.fn((opts: PlaybackOptions): SoundcheckResult => {
        world.starts.push(opts);
        playing = { opts, startedAt: now, pass: 0 };
        return { success: true };
      }),
      stop: vi.fn(async () => {
        world.stops += 1;
        playing = null;
      }),
      onLine: (listener) => (players.add(listener), () => void players.delete(listener)),
      outputDevice: () => undefined,
    },
    readRecording: () => (options.tracks === undefined ? TRACKS : options.tracks),
    readPeaks: vi.fn(async () => (options.peaks === undefined ? peaksOf(60, 20) : options.peaks)),
    onState: (state) => void states.push(state),
  };
  const machine = createSoundcheckOrchestrator(deps);
  void pump();

  const channel = (n = CH) => machine.getState().channels.find((c) => c.channel === n)!;
  const until = async (when: () => boolean): Promise<void> => {
    while (!when()) await new Promise((resolve) => setImmediate(resolve));
  };
  return Object.assign(world, { machine, deps, channel, until });
}
type World = ReturnType<typeof createWorld>;

async function opened(options?: WorldOptions, request: Partial<StartSoundcheckSessionRequest> = {}): Promise<World> {
  const world = createWorld(options);
  expect(await world.machine.startSession({ ...REQUEST, ...request })).toEqual({ success: true });
  return world;
}

/** Measures channel 5 to the end. */
async function measured(options?: WorldOptions, request?: Partial<StartSoundcheckSessionRequest>): Promise<World> {
  const world = await opened(options, request);
  expect(await world.machine.startChannel(CH)).toEqual({ success: true });
  await world.machine.settled();
  return world;
}

async function armed(options?: WorldOptions, request?: Partial<StartSoundcheckSessionRequest>): Promise<World> {
  const world = await opened(options, request);
  expect(await world.machine.arm()).toEqual({ success: true });
  world.desk.sent.length = 0;
  return world;
}

const failure = (error: string) => ({ success: false, error });
const open = (w: World) => w.channel().recommendations.filter((r) => r.status === 'suggested');

describe('suggest mode', () => {
  it('measures a channel, works out suggestions, and emits no write datagram end to end', async () => {
    const w = await measured({}, { mode: 'suggest' });
    const state = w.channel();
    expect(state).toMatchObject({ name: 'Lead Vox', role: 'lead-vocal', trackIndex: 0, activity: 'idle', error: null });
    expect(state.recommendations.map((r) => r.stage)).toContain('eq');
    expect(state.recommendations.some((r) => r.changes.some((c) => c.parameter === 'eq-gain'))).toBe(true);

    // Every request that could lead to a write, against a desk that would take it.
    const stepId = open(w).find((r) => r.canApply)!.stepId;
    expect(await w.machine.arm()).toEqual(failure(COPY.suggestMode));
    expect(await w.machine.applyStep(stepId)).toEqual(failure(COPY.suggestMode));
    expect(await w.machine.runAutoMix()).toEqual(failure(COPY.suggestMode));
    await w.machine.revertChannel({ channel: CH });
    await w.machine.revertSession();
    await w.machine.stopSession();

    expect(w.desk.sent.length).toBeGreaterThan(0);
    expect(w.desk.writes()).toEqual([]);
    expect(w.desk.sockets).toBe(1);
  });

  it('goes through the phases in order and stops at recommend', async () => {
    const w = await measured({}, { mode: 'suggest' });
    const phases = w.phases();
    expect(phases.filter((p, i) => p !== phases[i - 1])).toEqual(['preflight', 'ambient', 'baseline', 'identify', 'recommend', 'done']);
  });

  it('plays the track alone, in a loop over its loudest part, back out on the channels it came from', async () => {
    const w = await measured({}, { mode: 'suggest' });
    expect(w.starts).toEqual([
      {
        sessionDir: REQUEST.sessionDir,
        device: undefined,
        route: '0:4,1:5,2:6',
        loop: { startSecs: 20, endSecs: 20 + LOOP_SECS },
        solo: [0],
        analyze: true,
      },
    ]);
    expect(w.isPlaying()).toBe(false);
  });

  it('gives the same suggestions for the same room', async () => {
    const [a, b] = [await measured(), await measured()];
    const values = (w: World) => w.channel().recommendations.map((r) => [r.kind, r.changes]);
    expect(values(a)).toEqual(values(b));
  });

  it('replaces the suggestions of an earlier measurement and refuses their ids', async () => {
    const w = await armed();
    await w.machine.startChannel(CH);
    await w.machine.settled();
    const first = open(w).find((r) => r.canApply)!.stepId;
    expect(await w.machine.startChannel(CH)).toEqual({ success: true });
    expect(w.channel().recommendations.find((r) => r.stepId === first)?.status).toBe('stale');
    await w.machine.settled();
    expect(w.channel().recommendations.map((r) => r.stepId)).not.toContain(first);
    expect(await w.machine.applyStep(first)).toEqual(failure(WRITER.staleStep));
    expect(w.desk.writes()).toEqual([]);
  });
});

describe('auto mix', () => {
  it('applies one step at a time while each one helps, at most three per stage', async () => {
    const w = await armed();
    const before = w.desk.text(`/ch/05/eq/2`);
    expect(await w.machine.runAutoMix()).toEqual({ success: true });
    expect(w.machine.getState().autoMixRunning).toBe(true);
    await w.machine.settled();

    const applied = w.channel().recommendations.filter((r) => r.status === 'applied');
    const eqSteps = applied.filter((r) => r.changes.some((c) => c.parameter === 'eq-gain'));
    expect(eqSteps.length).toBeGreaterThan(0);
    expect(eqSteps.length).toBeLessThanOrEqual(MAX_STAGE_ITERATIONS);
    expect(eqSteps[0].verdict).toBe('improved');
    expect(applied.length).toBeLessThanOrEqual(2 * MAX_STAGE_ITERATIONS);
    expect(w.desk.writes().every((a) => /^\/ch\/05\/(eq\/([1-4]\/(type|f|g|q)|on)|preamp\/(hpon|hpf|hpslope))$/.test(a))).toBe(true);
    expect([1, 2, 3, 4].map((b) => w.desk.text(`/ch/05/eq/${b}`))).not.toEqual([before]);
    expect(w.channel()).toMatchObject({ revertAvailable: true, activity: 'idle', error: null });
    expect(w.machine.getState().autoMixRunning).toBe(false);
  });

  it('only ever makes moves the transition table allows', async () => {
    const w = await armed();
    await w.machine.runAutoMix();
    await w.machine.settled();
    const phases = w.phases();
    expect(phases).toEqual(expect.arrayContaining(['apply', 'measure', 'compare']));
    phases.reduce((from, to) => {
      expect(PHASE_TRANSITIONS[from], `${from} to ${to}`).toContain(to);
      return to;
    }, 'idle' as SoundcheckPhase);
  });

  it('never measures the pass a write landed in', async () => {
    const w = await armed();
    let landedIn = 0;
    const judgedAt: number[] = [];
    w.desk.onWrite = () => {
      landedIn = w.passNumber();
      return true;
    };
    w.log.mockImplementation((m: string) => {
      if (m.endsWith(' compare')) judgedAt.push(w.passNumber() - landedIn);
    });
    await w.machine.runAutoMix();
    await w.machine.settled();
    expect(judgedAt.length).toBeGreaterThan(0);
    // One wrap ends the pass with the write, the next ends the full pass after it.
    for (const passes of judgedAt) expect(passes).toBe(2);
  });

  it('takes a worse step back and moves on to the next stage', async () => {
    const w = await armed();
    // A room that answers an EQ change with the opposite.
    w.room = (eqDb) => eqDb.map((db) => -db);
    const before = [...w.desk.lines].filter(([p]) => p.startsWith('/ch/05/'));
    await w.machine.runAutoMix();
    await w.machine.settled();
    const eq = w.channel().recommendations.filter((r) => r.verdict === 'worse');
    expect(eq.length).toBeGreaterThan(0);
    for (const step of eq) expect(step.status).toBe('reverted');
    expect(w.phases()).toContain('revert');
    for (const [path] of before.filter(([p]) => p.includes('/eq'))) {
      expect(w.desk.text(path)).toBe(DESK[path]?.replace(/\s+/g, ' ') ?? w.desk.text(path));
    }
    expect(w.channel().error).toBeNull();
  });

  /** The high-pass helps and stays. Every band change makes the room worse. */
  const bandsBackfire = (eqDb: number[]): number[] => eqDb.map((db, i) => (FREQS[i] < 200 ? db : -db));

  it('takes back only the worse step when an earlier one on the channel stays', async () => {
    const w = await armed();
    w.room = bandsBackfire;
    await w.machine.runAutoMix();
    await w.machine.settled();
    const steps = w.channel().recommendations;
    expect(steps.find((r) => r.changes.some((c) => c.parameter === 'hpf-on'))).toMatchObject({ status: 'applied' });
    expect(steps.find((r) => r.verdict === 'worse')).toMatchObject({ status: 'reverted' });
    expect(w.desk.text('/ch/05/preamp')).toMatch(/^\+0\.0 OFF ON /);
    for (const band of [1, 2, 3, 4]) expect(w.desk.text(`/ch/05/eq/${band}`)).toBe(DESK[`/ch/05/eq/${band}`]);
  });

  it('reverts the whole channel when the single step does not go back', async () => {
    const w = await armed();
    w.room = bandsBackfire;
    w.log.mockImplementation((m: string) => {
      // Disarmed between the verdict and the way back: only a revert is still allowed.
      if (m.endsWith(' revert')) w.machine.disarm();
    });
    await w.machine.runAutoMix();
    await w.machine.settled();
    expect(w.warned('reverting the whole channel')).toBe(true);
    // The earlier step went back too, so nothing may still read as applied.
    expect(w.channel().revertAvailable).toBe(false);
    expect(w.channel().recommendations.map((r) => r.status)).not.toContain('applied');
    expect(w.desk.text('/ch/05/preamp')).toBe(DESK['/ch/05/preamp']);
    for (const band of [1, 2, 3, 4]) expect(w.desk.text(`/ch/05/eq/${band}`)).toBe(DESK[`/ch/05/eq/${band}`]);
  });

  it('halts and sends nothing more when the way back is not confirmed', async () => {
    const w = await armed();
    w.room = bandsBackfire;
    w.log.mockImplementation((m: string) => {
      // The bands do not move back. A revert of the whole channel would still land.
      if (m.endsWith(' revert')) w.desk.onWrite = (address) => !address.includes('/eq/');
    });
    await w.machine.runAutoMix();
    await w.machine.settled();
    expect(w.haltReasons()).toEqual(['read-back']);
    expect(w.warned('reverting the whole channel')).toBe(false);
    expect(w.channel()).toMatchObject({ error: WRITER.mismatch, revertAvailable: true });
    expect(w.channel().recommendations.find((r) => r.verdict === 'worse')).toMatchObject({ status: 'unconfirmed' });
    // The high-pass from before stays where it was.
    expect(w.desk.text('/ch/05/preamp')).toMatch(/^\+0\.0 OFF ON /);
    expect(w.machine.getState().arm).toBe('disarmed');
  });

  it('leaves earlier steps alone when the session stops during the way back', async () => {
    const w = await armed();
    w.room = bandsBackfire;
    let stopped: Promise<SoundcheckResult> | null = null;
    let writes = 0;
    w.log.mockImplementation((m: string) => {
      if (!m.endsWith(' revert')) return;
      writes = w.desk.writes().length;
      stopped = w.machine.stopSession();
    });
    await w.machine.runAutoMix();
    await w.machine.settled();
    expect(await stopped).toEqual({ success: true });
    expect(w.desk.writes()).toHaveLength(writes);
    expect(w.desk.text('/ch/05/preamp')).toMatch(/^\+0\.0 OFF ON /);
  });

  it('switches an EQ that was off back off before its bands move back', async () => {
    const w = await armed({ desk: { '/ch/05/eq': 'OFF' } });
    w.room = bandsBackfire;
    let sentBefore = 0;
    w.log.mockImplementation((m: string) => void (m.endsWith(' revert') && (sentBefore = w.desk.writes().length)));
    await w.machine.runAutoMix();
    await w.machine.settled();
    const back = w.desk.writes().slice(sentBefore);
    expect(back[0]).toBe('/ch/05/eq/on');
    expect(back.length).toBeGreaterThan(1);
    expect(w.desk.text('/ch/05/eq')).toBe('OFF');
    for (const band of [1, 2, 3, 4]) expect(w.desk.text(`/ch/05/eq/${band}`)).toBe(DESK[`/ch/05/eq/${band}`]);
    expect(w.desk.text('/ch/05/preamp')).toMatch(/^\+0\.0 OFF ON /);
  });

  it('halts when a worse step cannot be taken back', async () => {
    const w = await armed();
    w.room = (eqDb) => eqDb.map((db) => -db);
    w.log.mockImplementation((m: string) => {
      if (m.endsWith(' revert')) w.desk.onWrite = () => false;
    });
    await w.machine.runAutoMix();
    await w.machine.settled();
    expect(w.haltReasons()).toEqual(['read-back']);
    expect(w.channel()).toMatchObject({ error: WRITER.mismatch, revertAvailable: true });
    expect(w.machine.getState().arm).toBe('disarmed');
  });

  it('handles one channel per request and works through the confirmed ones', async () => {
    const tracks = [
      { trackIndex: 1, channel: 6, confirmed: true },
      { trackIndex: 0, channel: CH, confirmed: true },
      { trackIndex: 2, channel: 7, confirmed: false },
    ];
    const w = await armed({}, { tracks });
    const ran = () => [...new Set(w.log.mock.calls.flatMap(([m]) => /channel (\d+) preflight/.exec(m as string)?.[1] ?? []))];
    await w.machine.runAutoMix();
    await w.machine.settled();
    expect(ran()).toEqual(['5']);
    await w.machine.runAutoMix();
    await w.machine.settled();
    expect(ran()).toEqual(['5', '6']);
    // Everything had its turn, so it starts over.
    await w.machine.runAutoMix();
    expect(w.channel(5).activity).not.toBe('idle');
  });

  it('needs an arm and a confirmed channel', async () => {
    const w = await opened();
    expect(await w.machine.runAutoMix()).toEqual(failure(WRITER.needsArm));
    const none = await armed({}, { tracks: [{ trackIndex: 0, channel: CH, confirmed: false }] });
    expect(await none.machine.runAutoMix()).toEqual(failure(COPY.needsConfirmedChannel));
  });

  it('applies nothing when the two baseline passes disagree', async () => {
    const w = await armed();
    w.onStep = () => void (w.levelDb = w.passNumber() >= 2 ? 4 : 0);
    await w.machine.runAutoMix();
    await w.machine.settled();
    expect(w.channel()).toMatchObject({ verdict: 'inconclusive', error: COPY.passesDiffer, recommendations: [] });
    expect(w.desk.writes()).toEqual([]);
  });

  it('halts when apply is disarmed on the way', async () => {
    const w = await armed();
    w.log.mockImplementation((m: string) => void (m.endsWith(' identify') && w.machine.disarm()));
    await w.machine.runAutoMix();
    await w.machine.settled();
    expect(w.channel().error).toBe(WRITER.needsArm);
    expect(w.desk.writes()).toEqual([]);
  });
});

describe('one step the engineer applies', () => {
  const ready = async (): Promise<World> => {
    const w = await armed();
    await w.machine.startChannel(CH);
    await w.machine.settled();
    return w;
  };

  it('answers once the console confirmed it, then judges it with the next full pass', async () => {
    const w = await ready();
    const step = open(w).find((r) => r.changes.some((c) => c.parameter === 'eq-gain'))!;
    expect(step.canApply).toBe(true);
    expect(await w.machine.applyStep(step.stepId)).toEqual({ success: true });
    const sent = () => w.channel().recommendations.find((r) => r.stepId === step.stepId)!;
    expect(sent()).toMatchObject({ status: 'applied', verdict: null });
    await w.machine.settled();
    expect(sent()).toMatchObject({ status: 'applied', verdict: 'improved' });
    expect(w.channel().verdict).toBe('improved');
    // It shows what the desk held and what it holds now.
    const gain = step.changes.find((c) => c.parameter === 'eq-gain')!;
    expect(gain).toMatchObject({ unit: 'dB', before: 0 });
    expect(w.desk.text(`/ch/05/eq/${gain.band}`)).toContain((gain.after as number).toFixed(2));
    // An applied id is spent.
    expect(await w.machine.applyStep(step.stepId)).toEqual(failure(WRITER.staleStep));
  });

  it('stops offering a stage after three steps', async () => {
    const w = await ready();
    const isBand = (r: { changes: Array<{ parameter: string }> }) => r.changes.some((c) => c.parameter === 'eq-gain');
    w.room = (eqDb) => eqDb.map((db) => db / 4);
    let count = 0;
    for (let next = open(w).find(isBand); next; next = open(w).find(isBand)) {
      await w.machine.applyStep(next.stepId);
      await w.machine.settled();
      count += 1;
      if (count > MAX_STAGE_ITERATIONS) break;
    }
    expect(count).toBeGreaterThan(0);
    expect(count).toBeLessThanOrEqual(MAX_STAGE_ITERATIONS);
  });

  it.each([
    ['an unknown id', async (_w: World) => 'nope', WRITER.staleStep],
    ['a kind the desk run has not proven', async (w: World) => w.channel().recommendations.find((r) => !r.canApply)!.stepId, WRITER.suggestOnly],
  ])('refuses %s', async (_name, id, error) => {
    const w = await ready();
    expect(await w.machine.applyStep(await id(w))).toEqual(failure(error));
    expect(w.desk.writes()).toEqual([]);
  });

  it('refuses a step when the desk changed the channel since it was measured', async () => {
    const w = await ready();
    const { stepId } = open(w).find((r) => r.canApply)!;
    w.desk.set('/ch/05/mix', 'ON -4.0 ON +0 OFF   -oo');
    expect(await w.machine.applyStep(stepId)).toEqual(failure(COPY.deskChanged));
    await w.machine.settled();
    expect(w.desk.writes()).toEqual([]);
    expect(await w.machine.applyStep(stepId)).toEqual(failure(WRITER.staleStep));
  });

  it('passes a refusal of the writer on, with nothing sent', async () => {
    const w = await ready();
    const { stepId } = open(w).find((r) => r.canApply)!;
    // The desk goes quiet only for the writer's own identity check.
    w.log.mockImplementation((m: string) => void (m.endsWith(' apply') && w.desk.silent.add('/ch/05/config')));
    expect(await w.machine.applyStep(stepId)).toEqual(failure(WRITER.unreadable));
    await w.machine.settled();
    expect(w.desk.writes()).toEqual([]);
  });
});

describe('halt conditions', () => {
  /** Runs auto mix and breaks something the moment a phase starts. */
  async function broken(phase: SoundcheckPhase, breakIt: (w: World) => void, options?: WorldOptions): Promise<World> {
    const w = await armed(options);
    let done = false;
    w.log.mockImplementation((m: string) => {
      if (done || !m.endsWith(` ${phase}`)) return;
      done = true;
      breakIt(w);
    });
    await w.machine.runAutoMix();
    await w.machine.settled();
    expect(w.channel().activity).toBe('idle');
    return w;
  }

  it.each<[string, (w: World) => void, string, string | null]>([
    ['the link goes offline', (w) => w.setLink(IP, 'offline'), 'link-lost', COPY.linkLost],
    ['the console watch stops', (w) => w.setLink(null, 'unknown'), 'link-lost', COPY.linkLost],
    ['the watch moves to another console', (w) => w.setLink('192.168.1.99', 'online'), 'link-lost', COPY.linkLost],
    ['the mic goes quiet for over a second', (w) => void (w.mic = false), 'measurement-gap', COPY.measurementGap],
    ['the mic clips', (w) => void (w.micClips = true), 'mic-clipping', COPY.micClipping],
    ['the track clips', (w) => void (w.trackClips = true), 'track-clipping', COPY.trackClipping],
    ['the desk changes the channel', (w) => w.desk.set('/ch/05/mix', 'ON -4.0 ON +0 OFF   -oo'), 'desk-changed', COPY.deskChanged],
    ['the desk stops answering', (w) => void w.desk.silent.add('/ch/05/eq/2'), 'unreadable', WRITER.unreadable],
    ['playback reports an error', (w) => void (w.playbackError = 'device gone'), 'playback', COPY.playbackStopped],
    ['the engineer stops the channel', (w) => void w.machine.stopChannel(CH), 'stopped', null],
    ['playback stops reporting loops', (w) => void (w.loops = false), 'playback', COPY.playbackStopped],
    ['the console meters stop', (w) => void (w.meters = false), 'link-lost', COPY.needsMeters],
  ])('halts the baseline when %s', async (_name, breakIt, reason, error) => {
    const w = await broken('baseline', breakIt);
    expect(w.haltReasons()).toEqual([reason]);
    expect(w.channel().error).toBe(error);
    expect(w.desk.writes()).toEqual([]);
    expect(w.isPlaying()).toBe(false);
  });

  it.each<[string, (w: World) => void, string]>([
    ['the link goes offline', (w) => w.setLink(IP, 'offline'), 'link-lost'],
    ['the mic goes quiet', (w) => void (w.mic = false), 'measurement-gap'],
    ['the mic clips', (w) => void (w.micClips = true), 'mic-clipping'],
    ['the track clips', (w) => void (w.trackClips = true), 'track-clipping'],
    ['the desk changes the channel', (w) => w.desk.set('/ch/05/mix', 'ON -4.0 ON +0 OFF   -oo'), 'desk-changed'],
    ['playback ends', (w) => void (w.onStep = () => w.isPlaying() && w.line({ type: 'ended' })), 'playback'],
    ['the engineer stops the channel', (w) => void w.machine.stopChannel(CH), 'stopped'],
  ])('halts after a write when %s, sends nothing more, and keeps revert', async (_name, breakIt, reason) => {
    let writes = 0;
    const w = await broken('measure', (world) => {
      writes = world.desk.writes().length;
      breakIt(world);
    });
    expect(w.haltReasons()).toEqual([reason]);
    expect(writes).toBeGreaterThan(0);
    expect(w.desk.writes()).toHaveLength(writes);
    expect(w.channel().revertAvailable).toBe(true);
  });

  it.each<[string, (w: World) => void, string]>([
    ['reads back a different value', (w) => void (w.desk.onWrite = () => false), WRITER.mismatch],
    ['does not answer the read-back', (w) => void (w.desk.onWrite = (address) => (w.desk.silent.add(`/ch/05/${address.split('/')[3]}`), w.desk.silent.add('/ch/05/eq/1'), w.desk.silent.add('/ch/05/eq/2'), w.desk.silent.add('/ch/05/eq/3'), w.desk.silent.add('/ch/05/eq/4'), true)), WRITER.unanswered],
  ])('halts and disarms when the desk %s', async (_name, breakIt, error) => {
    const w = await broken('apply', breakIt);
    expect(w.haltReasons()).toEqual(['read-back']);
    expect(w.channel()).toMatchObject({ error, revertAvailable: true });
    expect(w.channel().recommendations.some((r) => r.status === 'unconfirmed')).toBe(true);
    expect(w.machine.getState().arm).toBe('disarmed');
  });

  it.each<[string, (w: World) => void, string]>([
    ['the engineer stops the channel', (w) => void w.machine.stopChannel(CH), 'stopped'],
    ['the engineer reverts', (w) => void w.machine.revertChannel({ channel: CH }), 'stopped'],
    ['the link goes offline', (w) => w.setLink(IP, 'offline'), 'link-lost'],
    ['the mic goes quiet', (w) => void (w.mic = false), 'measurement-gap'],
    ['the mic clips', (w) => void (w.micClips = true), 'mic-clipping'],
    ['the track clips', (w) => void (w.trackClips = true), 'track-clipping'],
    ['playback ends', (w) => w.line({ type: 'ended' }), 'playback'],
    ['playback reports an error', (w) => void (w.playbackError = 'device gone'), 'playback'],
  ])('sends nothing when %s while the console is still being read for a step', async (_name, breakIt, reason) => {
    const w = await broken('apply', (world) => {
      // Slow enough that the halt lands well before the first console change.
      let replies = 0;
      world.desk.deliver = (reply) => void (++replies % 2 === 0 ? setImmediate(reply) : queueMicrotask(reply));
      breakIt(world);
    });
    expect(w.haltReasons()).toEqual([reason]);
    expect(w.desk.writes()).toEqual([]);
    expect(w.channel().revertAvailable).toBe(false);
    expect(w.channel().recommendations.map((r) => r.status)).not.toContain('applying');
  });

  it('finishes the read-back of a step that is being sent when the engineer stops', async () => {
    const w = await armed();
    let stopped: Promise<SoundcheckResult> | null = null;
    w.desk.onWrite = () => {
      stopped ??= w.machine.stopChannel(CH);
      return true;
    };
    await w.machine.runAutoMix();
    await w.machine.settled();
    expect(await stopped).toEqual({ success: true });
    expect(w.channel().recommendations.map((r) => r.status)).toContain('applied');
    expect(w.phases().at(-1)).toBe('apply');
  });

  it.each<[string, (w: World) => void, string]>([
    ['folds to stereo', (w) => w.line({ type: 'mixdown', active: true }), COPY.foldedOutput],
    ['plays the session mix', (w) => w.line({ type: 'level', tracks: [], buses: [] }), COPY.mixerOn],
  ])('halts when playback %s', async (_name, say, error) => {
    const w = await opened();
    w.onStep = () => w.isPlaying() && say(w);
    await w.machine.startChannel(CH);
    await w.machine.settled();
    expect(w.channel().error).toBe(error);
    expect(w.isPlaying()).toBe(false);
  });

  it.each([1, 6])('stops while suggestion stage %i is worked out', async (stage) => {
    const w = await opened();
    let seen = 0;
    w.log.mockImplementation((m: string) => void (m.endsWith(' recommend') && ++seen === stage && void w.machine.stopChannel(CH)));
    await w.machine.startChannel(CH);
    await w.machine.settled();
    expect(seen).toBe(stage);
    expect(w.haltReasons()).toEqual(['stopped']);
    expect(w.channel()).toMatchObject({ activity: 'idle', error: null });
  });

  it('does not finish a run that was stopped after its last suggestion', async () => {
    const w = await opened();
    w.deps.onState = (state) => {
      if (state.channels[0].recommendations.some((r) => r.kind === 'fx-send')) void w.machine.stopChannel(CH);
    };
    await w.machine.startChannel(CH);
    await w.machine.settled();
    expect(w.haltReasons()).toEqual(['stopped']);
    expect(w.phases()).not.toContain('done');
  });

  it('stops when the engineer stops a step the writer then refuses', async () => {
    const w = await armed();
    await w.machine.startChannel(CH);
    await w.machine.settled();
    const { stepId } = open(w).find((r) => r.canApply)!;
    w.log.mockImplementation((m: string) => {
      if (!m.endsWith(' apply')) return;
      w.desk.silent.add('/ch/05/config');
      void w.machine.stopChannel(CH);
    });
    expect(await w.machine.applyStep(stepId)).toEqual({ success: true });
    expect(w.haltReasons()).toEqual(['stopped']);
    expect(w.desk.writes()).toEqual([]);
    expect(open(w).map((r) => r.stepId)).toContain(stepId);
  });

  it('leaves the player alone when the Session tab took it', async () => {
    const w = await opened();
    await w.machine.startChannel(CH);
    await w.until(() => w.isPlaying());
    const stops = w.stops;
    w.line({ type: 'progress' }, 'session');
    await w.machine.settled();
    expect(w.channel().error).toBe(COPY.playbackStopped);
    expect(w.stops).toBe(stops);
  });

  it('halts when playback does not start, and logs one that does not stop', async () => {
    const w = await opened();
    vi.mocked(w.deps.playback.start).mockReturnValueOnce({ success: false, error: 'pro only' });
    await w.machine.startChannel(CH);
    await w.machine.settled();
    expect(w.channel().error).toBe('pro only');

    await w.machine.startChannel(CH);
    await w.until(() => w.isPlaying());
    vi.mocked(w.deps.playback.stop).mockRejectedValueOnce(Object.assign(new Error('gone'), { code: 'ESRCH' }));
    await w.machine.stopChannel(CH);
    expect(w.warned('ESRCH')).toBe(true);
  });

  it.each([
    ['another channel carries the signal', (w: World) => void (w.wiring = [6, 5, 7])],
    ['the channel does not rise', (w: World) => void (w.wiring = [0, 5, 7])],
  ])('refuses the step when %s', async (_name, breakIt) => {
    const w = await armed();
    breakIt(w);
    w.room = (eqDb) => eqDb;
    if (w.wiring[0] === 0) w.wiring = [31, 5, 7];
    await w.machine.runAutoMix();
    await w.machine.settled();
    expect(w.haltReasons()).toEqual(['wrong-channel']);
    expect(w.channel()).toMatchObject({ error: COPY.wrongChannel(CH), recommendations: [] });
    expect(w.desk.writes()).toEqual([]);
  });

  it('halts with a plain message and logs the cause when something unexpected throws', async () => {
    const w = await opened();
    vi.mocked(w.deps.readPeaks).mockRejectedValueOnce(new Error('boom'));
    expect(await w.machine.startChannel(CH)).toEqual(failure(COPY.stoppedEarly));
    expect(w.warned('boom')).toBe(true);
  });

  it('halts when the ambient recording has a hole or no meters', async () => {
    const quiet = await opened();
    quiet.log.mockImplementation((m: string) => void (m.endsWith(' ambient') && (quiet.mic = false)));
    await quiet.machine.startChannel(CH);
    await quiet.machine.settled();
    expect(quiet.channel().error).toBe(COPY.measurementGap);

    const blind = await opened();
    blind.log.mockImplementation((m: string) => void (m.endsWith(' ambient') && (blind.meters = false)));
    await blind.machine.startChannel(CH);
    await blind.machine.settled();
    expect(blind.channel().error).toBe(COPY.needsMeters);
  });
});

describe('preflight', () => {
  it.each<[string, (w: World) => void, string, WorldOptions?]>([
    ['the mic is not running', (w) => void (w.mic = false), COPY.needsTicks],
    ['the console sends no meters', (w) => void (w.meters = false), COPY.needsMeters],
    ['the channel is muted', (w) => w.desk.set('/ch/05/mix', 'OFF -10.0 ON +0 OFF   -oo'), COPY.muted(CH)],
    ['a DCA mutes the channel', (w) => w.desk.set('/dca/1', 'OFF   0.0'), COPY.muted(CH)],
    ['the desk does not answer', (w) => void w.desk.silent.add('/ch/05/mix'), WRITER.unreadable],
    ['the link is down', (w) => w.setLink(IP, 'offline'), COPY.linkLost],
    ['the feature is off', (w) => void (w.policy.featureEnabled = false), COPY.featureOff],
    ['the license lapsed', (w) => void (w.policy.entitled = false), COPY.needsLicense],
    ['the recording has no waveform', () => undefined, COPY.badRecording, { peaks: null }],
    ['the recording is too short', () => undefined, COPY.shortTrack, { peaks: peaksOf(4) }],
  ])('refuses when %s', async (_name, close, error, options) => {
    const w = await opened(options);
    close(w);
    expect(await w.machine.startChannel(CH)).toEqual(failure(error));
    await w.machine.settled();
    expect(w.starts).toEqual([]);
    expect(w.channel().activity).toBe('idle');
  });

  it('refuses an unconfirmed mapping, a channel without a track, and a second run', async () => {
    const w = await opened({}, { tracks: [{ trackIndex: 0, channel: CH, confirmed: true }, { trackIndex: 1, channel: 6, confirmed: false }] });
    expect(await w.machine.startChannel(6)).toEqual(failure(COPY.needsMapping(6)));
    expect(await w.machine.startChannel(9)).toEqual(failure(COPY.needsTrack(9)));
    expect(await w.machine.startChannel(CH)).toEqual({ success: true });
    expect(await w.machine.startChannel(CH)).toEqual(failure(COPY.busy));
    expect(await w.machine.arm()).toEqual(failure(COPY.busy));
    // Stopping another channel does not touch this one.
    await w.machine.stopChannel(6);
    expect(w.channel().activity).not.toBe('idle');
  });

  it('treats a stop during preflight as done, not as an error', async () => {
    const w = await opened();
    const started = w.machine.startChannel(CH);
    await w.machine.stopChannel(CH);
    expect(await started).toEqual({ success: true });
    expect(w.channel().error).toBeNull();
  });
});

describe('the session', () => {
  it.each<[string, Partial<StartSoundcheckSessionRequest>, (w: World) => void, string, WorldOptions?]>([
    ['the feature is off', {}, (w) => void (w.policy.featureEnabled = false), COPY.featureOff],
    ['the license is missing', {}, (w) => void (w.policy.entitled = false), COPY.needsLicense],
    ['consent is missing', {}, (w) => void (w.policy.consentGranted = false), WRITER.needsConsent],
    ['no console is named', { ip: null }, () => undefined, COPY.needsConsole],
    ['no console watch runs', {}, (w) => w.setLink(null, 'unknown'), COPY.needsConsole],
    ['the watched console is offline', {}, (w) => w.setLink(IP, 'offline'), COPY.needsConsole],
    ['another console is watched', {}, (w) => w.setLink('192.168.1.99', 'online'), COPY.otherConsole],
    ['no track is mapped', { tracks: [] }, () => undefined, COPY.badMapping],
    ['two tracks share a channel', { tracks: [REQUEST.tracks[0], { trackIndex: 1, channel: CH, confirmed: true }] }, () => undefined, COPY.badMapping],
    ['one track feeds two channels', { tracks: [REQUEST.tracks[0], { trackIndex: 0, channel: 6, confirmed: true }] }, () => undefined, COPY.badMapping],
    ['the recording lacks a mapped track', { tracks: [{ trackIndex: 3, channel: CH, confirmed: true }] }, () => undefined, COPY.badRecording],
    ['the recording does not read', {}, () => undefined, COPY.badRecording, { tracks: null }],
  ])('does not start when %s, and opens no socket', async (_name, request, close, error, options) => {
    const w = createWorld(options);
    close(w);
    expect(await w.machine.startSession({ ...REQUEST, ...request })).toEqual(failure(error));
    expect(w.desk.sockets).toBe(0);
    expect(w.machine.getState()).toMatchObject({ sessionId: null, channels: [] });
  });

  it('names its channels, pushes whole snapshots, and allows one session at a time', async () => {
    const w = await opened({}, { tracks: [{ trackIndex: 2, channel: 7, confirmed: false }, REQUEST.tracks[0]] });
    expect(w.states.at(-1)).toEqual(w.machine.getState());
    expect(w.machine.getState()).toMatchObject({
      sessionDir: REQUEST.sessionDir,
      mode: 'apply',
      applyEnabled: true,
      arm: 'disarmed',
      channels: [
        { channel: 5, name: 'Lead Vox', role: 'lead-vocal', mappingConfirmed: true, revertAvailable: false },
        { channel: 7, name: 'Kick', role: 'kick', mappingConfirmed: false },
      ],
    });
    expect(await w.machine.startSession(REQUEST)).toEqual(failure(COPY.sessionActive));
    // A pushed state is a copy: changing it changes nothing here.
    w.states.at(-1)!.channels[0].name = 'changed';
    expect(w.channel().name).toBe('Lead Vox');
  });

  it('starts without names when the desk does not answer for one, and says so in the log', async () => {
    const w = createWorld();
    w.desk.silent.add('/ch/05/config');
    expect(await w.machine.startSession(REQUEST)).toEqual({ success: true });
    expect(w.channel()).toMatchObject({ name: '', role: 'other' });
    expect(w.warned('did not read')).toBe(true);
  });

  it('leaves no names behind when it is stopped while they are read', async () => {
    const w = createWorld();
    w.desk.deliver = (reply) => void setImmediate(reply);
    const starting = w.machine.startSession(REQUEST);
    await w.machine.stopSession();
    await starting;
    expect(w.machine.getState()).toMatchObject({ sessionId: null, channels: [] });
    expect(w.listeners()).toBe(0);
  });

  it('stops a run, disarms, drops every listener and can start again', async () => {
    const w = await armed();
    await w.machine.startChannel(CH);
    expect(await w.machine.stopSession()).toEqual({ success: true });
    expect(w.machine.getState()).toMatchObject({ sessionId: null, arm: 'disarmed', channels: [], relockAt: null });
    expect(w.isPlaying()).toBe(false);
    expect(w.listeners()).toBe(0);
    expect(await w.machine.startChannel(CH)).toEqual(failure(COPY.needsSession));
    expect(await w.machine.revertSession()).toEqual(failure(COPY.needsSession));
    expect(await w.machine.stopSession()).toEqual({ success: true });
    expect(await w.machine.startSession(REQUEST)).toEqual({ success: true });
  });
});

describe('arming and revert', () => {
  const apply = async (w: World): Promise<void> => {
    await w.machine.startChannel(CH);
    await w.machine.settled();
    await w.machine.applyStep(open(w).find((r) => r.canApply)!.stepId);
    await w.machine.settled();
    expect(w.channel().revertAvailable).toBe(true);
  };

  it('refuses while the Labs setting is off, and passes the reason of a walk that broke', async () => {
    const w = await opened();
    w.policy.applyEnabled = false;
    expect(await w.machine.arm()).toEqual(failure(WRITER.needsSetting));
    w.policy.applyEnabled = true;
    w.desk.silent.add('/ch/10/eq');
    expect(await w.machine.arm()).toEqual(failure(WRITER.armStopped));
    expect(w.desk.writes()).toEqual([]);
  });

  it.each<[string, (w: World) => void]>([
    ['the Mac sleeps', (w) => w.power('suspend')],
    ['the screen locks', (w) => w.power('lock-screen')],
    ['the link drops', (w) => w.setLink(IP, 'offline')],
    ['another console is watched', (w) => w.setLink('192.168.1.99', 'online')],
    ['consent is taken back', (w) => void (w.policy.consentGranted = false)],
    ['the Labs setting goes off', (w) => void (w.policy.applyEnabled = false)],
    ['the feature flag goes off', (w) => void (w.policy.featureEnabled = false)],
    ['the engineer locks it', (w) => void w.machine.disarm()],
  ])('relocks when %s, without waiting for a request', async (_name, event) => {
    const w = await armed();
    const since = w.now();
    event(w);
    await w.until(() => w.machine.getState().arm === 'disarmed');
    expect(w.now() - since).toBeLessThan(2000);
    expect(w.states.at(-1)!.arm).toBe('disarmed');
    // Coming back never arms again.
    w.setLink(IP, 'online');
    Object.assign(w.policy, { consentGranted: true, applyEnabled: true, featureEnabled: true });
    expect(await w.machine.runAutoMix()).toEqual(failure(WRITER.needsArm));
  });

  it('relocks after two quiet minutes, and a measurement holds that off', async () => {
    const w = await armed();
    const relockAt = w.machine.getState().relockAt!;
    await w.machine.startChannel(CH);
    await w.machine.settled();
    expect(w.machine.getState().relockAt!).toBeGreaterThan(relockAt);
    const measuredAt = w.now();
    await w.until(() => w.machine.getState().arm === 'disarmed');
    expect(w.now() - measuredAt).toBeGreaterThan(SOUNDCHECK_IDLE_RELOCK_MS - 15_000);
    expect(w.now() - measuredAt).toBeLessThanOrEqual(SOUNDCHECK_IDLE_RELOCK_MS + 2 * STEP_MS);
  });

  it('puts one channel back with the flag and the setting off', async () => {
    const w = await armed();
    await apply(w);
    Object.assign(w.policy, { featureEnabled: false, applyEnabled: false, entitled: false });
    expect(await w.machine.applyStep('any')).toEqual(failure(COPY.featureOff));
    expect(await w.machine.revertChannel({ channel: CH })).toEqual({ success: true });
    expect(w.desk.text('/ch/05/preamp')).toBe(DESK['/ch/05/preamp']);
    expect(w.channel()).toMatchObject({ revertAvailable: false, verdict: null, activity: 'idle' });
    expect(w.channel().recommendations.map((r) => r.status)).toContain('reverted');
    expect(w.channel().recommendations.map((r) => r.status)).not.toContain('suggested');
    expect(await w.machine.revertChannel({ channel: CH })).toEqual(failure(WRITER.nothingToRevert));
    expect(w.channel().error).toBe(WRITER.nothingToRevert);
  });

  it('puts the session back, stops the run first, and lists what the desk kept', async () => {
    const w = await armed();
    await apply(w);
    const written = w.desk.text('/ch/05/preamp').split(' ');
    w.desk.set('/ch/05/preamp', [...written.slice(0, 4), '250'].join(' '));
    await w.machine.startChannel(CH);
    const revert = w.machine.revertSession();
    expect(await w.machine.revertSession()).toEqual(failure(COPY.busy));
    expect(await w.machine.startChannel(CH)).toEqual(failure(COPY.busy));
    expect(await revert).toEqual({ success: true });
    expect(w.channel().keptDeskChanges).toEqual([{ parameter: 'hpf-freq', unit: 'Hz', deskValue: 250 }]);
    expect(w.desk.text('/ch/05/preamp')).toMatch(/ 250$/);
  });

  it('stops an arm walk to revert at once', async () => {
    const w = await armed();
    await apply(w);
    w.machine.disarm();
    w.desk.deliver = (reply) => void setImmediate(reply);
    const arming = w.machine.arm();
    await w.until(() => w.machine.getState().arm === 'arming');
    expect(await w.machine.startChannel(CH)).toEqual(failure(COPY.busy));
    expect(await w.machine.revertChannel({ channel: CH })).toEqual({ success: true });
    expect(await arming).toEqual(failure(WRITER.armStopped));
  });

  it.each<[string, (w: World) => unknown]>([
    ['the engineer locks it', (w) => w.machine.disarm()],
    ['the screen locks', (w) => w.power('lock-screen')],
    ['the engineer reverts', (w) => w.machine.revertChannel({ channel: CH })],
    ['the session stops', (w) => w.machine.stopSession()],
  ])('never arms when %s while the arm still waits for the console', async (_name, event) => {
    const w = createWorld();
    w.desk.deliver = (reply) => void setImmediate(reply);
    // The channel names hold the queue, so the arm has to wait behind them.
    const starting = w.machine.startSession(REQUEST);
    const arming = w.machine.arm();
    expect(await w.machine.startChannel(CH)).toEqual(failure(COPY.busy));
    expect(await w.machine.arm()).toEqual(failure(COPY.busy));
    await event(w);
    expect(await arming).toEqual(failure(WRITER.armStopped));
    await starting;
    expect(w.machine.getState().arm).toBe('disarmed');
    // No walk ran and no snapshot was saved.
    expect(w.files).toEqual([]);
    expect(w.desk.sent.length).toBeLessThan(5);
  });

  it('refuses a measurement once consent is taken back, and sends nothing', async () => {
    const w = await opened();
    w.policy.consentGranted = false;
    const sent = w.desk.sent.length;
    expect(await w.machine.startChannel(CH)).toEqual(failure(WRITER.needsConsent));
    expect(w.desk.sent).toHaveLength(sent);
  });

  it('still reverts in the next session on the same console', async () => {
    const w = await armed();
    await apply(w);
    await w.machine.stopSession();
    await w.machine.startSession(REQUEST);
    expect(w.channel().revertAvailable).toBe(true);
    expect(await w.machine.revertSession()).toEqual({ success: true });
    expect(w.desk.text('/ch/05/preamp')).toBe(DESK['/ch/05/preamp']);
  });
});

describe('what each stage works out', () => {
  const kinds = (w: World, channel = CH) => w.channel(channel).recommendations.map((r) => r.kind);
  const find = (w: World, kind: string, channel = CH) => w.channel(channel).recommendations.find((r) => r.kind === kind)!;

  it('asks for more playback level when the room noise covers the fit band, and makes no EQ step', async () => {
    const w = await opened();
    w.ambientDb = -50;
    await w.machine.startChannel(CH);
    await w.machine.settled();
    expect(kinds(w)).not.toContain('eq');
    expect(w.channel().error).toBe(COPY.raiseLevel);
  });

  it('switches the EQ on with every stored gain brought along', async () => {
    const w = await measured({ desk: { '/ch/05/eq': 'OFF', '/ch/05/eq/4': 'PEQ 5k04 -5.00 2.0' } });
    const eq = w.channel().recommendations.find((r) => r.changes.some((c) => c.parameter === 'eq-on'))!;
    expect(eq.changes).toContainEqual({ parameter: 'eq-on', unit: 'switch', before: false, after: true });
    expect(eq.changes.find((c) => c.parameter === 'eq-gain' && c.band === 4)!.before).toBe(-5);
  });

  it.each([
    ['a stored cut filter on a switched-off EQ', { '/ch/05/eq': 'OFF', '/ch/05/eq/1': 'LCut 124.7 +0.00 2.0' }],
    ['a band type it does not know', { '/ch/05/eq/1': 'BU12 124.7 +0.00 2.0' }],
    ['a high-pass slope it does not know', { '/ch/05/preamp': '+0.0 OFF ON 6 100' }],
  ])('makes no EQ step with %s, and says so in the log', async (_name, desk) => {
    const w = await measured({ desk });
    expect(kinds(w)).not.toContain('eq');
    expect(w.log.mock.calls.some(([m]) => String(m).includes(`channel ${CH} gets no EQ step`))).toBe(true);
  });

  it('moves a compressor one step and switches it on only at its target', async () => {
    const w = await opened();
    w.trackRms = (tick) => (tick % 10 === 0 ? -10 : -24);
    await w.machine.startChannel(CH);
    await w.machine.settled();
    const { changes, canApply } = find(w, 'compressor');
    expect(canApply).toBe(false);
    const threshold = changes.find((c) => c.parameter === 'compressor-threshold')!;
    expect(Math.abs((threshold.after as number) - (threshold.before as number))).toBeLessThanOrEqual(3);
    const atTarget = Math.abs((threshold.after as number) - (threshold.before as number)) < 3;
    expect(changes.some((c) => c.parameter === 'compressor-on')).toBe(atTarget);
  });

  it('steps the ratio by one position, and skips one the table does not have', async () => {
    const w = await opened({ desk: { '/ch/05/dyn': 'ON COMP PEAK LOG -23.0 10 1 3.00 10 10.0  151 POST 0 100 OFF' } });
    await w.machine.startChannel(CH);
    await w.machine.settled();
    expect(find(w, 'compressor').changes).toContainEqual({ parameter: 'compressor-ratio', unit: 'ratio', before: '10', after: '7.0' });
    const odd = await measured({ desk: { '/ch/05/dyn': 'ON COMP PEAK LOG -23.0 9.9 1 3.00 10 10.0  151 POST 0 100 OFF' } });
    expect(find(odd, 'compressor').changes.map((c) => c.parameter)).not.toContain('compressor-ratio');
  });

  it('gates a kick from its dry stem, and makes no EQ step for a role without a target', async () => {
    const w = await opened({}, { tracks: [{ trackIndex: 2, channel: 7, confirmed: true }] });
    w.trackRms = (tick) => (tick % 4 === 0 ? -10 : -60);
    await w.machine.startChannel(7);
    await w.machine.settled();
    const gate = find(w, 'gate', 7);
    expect(gate).toMatchObject({ stage: 'gate', basis: 'measured', canApply: false });
    expect(gate.changes.map((c) => c.parameter)).toEqual(expect.arrayContaining(['gate-threshold', 'gate-hold']));
    expect(kinds(w, 7)).not.toContain('eq');
  });

  it('makes no suggestion when the two baseline passes disagree', async () => {
    const w = await opened();
    w.onStep = () => void (w.levelDb = w.passNumber() >= 2 ? 4 : 0);
    await w.machine.startChannel(CH);
    await w.machine.settled();
    expect(w.channel()).toMatchObject({ verdict: 'inconclusive', error: COPY.passesDiffer, recommendations: [], activity: 'idle' });
  });

  it('halts on a pass with too few mic ticks, even when no single gap is long', async () => {
    const w = await opened();
    let step = 0;
    w.onStep = () => void (w.mic = !w.isPlaying() || ++step % 10 === 3);
    await w.machine.startChannel(CH);
    await w.machine.settled();
    expect(w.haltReasons()).toEqual(['measurement-gap']);
    expect(w.channel().error).toBe(COPY.measurementGap);
    expect(w.warned('is not usable')).toBe(true);
  });

  it('reads a player line without a curve as silence, and ignores one without levels', async () => {
    const w = await opened();
    w.trackCurve = false;
    w.onStep = () => {
      if (!w.isPlaying()) return;
      w.line({ type: 'level' });
      w.line({ type: 'level', tracks: [{ label: '' }] });
    };
    await w.machine.startChannel(CH);
    await w.machine.settled();
    expect(w.haltReasons()).toEqual([]);
    expect(kinds(w)).toContain('eq');
  });

  it('makes no dynamics suggestion without a dry reading', async () => {
    const w = await opened();
    w.trackRms = () => -Infinity;
    await w.machine.startChannel(CH);
    await w.machine.settled();
    expect(kinds(w)).not.toContain('compressor');
  });

  it('balances a channel against the lead vocal, one fader step at a time', async () => {
    const w = await opened({}, { tracks: [REQUEST.tracks[0], { trackIndex: 1, channel: 6, confirmed: true }] });
    for (const channel of [CH, 6]) {
      await w.machine.startChannel(channel);
      await w.machine.settled();
    }
    expect(kinds(w, 5)).not.toContain('fader');
    expect(find(w, 'fader', 6)).toMatchObject({
      stage: 'balance',
      canApply: false,
      changes: [{ parameter: 'fader-level', unit: 'dB', before: -10, after: -13 }],
    });
  });

  it('suggests FX send and return levels, and leaves a return that is all the way down', async () => {
    const w = await measured();
    expect(find(w, 'fx-send')).toMatchObject({
      stage: 'fx',
      basis: 'role-default',
      canApply: false,
      changes: [{ parameter: 'fx-send-level', bus: 13, unit: 'dB', before: -20, after: -17 }],
    });
    const { fxReturns } = w.machine.getState();
    expect(fxReturns).toHaveLength(1);
    expect(fxReturns[0]).toMatchObject({
      fxReturn: 1,
      recommendations: [{ kind: 'fx-return', changes: [{ parameter: 'fx-return-level', before: -20, after: -17 }] }],
    });
    // Measured again, the return keeps one suggestion.
    await w.machine.startChannel(CH);
    await w.machine.settled();
    expect(w.machine.getState().fxReturns[0].recommendations).toHaveLength(1);
  });

  it('halts when the FX do not read', async () => {
    const w = await opened();
    w.desk.silent.add('/fxrtn/01/mix');
    await w.machine.startChannel(CH);
    await w.machine.settled();
    expect(w.channel().error).toBe(WRITER.unreadable);
  });

  it('reports the room response once three channels were measured, and judges with it', async () => {
    const tracks = [5, 6, 7].map((channel, trackIndex) => ({ trackIndex, channel, confirmed: true }));
    const w = await armed({ desk: { '/ch/07/eq': 'OFF' } }, { tracks });
    for (const channel of [7, 6, 5]) {
      expect(w.machine.getState().systemResponse).toBeNull();
      await w.machine.startChannel(channel);
      await w.machine.settled();
    }
    const { systemResponse } = w.machine.getState();
    expect(systemResponse).toMatchObject({ channelCount: 3 });
    expect(systemResponse!.freqs).toHaveLength(systemResponse!.magnitudeDb.length);
    const step = open(w).find((r) => r.canApply);
    if (step) {
      await w.machine.applyStep(step.stepId);
      await w.machine.settled();
      expect(w.channel().verdict).not.toBeNull();
    }
  });
});

describe('pure helpers', () => {
  it('oneStep stops at one step either way', () => {
    expect(oneStep(-10, 0, { db: 3 })).toBe(-7);
    expect(oneStep(-10, -11, { db: 3 })).toBe(-11);
    expect(oneStep(100, 10, { ratio: 2 })).toBe(50);
  });

  it('isOwnTrack needs a 12 dB rise and the highest level', () => {
    expect(isOwnTrack(2, [-60, -60], [-60, -48])).toBe(true);
    expect(isOwnTrack(2, [-60, -60], [-60, -48.1])).toBe(false);
    expect(isOwnTrack(2, [-60, -60], [-40, -40])).toBe(false);
    expect(isOwnTrack(3, [-60, -60], [-60, -40])).toBe(false);
  });

  it('pickLoop finds the loudest window and uses all of a short recording', () => {
    expect(pickLoop(peaksOf(60, 33), 0)).toEqual({ startSecs: 33, endSecs: 43 });
    expect(pickLoop(peaksOf(7), 0)).toEqual({ startSecs: 0, endSecs: 7 });
    expect(pickLoop(peaksOf(5), 0)).toBeNull();
    expect(pickLoop(peaksOf(60), 9)).toBeNull();
    expect(pickLoop({ ...peaksOf(60), bucketsPerSecond: 0 }, 0)).toBeNull();
  });

  it('playbackRoute returns tracks to their source channels, or packs them in order', () => {
    expect(playbackRoute([{ kind: 'mono', sourceChannels: [8] }, { kind: 'stereo', sourceChannels: [2, 3] }])).toBe('0:8,1:2-3');
    expect(playbackRoute([{ kind: 'mono' }, { kind: 'stereo', sourceChannels: [2, 3] }, { kind: 'mono', sourceChannels: [0] }])).toBe('0:0,1:1-2,2:3');
    expect(playbackRoute([{ kind: 'stereo', sourceChannels: [2, 9] }])).toBe('0:0-1');
  });

  it('deskChanges looks at the channel, its own DCAs and the mute, and leaves out what was written', () => {
    const read = (over: Record<string, string> = {}, muted = false) =>
      ({
        group: { dcas: [1] },
        mute: { muted },
        lines: new Map(Object.entries({ '/ch/05/eq/1': '/ch/05/eq/1 PEQ 100 +0.00 2.0', '/dca/1': '/dca/1 ON 0.0', '/dca/2': '/dca/2 ON 0.0', ...over })),
      }) as unknown as SoundcheckChannelRead;
    const gain = read({ '/ch/05/eq/1': '/ch/05/eq/1 PEQ 100 -2.00 2.0' });
    const step = { target: { channel: 5 }, changes: [{ parameter: 'eq-gain' as const, band: 1 }] };
    expect(deskChanges(5, read(), read())).toEqual([]);
    expect(deskChanges(5, read(), gain)).toEqual(['/ch/05/eq/1']);
    expect(deskChanges(5, read(), gain, step)).toEqual([]);
    expect(deskChanges(5, read(), gain, { ...step, target: { fxReturn: 1 } })).toEqual(['/ch/05/eq/1']);
    expect(deskChanges(5, read(), read({ '/dca/2': '/dca/2 OFF 0.0' }))).toEqual([]);
    expect(deskChanges(5, read(), read({ '/dca/1': '/dca/1 ON -3.0' }, true))).toEqual(['/dca/1', 'mute']);
  });
});
