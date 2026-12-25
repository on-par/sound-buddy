// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { decodeOscMessage, encodeOscMessage, SCENE_NODE_PATHS, SOUNDCHECK_REACHABLE_KINDS } from '@sound-buddy/console/dist-cjs/index.js';
import type { SoundcheckWrite } from '@sound-buddy/console/dist-cjs/index.js';
import { SOUNDCHECK_GRIDS, RATIO_TOKENS } from '@sound-buddy/console/dist-cjs/soundcheck-scaling.js';
import { encodeOscBytes } from '@sound-buddy/console/dist-cjs/osc-encode.js';
import { assertWithinSoundcheckCeiling } from '@sound-buddy/console/dist-cjs/soundcheck-write.js';
import type { ConsoleDiscoverySocket } from './console-discovery';
import { createSharedConsoleSocket } from './console-shared-socket';
import * as launch from './console-soundcheck-write';
import type { SoundcheckArmState, SoundcheckWriteSession, SoundcheckWriterEvent } from './console-soundcheck-write';

const {
  SOUNDCHECK_WRITE_COPY: COPY,
  SOUNDCHECK_IDLE_RELOCK_MS,
  SOUNDCHECK_MAX_MESSAGES_PER_SECOND,
  SOUNDCHECK_SETTLE_MS,
  changesOfStep,
} = launch;

const IP = '192.168.1.77';
const CH = 5;
const READ_ADDRESSES = ['/node', '/xinfo'];

// ── A fake M32 ───────────────────────────────────────────────────────────────
// Starts from the real desk capture, answers /node and /xinfo with text, and
// applies each write to the token the desk would change.

const captured = fs
  .readFileSync(fileURLToPath(new URL('../../../packages/console/src/capture-2026-08-16.scn', import.meta.url)), 'utf8')
  .split('\n')
  .filter((line) => line.startsWith('/'))
  .map((line): [string, string] => [line.split(/\s/, 1)[0], line]);

/** Channel 5 open and in use, whatever the capture had. */
const OPEN_CHANNEL: Record<string, string> = {
  '/ch/05/config': '"Lead Vox" 1 MG 5',
  '/ch/05/mix': 'ON -10.0 ON +0 OFF   -oo',
  '/ch/05/preamp': '+0.0 OFF ON 24 100',
  '/ch/05/gate': 'ON GATE -40.0 20.0 10 50.2  258 0',
  '/ch/05/dyn': 'ON COMP PEAK LOG -23.0 3.0 1 3.00 10 10.0  151 POST 0 100 OFF',
  '/ch/05/eq': 'ON',
  '/ch/05/eq/1': 'PEQ 202.3 +0.00 2.0',
  '/ch/05/eq/2': 'PEQ 1k09 -2.00 2.0',
  '/ch/05/eq/3': 'PEQ 3k09 +0.00 2.0',
  '/ch/05/eq/4': 'HShv 10k02 +1.00 2.0',
  '/ch/05/mix/13': 'ON -10.0 +0 POST 0',
  '/ch/05/mix/01': 'ON -10.0 +0 PRE 0',
  '/ch/05/grp': '%00000001 %000001',
  '/fxrtn/01/mix': 'ON  -7.0 ON -100 OFF   -oo',
  '/fxrtn/01/grp': '%00000001 %000001',
  '/config/mute': 'OFF OFF OFF OFF OFF OFF',
  '/dca/1': 'ON   0.0',
  '/fx/1/source': 'MIX13 MIX13',
};

const freqText = (hz: number): string => (hz < 1000 ? hz.toFixed(1) : (hz / 1000).toFixed(2).replace('.', 'k'));
const fixed = (digits: number) => (v: number): string => v.toFixed(digits);
const db = (v: number): string => (v === -Infinity ? '-oo' : v.toFixed(1));
const onOff = (v: number): string => (v === 1 ? 'ON' : 'OFF');
const pick = (...tokens: string[]) => (v: number): string => tokens[v];
const G = SOUNDCHECK_GRIDS;

type Show = [node: string, token: number, text: (raw: number) => string];
const leafShow: Record<string, Show> = {
  'eq/on': ['eq', 1, onOff],
  'preamp/hpon': ['preamp', 3, onOff],
  'preamp/hpslope': ['preamp', 4, pick('12', '18', '24')],
  'preamp/hpf': ['preamp', 5, (f) => fixed(0)(G.hpfHz.toValue(f))],
  'gate/on': ['gate', 1, onOff],
  'gate/thr': ['gate', 3, (f) => db(G.gateThresholdDb.toValue(f))],
  'gate/range': ['gate', 4, (f) => db(G.gateRangeDb.toValue(f))],
  'gate/attack': ['gate', 5, (f) => fixed(0)(G.gateAttackMs.toValue(f))],
  'gate/hold': ['gate', 6, (f) => fixed(1)(G.gateHoldMs.toValue(f))],
  'gate/release': ['gate', 7, (f) => fixed(0)(G.gateReleaseMs.toValue(f))],
  'dyn/on': ['dyn', 1, onOff],
  'dyn/thr': ['dyn', 5, (f) => db(G.compressorThresholdDb.toValue(f))],
  'dyn/ratio': ['dyn', 6, pick(...RATIO_TOKENS)],
  'dyn/mgain': ['dyn', 8, (f) => fixed(2)(G.compressorMakeupDb.toValue(f))],
  'dyn/attack': ['dyn', 9, (f) => fixed(0)(G.compressorAttackMs.toValue(f))],
  'dyn/hold': ['dyn', 10, (f) => fixed(1)(G.compressorHoldMs.toValue(f))],
  'dyn/release': ['dyn', 11, (f) => fixed(0)(G.compressorReleaseMs.toValue(f))],
  'mix/fader': ['mix', 2, (f) => db(G.faderDb.toValue(f))],
};
const bandShow: Record<string, [number, (raw: number) => string]> = {
  type: [1, pick('LCut', 'LShv', 'PEQ', 'VEQ', 'HShv', 'HCut')],
  f: [2, (f) => freqText(G.eqFreqHz.toValue(f))],
  g: [3, (f) => `${G.eqGainDb.toValue(f) < 0 ? '' : '+'}${G.eqGainDb.toValue(f).toFixed(2)}`],
  q: [4, (f) => fixed(1)(G.eqQ.toValue(f))],
};

function showFor(address: string): Show {
  const [, strip, n, ...rest] = address.split('/');
  const base = `/${strip}/${n}`;
  const leaf = rest.join('/');
  const band = /^eq\/([1-4])\/(\w+)$/.exec(leaf);
  if (band) return [`${base}/eq/${band[1]}`, ...bandShow[band[2]]];
  const send = /^mix\/(\d\d)\/level$/.exec(leaf);
  if (send) return [`${base}/mix/${send[1]}`, 2, (f) => db(G.sendLevelDb.toValue(f))];
  const [node, token, text] = leafShow[leaf];
  return [`${base}/${node}`, token, text];
}

interface Sent {
  address: string;
  value: number | string;
  at: number;
}

function fakeDesk(clock: { now: number }, overrides: Record<string, string> = {}) {
  const lines = new Map(captured);
  const set = (path: string, rest: string): void => void lines.set(path, `${path} ${rest}`);
  for (const [path, rest] of Object.entries({ ...OPEN_CHANNEL, ...overrides })) set(path, rest);
  const sent: Sent[] = [];
  const desk = {
    lines,
    set,
    sent,
    /** Datagrams that could change the console. */
    writes: () => sent.filter((s) => !READ_ADDRESSES.includes(s.address)),
    text: (path: string) => lines.get(path)!.slice(path.length).trim().replace(/\s+/g, ' '),
    silent: new Set<string>(),
    identity: ['192.168.1.77', 'FOH', 'M32R', '4.06'],
    rawSockets: 0,
    /** Return false to lose the write. */
    onWrite: (_address: string, _count: number): boolean => true,
    onRead: (_path: string): void => undefined,
    failSocket: (_err: Error): void => undefined,
  };
  const createRaw = (): ConsoleDiscoverySocket => {
    desk.rawSockets += 1;
    let onMessage: (msg: Buffer, rinfo: { address: string }) => void = () => undefined;
    return {
      bind: (cb) => cb(),
      setBroadcast: () => undefined,
      close: () => undefined,
      on: (event: string, listener: unknown) => {
        if (event === 'message') onMessage = listener as typeof onMessage;
        else desk.failSocket = listener as typeof desk.failSocket;
      },
      send: (msg) => {
        const { address, args } = decodeOscMessage(new Uint8Array(msg));
        const value = args[0]?.value as number | string;
        sent.push({ address, value: value ?? '', at: clock.now });
        const reply = (to: string, texts: string[]): void => {
          const packet = encodeOscBytes({ address: to, args: texts.map((text) => ({ type: 's', value: text })) });
          queueMicrotask(() => onMessage(Buffer.from(packet), { address: IP }));
        };
        if (address === '/xinfo') {
          if (!desk.silent.has('/xinfo')) reply('/xinfo', desk.identity);
          return;
        }
        if (address === '/node') {
          desk.onRead(String(value));
          const line = lines.get(String(value));
          if (line !== undefined && !desk.silent.has(String(value))) reply('/node', [`${line}\n`]);
          return;
        }
        if (!desk.onWrite(address, desk.writes().length)) return;
        const [node, token, text] = showFor(address);
        const tokens = lines.get(node)!.split(/\s+/);
        tokens[token] = text(value as number);
        lines.set(node, tokens.join(' '));
      },
    };
  };
  return { desk, createRaw };
}

type Settings = { consoleNetworkConsentGranted?: boolean; virtualSoundcheckApplyEnabled?: boolean };

function setup(overrides: Record<string, string> = {}, api: typeof launch = launch) {
  const clock = { now: Date.UTC(2026, 11, 24, 12) };
  const { desk, createRaw } = fakeDesk(clock, overrides);
  const shared = createSharedConsoleSocket({ log: vi.fn(), createSocket: createRaw }, IP);
  const settings: Settings = { consoleNetworkConsentGranted: true, virtualSoundcheckApplyEnabled: true };
  const mapping = new Set([CH]);
  const session: SoundcheckWriteSession = {
    sessionId: 's1',
    ip: IP,
    createSocket: vi.fn(shared.createSocket),
    isMappingConfirmed: (channel) => mapping.has(channel),
  };
  const held: { session: SoundcheckWriteSession | null } = { session };
  const steps = new Map<string, readonly SoundcheckWrite[]>();
  const timers = new Set<{ at: number; callback: () => void }>();
  const states: SoundcheckArmState[] = [];
  const files: Array<[string, string]> = [];
  const deps = {
    getSettings: () => settings,
    getSession: () => held.session,
    getStep: vi.fn((stepId: string) => (steps.has(stepId) ? { stepId, writes: steps.get(stepId)! } : null)),
    capturesDir: '/captures',
    writeFile: vi.fn(async (path: string, contents: string) => void files.push([path, contents])),
    now: () => clock.now,
    sleep: vi.fn(async (ms: number) => void (clock.now += ms)),
    startTimer: (ms: number, callback: () => void) => {
      const timer = { at: clock.now + ms, callback };
      timers.add(timer);
      return () => void timers.delete(timer);
    },
    onArmState: (state: SoundcheckArmState) => void states.push(state),
    log: vi.fn(),
    logWarn: vi.fn(),
    queryOptions: { timeoutMs: 5, maxRetries: 0 },
  };
  const writer = api.createSoundcheckConsoleWriter(deps);
  writer.handleEvent({ type: 'link', online: true });
  let n = 0;
  const apply = (...writes: SoundcheckWrite[]) => {
    const stepId = `step-${++n}`;
    steps.set(stepId, writes);
    return writer.applyStep(stepId);
  };
  const arm = async (): Promise<void> => {
    expect(await writer.arm()).toMatchObject({ success: true });
    desk.sent.length = 0;
  };
  const advance = (ms: number): void => {
    clock.now += ms;
    for (const timer of [...timers]) {
      if (timer.at > clock.now) continue;
      timers.delete(timer);
      timer.callback();
    }
  };
  return { writer, desk, deps, settings, mapping, session, held, steps, states, files, timers, clock, apply, arm, advance };
}
type Rig = ReturnType<typeof setup>;

async function armed(overrides?: Record<string, string>, api?: typeof launch): Promise<Rig> {
  const rig = setup(overrides, api);
  await rig.arm();
  return rig;
}

const gain = (gainDb: number, band: 1 | 2 | 3 | 4 = 1): SoundcheckWrite => ({ kind: 'eq-band', channel: CH, band, set: { gainDb } });
const refused = (error: string) => ({ outcome: 'refused', error });
const addresses = (rig: Rig): string[] => rig.desk.writes().map((w) => w.address);

describe('arming (§10)', () => {
  it('walks every scene path over one socket, saves the snapshot, and sends reads only', async () => {
    const rig = setup();
    const result = await rig.writer.arm();
    expect(result).toEqual({ success: true, snapshotPath: rig.files[0][0] });
    expect(rig.files[0][0]).toMatch(/^\/captures\/soundcheck-[\dTZ-]+\.local\.scn$/);
    expect(rig.files[0][1].split('\n').filter((l) => l.startsWith('/'))).toHaveLength(SCENE_NODE_PATHS.length);
    expect(rig.desk.sent.filter((s) => s.address === '/node')).toHaveLength(SCENE_NODE_PATHS.length);
    expect(rig.desk.writes()).toEqual([]);
    expect(rig.desk.rawSockets).toBe(1);
    expect(rig.states.map((s) => s.arm)).toEqual(['arming', 'armed']);
    expect(rig.writer.getArmState()).toEqual({ arm: 'armed', relockAt: rig.clock.now + SOUNDCHECK_IDLE_RELOCK_MS });
  });

  it.each([
    ['consent', (r: Rig) => void (r.settings.consoleNetworkConsentGranted = false), COPY.needsConsent],
    ['the Labs setting', (r: Rig) => void delete r.settings.virtualSoundcheckApplyEnabled, COPY.needsSetting],
    ['a session', (r: Rig) => void (r.held.session = null), COPY.needsSession],
    ['the link', (r: Rig) => r.writer.handleEvent({ type: 'link', online: false }), COPY.needsLink],
  ])('needs %s, and opens no socket without it', async (_name, close, error) => {
    const rig = setup();
    close(rig);
    expect(await rig.writer.arm()).toEqual({ success: false, error });
    expect(rig.session.createSocket).not.toHaveBeenCalled();
    expect(rig.writer.getArmState().arm).toBe('disarmed');
  });

  it('starts with the link offline until main says otherwise', async () => {
    const rig = setup();
    const writer = launch.createSoundcheckConsoleWriter(rig.deps);
    expect(await writer.arm()).toEqual({ success: false, error: COPY.needsLink });
  });

  it('fails when the walk is incomplete, and saves nothing', async () => {
    const rig = setup();
    rig.desk.silent.add('/headamp/127');
    expect(await rig.writer.arm()).toEqual({ success: false, error: COPY.armStopped });
    expect(rig.files).toEqual([]);
    expect(rig.writer.getArmState().arm).toBe('disarmed');
    expect(rig.deps.logWarn).toHaveBeenCalledWith(expect.stringContaining(IP));
  });

  it('fails when a writable setting in the snapshot does not read', async () => {
    const rig = setup({ '/ch/09/eq/2': 'BOGUS 1k09 -2.00 2.0' });
    expect(await rig.writer.arm()).toEqual({ success: false, error: COPY.armStopped });
    expect(rig.deps.logWarn).toHaveBeenCalledWith(expect.stringContaining('/ch/09/eq/2'));
    expect(await rig.apply(gain(-1))).toEqual(refused(COPY.needsArm));
  });

  it('fails when the snapshot cannot be saved, and logs the error code', async () => {
    const rig = setup();
    rig.deps.writeFile.mockRejectedValue(Object.assign(new Error('disk full'), { code: 'ENOSPC' }));
    expect(await rig.writer.arm()).toEqual({ success: false, error: COPY.snapshotUnsaved });
    expect(rig.writer.getArmState().arm).toBe('disarmed');
    expect(rig.deps.logWarn).toHaveBeenCalledWith(expect.stringContaining('ENOSPC'));
  });

  it.each([
    ['a relock event', (r: Rig) => r.writer.handleEvent({ type: 'suspend' }), COPY.armStopped],
    ['the engineer', (r: Rig) => r.writer.disarm(), COPY.armStopped],
    ['the link', (r: Rig) => r.writer.handleEvent({ type: 'link', online: false }), COPY.needsLink],
  ])('is cancelled during the walk by %s', async (_name, interrupt, error) => {
    const rig = setup();
    rig.desk.onRead = (path) => path === '/ch/10/eq' && interrupt(rig);
    expect(await rig.writer.arm()).toEqual({ success: false, error });
    expect(rig.files).toEqual([]);
    expect(rig.writer.getArmState().arm).toBe('disarmed');
  });

  it.each([
    ['the engineer disarms', (r: Rig) => r.writer.disarm()],
    ['another session starts', (r: Rig) => void (r.held.session = { ...r.session, sessionId: 's2' })],
  ])('stays disarmed when %s while the file is being saved', async (_name, interrupt) => {
    const rig = setup();
    rig.deps.writeFile.mockImplementation(async () => interrupt(rig));
    expect(await rig.writer.arm()).toEqual({ success: false, error: COPY.armStopped });
    expect(rig.writer.getArmState().arm).toBe('disarmed');
  });
});

describe('an unarmed writer emits no datagram on any write address (§8)', () => {
  const WRITES: SoundcheckWrite[] = [
    gain(-1),
    { kind: 'eq-on', channel: CH, on: false },
    { kind: 'hpf', channel: CH, set: { freqHz: 120 } },
    { kind: 'gate', channel: CH, set: { thresholdDb: -42 } },
    { kind: 'compressor', channel: CH, set: { thresholdDb: -24 } },
    { kind: 'fader', channel: CH, levelDb: -9 },
    { kind: 'fx-send', channel: CH, bus: 13, levelDb: -9 },
    { kind: 'fx-return', fxReturn: 1, levelDb: -6 },
  ];

  it('never armed', async () => {
    const rig = setup();
    for (const write of WRITES) expect(await rig.apply(write)).toEqual(refused(COPY.needsArm));
    expect(rig.desk.sent).toEqual([]);
  });

  const RELOCKS: SoundcheckWriterEvent[] = [
    { type: 'link', online: false },
    ...(['session-ended', 'console-changed', 'suspend', 'lock-screen', 'consent-revoked', 'apply-setting-off', 'feature-flag-off'] as const).map((type) => ({ type })),
  ];
  it.each(RELOCKS)('after the $type event (§15), and going back online does not arm it again', async (event) => {
    const rig = await armed();
    rig.writer.handleEvent(event);
    rig.writer.handleEvent({ type: 'link', online: true });
    expect(rig.writer.getArmState()).toEqual({ arm: 'disarmed', relockAt: null });
    expect(rig.states.at(-1)).toEqual({ arm: 'disarmed', relockAt: null });
    for (const write of WRITES) expect(await rig.apply(write)).toEqual(refused(COPY.needsArm));
    expect(rig.desk.sent).toEqual([]);
    expect(rig.timers.size).toBe(0);
  });

  it.each([
    ['consent is off', (r: Rig) => void (r.settings.consoleNetworkConsentGranted = false), COPY.needsConsent],
    ['the Labs setting is off', (r: Rig) => void (r.settings.virtualSoundcheckApplyEnabled = false), COPY.needsSetting],
    ['the session is gone', (r: Rig) => void (r.held.session = null), COPY.needsSession],
    ['another session is active', (r: Rig) => void (r.held.session = { ...r.session, sessionId: 's2' }), COPY.needsArm],
    ['the session points at another IP', (r: Rig) => void (r.held.session = { ...r.session, ip: '192.168.1.78' }), COPY.needsArm],
  ])('when %s at the next apply, which also disarms', async (_name, close, error) => {
    const rig = await armed();
    close(rig);
    expect(await rig.apply(gain(-1))).toEqual(refused(error));
    expect(rig.desk.sent).toEqual([]);
    expect(rig.writer.getArmState().arm).toBe('disarmed');
  });

  it('after 2 idle minutes, also when the timer comes late', async () => {
    const onTime = await armed();
    onTime.advance(SOUNDCHECK_IDLE_RELOCK_MS - 1);
    expect(onTime.writer.getArmState().arm).toBe('armed');
    onTime.advance(1);
    expect(onTime.writer.getArmState().arm).toBe('disarmed');

    const late = await armed();
    late.clock.now += SOUNDCHECK_IDLE_RELOCK_MS;
    expect(await late.apply(gain(-1))).toEqual(refused(COPY.needsArm));
    expect(late.desk.sent).toEqual([]);
  });

  it('a completed measurement and a write each restart the idle clock', async () => {
    const rig = await armed();
    rig.advance(SOUNDCHECK_IDLE_RELOCK_MS - 1);
    rig.writer.handleEvent({ type: 'measurement-completed' });
    rig.advance(SOUNDCHECK_IDLE_RELOCK_MS - 1);
    expect(rig.writer.getArmState().arm).toBe('armed');
    expect(await rig.apply(gain(-1))).toEqual({ outcome: 'applied' });
    rig.advance(SOUNDCHECK_IDLE_RELOCK_MS - SOUNDCHECK_SETTLE_MS - 1);
    expect(rig.writer.getArmState().arm).toBe('armed');
  });

  it('a measurement that ends after the idle limit does not extend the arm, also when the timer comes late', async () => {
    const rig = await armed();
    rig.clock.now += SOUNDCHECK_IDLE_RELOCK_MS;
    rig.writer.handleEvent({ type: 'measurement-completed' });
    expect(rig.writer.getArmState()).toEqual({ arm: 'disarmed', relockAt: null });
    expect(await rig.apply(gain(-1))).toEqual(refused(COPY.needsArm));
    expect(rig.desk.sent).toEqual([]);
  });

  it('a measurement does not arm a disarmed session', () => {
    const rig = setup();
    rig.writer.handleEvent({ type: 'measurement-completed' });
    expect(rig.writer.getArmState().arm).toBe('disarmed');
  });
});

describe('applying a step (§11)', () => {
  it('sends only the changed settings, in order, spaced, then settles and reads back', async () => {
    const rig = await armed();
    const result = await rig.apply(
      { kind: 'eq-band', channel: CH, band: 2, set: { type: 'PEQ', freqHz: 1090, gainDb: -4, q: 3 } },
      { kind: 'hpf', channel: CH, set: { freqHz: 120, on: true } }
    );
    expect(result).toEqual({ outcome: 'applied' });
    // Type, frequency and the switch already read as asked, so they stay home.
    expect(addresses(rig)).toEqual(['/ch/05/eq/2/g', '/ch/05/eq/2/q', '/ch/05/preamp/hpf']);
    expect(rig.desk.text('/ch/05/eq/2')).toBe('PEQ 1k09 -4.00 3.1'); // Q 3.1 is the grid position nearest 3
    expect(rig.desk.text('/ch/05/eq/1')).toBe(OPEN_CHANNEL['/ch/05/eq/1']);
    const at = rig.desk.writes().map((w) => w.at);
    for (let i = 1; i < at.length; i++) expect(at[i] - at[i - 1]).toBeGreaterThanOrEqual(1000 / SOUNDCHECK_MAX_MESSAGES_PER_SECOND);
    const lastWrite = rig.desk.sent.findIndex((s) => s.address === '/ch/05/preamp/hpf');
    expect(rig.desk.sent[lastWrite + 1]).toMatchObject({ address: '/node' });
    expect(rig.desk.sent[lastWrite + 1].at - at.at(-1)!).toBeGreaterThanOrEqual(SOUNDCHECK_SETTLE_MS);
    expect(rig.desk.rawSockets).toBe(1);
  });

  it('never sends more than 20 messages in any second', async () => {
    const rig = await armed();
    const bands = ([1, 2, 3, 4] as const).map((band): SoundcheckWrite => ({ kind: 'eq-band', channel: CH, band, set: { type: 'VEQ', freqHz: 2000 * band ** 0.5, gainDb: -1.5, q: 1.5 } }));
    const freqs = [300, 1500, 3500, 9000];
    const step = bands.map((w, i) => (w.kind === 'eq-band' ? { ...w, set: { ...w.set, freqHz: freqs[i] } } : w));
    expect(await rig.apply(...step, { kind: 'hpf', channel: CH, set: { on: false, freqHz: 130, slope: 12 } })).toEqual({ outcome: 'applied' });
    const at = rig.desk.writes().map((w) => w.at);
    expect(at.length).toBeGreaterThan(15);
    for (const start of at) expect(at.filter((t) => t >= start && t < start + 1000).length).toBeLessThanOrEqual(SOUNDCHECK_MAX_MESSAGES_PER_SECOND);
  });

  it('switches off first and on last', async () => {
    const off = await armed();
    expect(await off.apply(gain(-1), { kind: 'eq-on', channel: CH, on: false })).toEqual({ outcome: 'applied' });
    expect(addresses(off)).toEqual(['/ch/05/eq/on', '/ch/05/eq/1/g']);
    const on = await armed({ '/ch/05/eq': 'OFF' });
    expect(await on.apply({ kind: 'eq-on', channel: CH, on: true }, gain(-1))).toEqual({ outcome: 'applied' });
    expect(addresses(on)).toEqual(['/ch/05/eq/1/g', '/ch/05/eq/on']);
  });

  it('refuses a step that quantizes to what the desk already has', async () => {
    const rig = await armed();
    expect(await rig.apply(gain(0.1), { kind: 'eq-on', channel: CH, on: true })).toEqual(refused(COPY.alreadySet));
    expect(rig.desk.writes()).toEqual([]);
  });

  it.each([[undefined], [7], ['step-unknown'], [{ stepId: 'step-1' }]])('refuses the unknown id %j', async (id) => {
    const rig = await armed();
    expect(await rig.writer.applyStep(id)).toEqual(refused(COPY.staleStep));
    expect(rig.desk.sent).toEqual([]);
  });

  it('refuses a step that went stale while the desk was being read', async () => {
    const rig = await armed();
    rig.desk.onRead = () => rig.steps.clear();
    expect(await rig.apply(gain(-1))).toEqual(refused(COPY.staleStep));
    expect(rig.desk.writes()).toEqual([]);
  });

  it('refuses every kind outside the launch set before reading anything (§4)', async () => {
    const rig = await armed();
    const others: SoundcheckWrite[] = [
      { kind: 'gate', channel: CH, set: { on: false } },
      { kind: 'compressor', channel: CH, set: { on: false } },
      { kind: 'fader', channel: CH, levelDb: -9 },
      { kind: 'fx-send', channel: CH, bus: 13, levelDb: -9 },
      { kind: 'fx-return', fxReturn: 1, levelDb: -6 },
    ];
    expect(others.map((w) => w.kind).some((k) => SOUNDCHECK_REACHABLE_KINDS.includes(k))).toBe(false);
    for (const write of others) expect(await rig.apply(write)).toEqual(refused(COPY.suggestOnly));
    // One unreachable setting refuses the whole step.
    expect(await rig.apply(gain(-1), others[2])).toEqual(refused(COPY.suggestOnly));
    expect(rig.desk.sent).toEqual([]);
  });

  it('refuses without a send when the pre-read is unanswered or does not read', async () => {
    const quiet = await armed();
    quiet.desk.silent.add('/ch/05/eq/3');
    expect(await quiet.apply(gain(-1))).toEqual(refused(COPY.unreadable));
    const noIdentity = await armed();
    noIdentity.desk.silent.add('/xinfo');
    expect(await noIdentity.apply(gain(-1))).toEqual(refused(COPY.unreadable));
    const odd = await armed();
    odd.desk.set('/ch/05/eq/3', 'BOGUS 3k09 +0.00 2.0');
    expect(await odd.apply(gain(-1))).toEqual(refused(COPY.unreadable));
    for (const rig of [quiet, noIdentity, odd]) {
      expect(rig.desk.writes()).toEqual([]);
      expect(rig.deps.logWarn).toHaveBeenCalledWith(expect.stringContaining(IP));
    }
  });

  it('refuses and disarms when a different console answers at the same IP', async () => {
    const rig = await armed();
    rig.desk.identity = ['192.168.1.77', 'Monitors', 'X32', '4.06'];
    expect(await rig.apply(gain(-1))).toEqual(refused(COPY.otherConsole));
    expect(rig.desk.writes()).toEqual([]);
    expect(rig.writer.getArmState().arm).toBe('disarmed');
  });

  it('runs one operation at a time and refuses the second instead of queueing it', async () => {
    const rig = await armed();
    const first = rig.apply(gain(-1));
    expect(await rig.apply(gain(-2))).toEqual(refused(COPY.busy));
    expect(await rig.writer.arm()).toEqual({ success: false, error: COPY.busy });
    expect(await rig.writer.revertSession()).toMatchObject({ success: false, error: COPY.busy });
    expect(await rig.writer.revertChannel({ channel: CH })).toMatchObject({ success: false, error: COPY.busy });
    expect(await first).toEqual({ outcome: 'applied' });
    expect(rig.desk.writes()).toHaveLength(1);
  });
});

describe('changesOfStep', () => {
  const CASES: Array<[string, unknown[]]> = [
    ['no writes', []],
    ['an empty change', [{ kind: 'hpf', channel: 1, set: { on: undefined } }]],
    ['two channels', [{ kind: 'eq-on', channel: 1, on: true }, { kind: 'eq-on', channel: 2, on: true }]],
    ['one setting twice', [gain(-1), gain(-2)]],
    ['channel 33', [{ kind: 'eq-on', channel: 33, on: true }]],
    ['band 5', [{ kind: 'eq-band', channel: 1, band: 5, set: { gainDb: 0 } }]],
    ['bus 0', [{ kind: 'fx-send', channel: 1, bus: 0, levelDb: 0 }]],
    ['FX return 9', [{ kind: 'fx-return', fxReturn: 9, levelDb: 0 }]],
    ['the knee', [{ kind: 'compressor', channel: 1, set: { knee: 2 } }]],
    ['an unknown kind', [{ kind: 'mute', channel: 1 }]],
  ];
  it.each(CASES)('refuses %s', (_name, writes) => {
    expect(changesOfStep(writes as SoundcheckWrite[])).toBeNull();
  });
});

describe('mute guard (§9): a silent channel gets no write', () => {
  it.each([
    ['muted', { '/ch/05/mix': 'OFF -10.0 ON +0 OFF   -oo' }, COPY.stripOff('Channel 5')],
    ['at -oo', { '/ch/05/mix': 'ON   -oo ON +0 OFF   -oo' }, COPY.faderDown('Channel 5')],
    ['source OFF', { '/ch/05/config': '"Lead Vox" 1 MG 0' }, COPY.sourceOff('Channel 5')],
    ['source unreadable', { '/ch/05/config': '"Lead Vox" 1 MG ?' }, COPY.sourceOff('Channel 5')],
    ['in an active mute group', { '/config/mute': 'ON OFF OFF OFF OFF OFF' }, COPY.muteGroup('Channel 5')],
    ['under a muted DCA', { '/dca/1': 'OFF   0.0' }, COPY.dca('Channel 5')],
    ['under a DCA at -oo', { '/dca/1': 'ON   -oo' }, COPY.dca('Channel 5')],
  ])('%s', async (_name, change, error) => {
    const rig = await armed();
    for (const [path, rest] of Object.entries(change)) rig.desk.set(path, rest);
    expect(await rig.apply(gain(-1), { kind: 'hpf', channel: CH, set: { freqHz: 120 } })).toEqual(refused(error));
    expect(rig.desk.writes()).toEqual([]);
  });

  it('refuses an unconfirmed track mapping', async () => {
    const rig = await armed();
    rig.mapping.clear();
    expect(await rig.apply(gain(-1))).toEqual(refused(COPY.mapping('Channel 5')));
    expect(rig.desk.writes()).toEqual([]);
  });
});

// Each row: what the desk has, a value just inside the limit, one just outside.
type Edge = [name: string, desk: Record<string, string>, ok: SoundcheckWrite[], over: SoundcheckWrite[], error: string];

async function checkEdge([, desk, ok, over, error]: Edge, api?: typeof launch): Promise<void> {
  const good = await armed(desk, api);
  expect(await good.apply(...ok)).toEqual({ outcome: 'applied' });
  const bad = await armed(desk, api);
  expect(await bad.apply(...over)).toEqual(refused(error));
  expect(bad.desk.writes()).toEqual([]);
}

const band1 = (set: Extract<SoundcheckWrite, { kind: 'eq-band' }>['set']): SoundcheckWrite[] => [{ kind: 'eq-band', channel: CH, band: 1, set }];
const hpf = (set: Extract<SoundcheckWrite, { kind: 'hpf' }>['set']): SoundcheckWrite[] => [{ kind: 'hpf', channel: CH, set }];
const eqLine = (text: string) => ({ '/ch/05/eq/1': text });
const hpfLine = (hz: number, on = 'ON') => ({ '/ch/05/preamp': `+0.0 OFF ${on} 24 ${hz}` });

describe('clamps and budgets at their edges (§3, §7): launch set', () => {
  const step = COPY.overStep;
  const budget = COPY.overBudget;
  const EDGES: Edge[] = [
    ['gain 3 dB down', {}, band1({ gainDb: -3 }), band1({ gainDb: -3.25 }), step('Band 1 gain')],
    ['gain 3 dB up', {}, band1({ gainDb: 3 }), band1({ gainDb: 3.25 }), budget('Band 1 gain')],
    ['gain step up from a cut', eqLine('PEQ 202.3 -4.00 2.0'), band1({ gainDb: -1 }), band1({ gainDb: -0.75 }), step('Band 1 gain')],
    ['gain floor -6 dB', eqLine('PEQ 202.3 -5.00 2.0'), band1({ gainDb: -6 }), band1({ gainDb: -6.25 }), budget('Band 1 gain')],
    ['frequency one octave up', eqLine('PEQ 200.0 +0.00 2.0'), band1({ freqHz: 400 }), band1({ freqHz: 401 }), step('Band 1 frequency')],
    ['frequency one octave down', eqLine('PEQ 200.0 +0.00 2.0'), band1({ freqHz: 100 }), band1({ freqHz: 99 }), step('Band 1 frequency')],
    ['Q times 2', eqLine('PEQ 202.3 +0.00 1.5'), band1({ q: 3 }), band1({ q: 3.1 }), step('Band 1 Q')],
    ['Q divided by 2', eqLine('PEQ 202.3 +0.00 3.0'), band1({ q: 1.5 }), band1({ q: 1.4 }), step('Band 1 Q')],
    ['Q ceiling 4', eqLine('PEQ 202.3 +0.00 3.0'), band1({ q: 4 }), band1({ q: 4.1 }), budget('Band 1 Q')],
    ['Q floor 0.7', eqLine('PEQ 202.3 +0.00 1.0'), band1({ q: 0.7 }), band1({ q: 0.6 }), budget('Band 1 Q')],
    ['high pass half an octave up', {}, hpf({ freqHz: 141 }), hpf({ freqHz: 143 }), step('High pass frequency')],
    ['high pass half an octave down', {}, hpf({ freqHz: 71 }), hpf({ freqHz: 70 }), step('High pass frequency')],
    ['high pass ceiling 400 Hz', hpfLine(350), hpf({ freqHz: 400 }), hpf({ freqHz: 401 }), budget('High pass frequency')],
    ['high pass floor 20 Hz', hpfLine(26), hpf({ freqHz: 20 }), hpf({ freqHz: 19 }), budget('High pass frequency')],
  ];
  it.each(EDGES)('%s', async (...edge) => checkEdge(edge));

  it('the value sent stays inside the limit after quantizing', async () => {
    // The nearest positions to Q 0.7 and to 141.4 Hz both sit outside.
    const rig = await armed(eqLine('PEQ 202.3 +0.00 1.0'));
    expect(await rig.apply(...band1({ q: 0.7 }), ...hpf({ freqHz: 141.42 }))).toEqual({ outcome: 'applied' });
    const [q, hz] = rig.desk.writes().map((w) => w.value as number);
    expect(G.eqQ.toValue(q)).toBeGreaterThanOrEqual(0.7);
    expect(G.hpfHz.toValue(hz)).toBeLessThanOrEqual(141.43);
  });

  it('refuses the whole step when no console position fits every limit', async () => {
    // From Q 8 only exactly 4 passes both limits, and the console has 3.9 and 4.1.
    const rig = await armed(eqLine('PEQ 202.3 +0.00 8.0'));
    expect(await rig.apply(...band1({ q: 4, gainDb: -2 }))).toEqual(refused(step('Band 1 Q')));
    expect(rig.desk.writes()).toEqual([]);
  });

  it('refuses a value that is not a number', async () => {
    const rig = await armed();
    for (const bad of [Number.NaN, Infinity, '3']) expect(await rig.apply(...band1({ gainDb: bad as number }))).toEqual(refused(COPY.staleStep));
    expect(await rig.apply(...hpf({ slope: 48 as 24 }))).toEqual(refused(COPY.staleStep));
    expect(rig.desk.writes()).toEqual([]);
  });

  it('counts the high pass budget of 1.5 octaves from the baseline, and arming again does not reset it', async () => {
    const rig = await armed();
    for (const freqHz of [135, 185, 240, 282]) {
      expect(await rig.apply(...hpf({ freqHz }))).toEqual({ outcome: 'applied' });
      await rig.arm();
    }
    expect(await rig.apply(...hpf({ freqHz: 284 }))).toEqual(refused(budget('High pass frequency')));
    expect(rig.desk.writes()).toEqual([]);
  });

  it('may engage a high pass from off anywhere in 20 to 400 Hz, and nowhere else', async () => {
    const rig = await armed(hpfLine(20, 'OFF'));
    expect(await rig.apply(...hpf({ on: true, freqHz: 401 }))).toEqual(refused(budget('High pass frequency')));
    expect(await rig.apply(...hpf({ on: true, freqHz: 160, slope: 18 }))).toEqual({ outcome: 'applied' });
    expect(addresses(rig).at(-1)).toBe('/ch/05/preamp/hpon');
    expect(await rig.apply(...hpf({ freqHz: 300 }))).toEqual(refused(step('High pass frequency')));
  });
});

describe('a switched-off EQ counts as flat (§7)', () => {
  const sw = (on: boolean): SoundcheckWrite => ({ kind: 'eq-on', channel: CH, on });
  const stored = (g: string) => ({ '/ch/05/eq': 'OFF', '/ch/05/eq/2': `PEQ 1k09 ${g} 2.0` });

  it('switches on only when every band is heard to move at most 3 dB', async () => {
    await checkEdge(['', stored('-3.00'), [sw(true)], [sw(true), gain(-3.25)], COPY.overStep('Band 1 gain')]);
    for (const [g, error] of [['-3.25', COPY.overStep('Band 2 gain')], ['+3.25', COPY.overBudget('Band 2 gain')], ['-12.0', COPY.overBudget('Band 2 gain')]]) {
      const rig = await armed(stored(g));
      expect(await rig.apply(sw(true))).toEqual(refused(error));
      expect(rig.desk.writes()).toEqual([]);
    }
  });

  it('switches off only when every band is heard to move at most 3 dB', async () => {
    const small = await armed();
    expect(await small.apply(sw(false))).toEqual({ outcome: 'applied' });
    const big = await armed({ '/ch/05/eq/2': 'PEQ 1k09 -3.25 2.0' });
    expect(await big.apply(sw(false))).toEqual(refused(COPY.overStep('Band 2 gain')));
    expect(big.desk.writes()).toEqual([]);
  });

  it('replaces a big stored cut while switching on, because what is heard moves 2 dB', async () => {
    const rig = await armed(stored('-12.0'));
    expect(await rig.apply(sw(true), gain(-2, 2))).toEqual({ outcome: 'applied' });
    expect(addresses(rig)).toEqual(['/ch/05/eq/2/g', '/ch/05/eq/on']);
  });

  it('checks a stored change against the gain limits even while the EQ stays off', async () => {
    await checkEdge(['', stored('-12.0'), [gain(-6, 2)], [gain(-6.25, 2)], COPY.overBudget('Band 2 gain')]);
  });
});

describe('cut bands (§6)', () => {
  const CUT = { '/ch/05/eq/1': 'LCut 80.0 +0.00 2.0' };
  it('refuses to change an active cut band, or to switch the EQ while one is stored', async () => {
    for (const writes of [band1({ freqHz: 100 }), band1({ type: 'PEQ' }), [{ kind: 'eq-on', channel: CH, on: false } as const]]) {
      const rig = await armed(CUT);
      expect(await rig.apply(...writes)).toEqual(refused(COPY.cutBand(1)));
      expect(rig.desk.writes()).toEqual([]);
    }
    const off = await armed({ ...CUT, '/ch/05/eq': 'OFF' });
    expect(await off.apply({ kind: 'eq-on', channel: CH, on: true })).toEqual(refused(COPY.cutBand(1)));
    expect(off.desk.writes()).toEqual([]);
  });

  it('leaves the other bands free, and changes a stored cut band while the EQ stays off', async () => {
    const rig = await armed(CUT);
    expect(await rig.apply(gain(-3, 2))).toEqual({ outcome: 'applied' });
    const off = await armed({ ...CUT, '/ch/05/eq': 'OFF' });
    expect(await off.apply(...band1({ type: 'PEQ' }))).toEqual({ outcome: 'applied' });
  });

  it('never sets a band to a cut type, but revert restores one', async () => {
    const rig = await armed({ ...CUT, '/ch/05/eq': 'OFF' });
    for (const type of ['LCut', 'HCut'] as const) {
      expect(await rig.apply({ kind: 'eq-band', channel: CH, band: 2, set: { type } })).toEqual(refused(COPY.cutBand(2)));
    }
    expect(rig.desk.writes()).toEqual([]);
    expect(await rig.apply(...band1({ type: 'PEQ' }))).toEqual({ outcome: 'applied' });
    expect(await rig.writer.revertChannel({ channel: CH })).toEqual({ success: true, restored: 1, kept: [] });
    expect(rig.desk.text('/ch/05/eq/1')).toBe('LCut 80.0 +0.00 2.0');
  });
});

describe('halting (§11, §12)', () => {
  it('a mismatch disarms, keeps revert, and the wrong value counts as ours', async () => {
    const rig = await armed();
    rig.desk.onWrite = () => {
      rig.desk.set('/ch/05/eq/1', 'PEQ 202.3 -9.00 2.0');
      return false;
    };
    expect(await rig.apply(gain(-1))).toEqual({ outcome: 'unconfirmed', error: COPY.mismatch });
    expect(rig.writer.getArmState().arm).toBe('disarmed');
    expect(rig.desk.writes()).toHaveLength(1);
    rig.desk.onWrite = () => true;
    expect(rig.writer.canRevert({ channel: CH })).toBe(true);
    expect(await rig.writer.revertChannel({ channel: CH })).toEqual({ success: true, restored: 1, kept: [] });
    expect(rig.desk.text('/ch/05/eq/1')).toBe('PEQ 202.3 +0.00 2.0');
  });

  it.each([
    ['one grid step passes', '-1.25', { outcome: 'applied' }],
    ['two grid steps halt', '-1.50', { outcome: 'unconfirmed', error: COPY.mismatch }],
  ])('gain tolerance is 0.25 dB: %s', async (_name, shown, expected) => {
    const rig = await armed();
    rig.desk.onWrite = () => {
      rig.desk.set('/ch/05/eq/1', `PEQ 202.3 ${shown} 2.0`);
      return false;
    };
    expect(await rig.apply(gain(-1))).toEqual(expected);
  });

  it('no answer after the send disarms, resends nothing, and the attempt can be reverted', async () => {
    const rig = await armed();
    rig.desk.onWrite = () => {
      rig.desk.silent.add('/ch/05/eq/1');
      return true;
    };
    expect(await rig.apply(gain(-1))).toEqual({ outcome: 'unconfirmed', error: COPY.unanswered });
    expect(rig.writer.getArmState().arm).toBe('disarmed');
    expect(rig.desk.writes()).toHaveLength(1);
    expect(await rig.writer.revertSession()).toMatchObject({ success: false, error: COPY.revertStopped });
    rig.desk.onWrite = () => true;
    rig.desk.silent.clear();
    rig.writer.handleEvent({ type: 'link', online: false });
    rig.writer.handleEvent({ type: 'link', online: true });
    expect(rig.desk.writes()).toHaveLength(1);
    expect(await rig.writer.revertSession()).toEqual({ success: true, restored: 1, kept: [] });
    expect(rig.desk.text('/ch/05/eq/1')).toBe('PEQ 202.3 +0.00 2.0');
  });

  it('a read back that does not parse is no answer', async () => {
    const rig = await armed();
    rig.desk.onWrite = () => {
      rig.desk.set('/ch/05/eq/1', 'PEQ 202.3 ? 2.0');
      return false;
    };
    expect(await rig.apply(gain(-1))).toEqual({ outcome: 'unconfirmed', error: COPY.unanswered });
  });

  it.each([
    ['disarm', (r: Rig) => r.writer.disarm()],
    ['the link going offline', (r: Rig) => r.writer.handleEvent({ type: 'link', online: false })],
    ['the Labs setting going off', (r: Rig) => void (r.settings.virtualSoundcheckApplyEnabled = false)],
    ['a socket error', (r: Rig) => r.desk.failSocket(Object.assign(new Error('down'), { code: 'ENETDOWN' }))],
  ])('%s between two messages stops the rest, and still reads back', async (_name, interrupt) => {
    const rig = await armed();
    rig.desk.onWrite = () => {
      interrupt(rig);
      return true;
    };
    expect(await rig.apply(gain(-1), gain(-3, 2), gain(-1, 3))).toEqual({ outcome: 'unconfirmed', error: COPY.stoppedPartWay });
    expect(addresses(rig)).toEqual(['/ch/05/eq/1/g']);
    expect(rig.desk.sent.at(-1)).toMatchObject({ address: '/node', value: '/ch/05/eq/1' });
    expect(rig.writer.getArmState().arm).toBe('disarmed');
    // Only the message that went out is ours to revert.
    expect(await rig.writer.revertSession()).toEqual({ success: true, restored: 1, kept: [] });
  });

  it('consent revoked after a send stops the reads too', async () => {
    const rig = await armed();
    rig.desk.onWrite = () => {
      rig.settings.consoleNetworkConsentGranted = false;
      return true;
    };
    expect(await rig.apply(gain(-1), gain(-3, 2))).toEqual({ outcome: 'unconfirmed', error: COPY.unanswered });
    expect(rig.desk.sent.at(-1)).toMatchObject({ address: '/ch/05/eq/1/g' });
  });

  it('disarmed during the pre-read: nothing is sent and nothing is left to revert', async () => {
    const rig = await armed();
    rig.desk.onRead = () => rig.writer.disarm();
    expect(await rig.apply(gain(-1))).toEqual(refused(COPY.needsArm));
    expect(rig.desk.writes()).toEqual([]);
    expect(rig.writer.canRevert()).toBe(false);
  });

  it('a socket that will not open for the send refuses, disarms and leaves nothing to revert', async () => {
    const rig = await armed();
    const open = rig.session.createSocket;
    rig.held.session = {
      ...rig.session,
      createSocket: () => {
        if (rig.desk.sent.some((s) => s.value === '/dca/8')) throw new Error('closed');
        return open();
      },
    };
    expect(await rig.apply(gain(-1))).toEqual(refused(COPY.sendStopped));
    expect(rig.desk.writes()).toEqual([]);
    expect(rig.writer.getArmState().arm).toBe('disarmed');
    expect(rig.writer.canRevert()).toBe(false);
  });

  it('a socket that fails to bind refuses too', async () => {
    const rig = await armed();
    const open = rig.session.createSocket;
    rig.held.session = {
      ...rig.session,
      createSocket: () => {
        const socket = open();
        if (!rig.desk.sent.some((s) => s.value === '/dca/8')) return socket;
        let fail: (err: Error) => void = () => undefined;
        const on = ((_event: string, listener: (err: Error) => void) => void (fail = listener)) as ConsoleDiscoverySocket['on'];
        return { ...socket, on, bind: () => fail(new Error('EADDRNOTAVAIL')) };
      },
    };
    expect(await rig.apply(gain(-1))).toEqual(refused(COPY.sendStopped));
    expect(rig.desk.writes()).toEqual([]);
  });
});

describe('revert (§14)', () => {
  it('restores newest first, one setting at a time, with a read before and after each', async () => {
    const rig = await armed();
    await rig.apply(...hpf({ freqHz: 120 }));
    await rig.apply(gain(-1), gain(-3, 2));
    rig.desk.sent.length = 0;
    expect(await rig.writer.revertChannel({ channel: CH })).toEqual({ success: true, restored: 3, kept: [] });
    expect(addresses(rig)).toEqual(['/ch/05/eq/2/g', '/ch/05/eq/1/g', '/ch/05/preamp/hpf']);
    const names: Record<string, string> = { '/node': 'read', '/xinfo': 'identity' };
    const kinds = rig.desk.sent.slice(1).map((s) => names[s.address] ?? 'write');
    expect(kinds).toEqual(Array(3).fill(['read', 'identity', 'write', 'read']).flat());
    expect(rig.desk.text('/ch/05/eq/2')).toBe(OPEN_CHANNEL['/ch/05/eq/2']);
    expect(rig.desk.text('/ch/05/preamp')).toBe(OPEN_CHANNEL['/ch/05/preamp']);
    expect(rig.writer.canRevert()).toBe(false);
    expect(await rig.writer.revertSession()).toMatchObject({ success: false, error: COPY.nothingToRevert });
  });

  it('puts an EQ switch back to off before its stored bands, whichever step wrote last', async () => {
    const rig = await armed({ '/ch/05/eq': 'OFF', '/ch/05/eq/2': 'PEQ 1k09 +12.0 2.0' });
    expect(await rig.apply({ kind: 'eq-on', channel: CH, on: true }, gain(0, 2))).toEqual({ outcome: 'applied' });
    expect(await rig.apply(gain(-2, 2))).toEqual({ outcome: 'applied' });
    rig.desk.sent.length = 0;
    expect(await rig.writer.revertSession()).toMatchObject({ success: true, restored: 2 });
    expect(addresses(rig)).toEqual(['/ch/05/eq/on', '/ch/05/eq/2/g']);
  });

  it('goes back to the first baseline after several steps and a second arm (§15)', async () => {
    const rig = await armed();
    await rig.apply(gain(-3));
    await rig.arm();
    await rig.apply(gain(-5));
    await rig.writer.revertSession();
    expect(rig.desk.text('/ch/05/eq/1')).toBe('PEQ 202.3 +0.00 2.0');
  });

  it('needs consent only: a relock, the Labs setting, a mute and an offline link do not stop it', async () => {
    const rig = await armed();
    await rig.apply(gain(-3));
    rig.writer.handleEvent({ type: 'link', online: false });
    rig.settings.virtualSoundcheckApplyEnabled = false;
    rig.desk.set('/ch/05/mix', 'OFF -10.0 ON +0 OFF   -oo');
    expect(await rig.writer.revertChannel({ channel: CH })).toEqual({ success: true, restored: 1, kept: [] });
  });

  it('without consent or a session it sends nothing', async () => {
    const rig = await armed();
    await rig.apply(gain(-3));
    rig.desk.sent.length = 0;
    rig.settings.consoleNetworkConsentGranted = false;
    expect(await rig.writer.revertSession()).toMatchObject({ success: false, error: COPY.needsConsent });
    rig.settings.consoleNetworkConsentGranted = true;
    rig.held.session = null;
    expect(await rig.writer.revertSession()).toMatchObject({ success: false, error: COPY.needsSession });
    expect(rig.writer.canRevert()).toBe(false);
    expect(rig.desk.sent).toEqual([]);
  });

  it('the desk wins: a value the engineer changed stays and is listed', async () => {
    const rig = await armed();
    await rig.apply(gain(-3), gain(-3, 2), ...hpf({ freqHz: 120 }));
    rig.desk.set('/ch/05/eq/1', 'PEQ 202.3 -7.50 2.0');
    rig.desk.set('/ch/05/preamp', '+0.0 OFF ON 24 60');
    rig.desk.sent.length = 0;
    expect(await rig.writer.revertSession()).toEqual({
      success: true,
      restored: 1,
      kept: [
        { target: { channel: CH }, change: { parameter: 'hpf-freq', unit: 'Hz', deskValue: 60 } },
        { target: { channel: CH }, change: { parameter: 'eq-gain', band: 1, unit: 'dB', deskValue: -7.5 } },
      ],
    });
    expect(addresses(rig)).toEqual(['/ch/05/eq/2/g']);
    expect(rig.writer.canRevert()).toBe(false);
  });

  it('sends nothing for a value the engineer already put back', async () => {
    const rig = await armed();
    await rig.apply(gain(-3));
    rig.desk.set('/ch/05/eq/1', OPEN_CHANNEL['/ch/05/eq/1']);
    rig.desk.sent.length = 0;
    expect(await rig.writer.revertSession()).toEqual({ success: true, restored: 1, kept: [] });
    expect(rig.desk.writes()).toEqual([]);
  });

  it('takes a desk change seen by a pre-read as the new baseline (§10)', async () => {
    const rig = await armed();
    rig.desk.set('/ch/05/eq/1', 'PEQ 202.3 -4.00 2.0');
    expect(await rig.apply(gain(-6))).toEqual({ outcome: 'applied' });
    rig.desk.set('/ch/05/eq/1', 'PEQ 202.3 -1.00 2.0');
    expect(await rig.apply(gain(1))).toEqual({ outcome: 'applied' });
    expect(await rig.writer.revertSession()).toMatchObject({ success: true, restored: 1 });
    expect(rig.desk.text('/ch/05/eq/1')).toBe('PEQ 202.3 -1.00 2.0');
  });

  it('a lost second write leaves the first one ours', async () => {
    const rig = await armed();
    await rig.apply(gain(-3));
    rig.desk.onWrite = () => false;
    expect(await rig.apply(gain(-5))).toEqual({ outcome: 'unconfirmed', error: COPY.mismatch });
    rig.desk.onWrite = () => true;
    expect(await rig.writer.revertSession()).toEqual({ success: true, restored: 1, kept: [] });
    expect(rig.desk.text('/ch/05/eq/1')).toBe('PEQ 202.3 +0.00 2.0');
  });

  it('never writes to a different console', async () => {
    const rig = await armed();
    await rig.apply(gain(-3));
    rig.desk.sent.length = 0;
    rig.desk.identity = ['192.168.1.77', 'Monitors', 'X32', '4.06'];
    expect(await rig.writer.revertSession()).toMatchObject({ success: false, error: COPY.revertOtherConsole });
    rig.held.session = { ...rig.session, ip: '192.168.1.78' };
    expect(await rig.writer.revertSession()).toMatchObject({ success: false, error: COPY.nothingToRevert });
    expect(rig.desk.writes()).toEqual([]);
  });

  it('stops when a different console takes over the IP part way, and keeps the rest for the first one', async () => {
    const rig = await armed();
    await rig.apply(gain(-3), gain(-3, 2));
    rig.desk.sent.length = 0;
    const first = rig.desk.identity;
    rig.desk.onWrite = () => {
      rig.desk.identity = ['192.168.1.77', 'Monitors', 'X32', '4.06'];
      return true;
    };
    // The other console holds its own value, which must not become our baseline.
    rig.desk.onRead = (path) => path === '/ch/05/eq/1' && rig.desk.set(path, 'PEQ 202.3 -9.00 2.0');
    expect(await rig.writer.revertSession()).toEqual({ success: false, error: COPY.revertOtherConsole, restored: 1, kept: [] });
    expect(addresses(rig)).toEqual(['/ch/05/eq/2/g']);
    expect(rig.deps.logWarn).toHaveBeenCalledWith(expect.stringContaining(IP));

    rig.desk.identity = first;
    rig.desk.onWrite = () => true;
    rig.desk.onRead = () => undefined;
    rig.desk.set('/ch/05/eq/1', 'PEQ 202.3 -3.00 2.0');
    expect(await rig.writer.revertSession()).toEqual({ success: true, restored: 1, kept: [] });
    expect(rig.desk.text('/ch/05/eq/1')).toBe('PEQ 202.3 +0.00 2.0');
  });

  it('a console change during a pre-read leaves the ledger alone', async () => {
    const rig = await armed();
    await rig.apply(gain(-3));
    rig.desk.onRead = (path) => {
      if (path !== '/ch/05/eq/1') return;
      rig.desk.set(path, 'PEQ 202.3 -9.00 2.0');
      rig.writer.handleEvent({ type: 'console-changed' });
    };
    expect(await rig.apply(gain(-4))).toEqual(refused(COPY.needsArm));
    rig.desk.onRead = () => undefined;
    rig.desk.set('/ch/05/eq/1', 'PEQ 202.3 -3.00 2.0');
    expect(await rig.writer.revertSession()).toEqual({ success: true, restored: 1, kept: [] });
    expect(rig.desk.text('/ch/05/eq/1')).toBe('PEQ 202.3 +0.00 2.0');
  });

  it('does not switch an EQ back on while one of its bands is still wrong', async () => {
    const rig = await armed();
    await rig.apply({ kind: 'eq-on', channel: CH, on: false });
    await rig.apply(gain(-6));
    rig.desk.sent.length = 0;
    rig.desk.onWrite = (address) => address !== '/ch/05/eq/1/g';
    expect(await rig.writer.revertSession()).toEqual({ success: false, error: COPY.revertMismatch, restored: 0, kept: [] });
    expect(addresses(rig)).toEqual(['/ch/05/eq/1/g']);
    rig.desk.onWrite = () => true;
    expect(await rig.writer.revertSession()).toEqual({ success: true, restored: 2, kept: [] });
    expect(addresses(rig)).toEqual(['/ch/05/eq/1/g', '/ch/05/eq/1/g', '/ch/05/eq/on']);
  });

  it('a mismatch disarms and keeps that setting, and the other settings still go back', async () => {
    const rig = await armed();
    await rig.apply(gain(-3), gain(-4, 2));
    rig.desk.onWrite = (address) => address !== '/ch/05/eq/2/g';
    expect(await rig.writer.revertSession()).toEqual({ success: false, error: COPY.revertMismatch, restored: 1, kept: [] });
    expect(rig.writer.getArmState().arm).toBe('disarmed');
    rig.desk.onWrite = () => true;
    expect(await rig.writer.revertSession()).toEqual({ success: true, restored: 1, kept: [] });
  });

  it('stops when a switch does not go back, so stored bands stay unheard', async () => {
    const rig = await armed({ '/ch/05/eq': 'OFF', '/ch/05/eq/2': 'PEQ 1k09 +12.0 2.0' });
    await rig.apply({ kind: 'eq-on', channel: CH, on: true }, gain(0, 2));
    rig.desk.sent.length = 0;
    rig.desk.onWrite = () => false;
    expect(await rig.writer.revertSession()).toMatchObject({ success: false, error: COPY.revertMismatch, restored: 0 });
    expect(addresses(rig)).toEqual(['/ch/05/eq/on']);
  });

  it.each([
    ['consent is revoked', (r: Rig) => void (r.settings.consoleNetworkConsentGranted = false), COPY.needsConsent],
    ['the session ends', (r: Rig) => void (r.held.session = null), COPY.needsSession],
  ])('stops before the send when %s', async (_name, close, error) => {
    const rig = await armed();
    await rig.apply(gain(-3));
    rig.desk.sent.length = 0;
    rig.desk.onRead = () => close(rig);
    expect(await rig.writer.revertSession()).toMatchObject({ success: false, error });
    expect(rig.desk.writes()).toEqual([]);
  });

  it('stops when a line does not read, and keeps the rest revertible', async () => {
    const rig = await armed();
    await rig.apply(gain(-3), gain(-3, 2));
    rig.desk.set('/ch/05/eq/2', 'PEQ 1k09 ? 2.0');
    rig.desk.sent.length = 0;
    expect(await rig.writer.revertSession()).toMatchObject({ success: false, error: COPY.revertStopped });
    expect(rig.desk.writes()).toEqual([]);
    expect(rig.writer.canRevert({ channel: CH })).toBe(true);
    expect(rig.writer.canRevert({ channel: 6 })).toBe(false);
    expect(rig.writer.canRevert({ fxReturn: 1 })).toBe(false);
  });
});

// The kinds that wait for a desk run cannot be sent by the shipped module, so
// this block widens the reachable set in a copy that exists only here. It keeps
// their clamps, preconditions, tolerances and revert proven until each one joins.
describe('kinds that wait for their desk run, with the set widened in this test only', () => {
  let wide: typeof launch;
  beforeAll(async () => {
    vi.resetModules();
    vi.doMock('../console-loader', async (importActual) => {
      const actual = await importActual<typeof import('../console-loader')>();
      const real = actual.loadConsoleModule();
      return {
        ...actual,
        loadConsoleModule: () => ({
          ...real,
          SOUNDCHECK_REACHABLE_KINDS: ['eq-band', 'eq-on', 'hpf', 'gate', 'compressor', 'fader', 'fx-send', 'fx-return'],
          encodeSoundcheckWriteMessage: (m: Parameters<typeof real.encodeSoundcheckWriteMessage>[0]) => {
            assertWithinSoundcheckCeiling(m);
            return encodeOscBytes(m);
          },
        }),
      };
    });
    wide = await import('./console-soundcheck-write');
  });
  afterAll(() => {
    vi.doUnmock('../console-loader');
    vi.resetModules();
  });

  type GateSet = Extract<SoundcheckWrite, { kind: 'gate' }>['set'];
  type CompSet = Extract<SoundcheckWrite, { kind: 'compressor' }>['set'];
  const gate = (set: GateSet): SoundcheckWrite[] => [{ kind: 'gate', channel: CH, set }];
  const comp = (set: CompSet): SoundcheckWrite[] => [{ kind: 'compressor', channel: CH, set }];
  const fader = (levelDb: number): SoundcheckWrite[] => [{ kind: 'fader', channel: CH, levelDb }];
  const send = (levelDb: number, bus = 13): SoundcheckWrite[] => [{ kind: 'fx-send', channel: CH, bus, levelDb }];
  const fxReturn = (levelDb: number): SoundcheckWrite[] => [{ kind: 'fx-return', fxReturn: 1, levelDb }];
  const gateLine = (thr: string, range: string) => ({ '/ch/05/gate': `ON GATE ${thr} ${range} 10 50.2  258 0` });
  const compLine = (thr: string, ratio: string, makeup: string) => ({ '/ch/05/dyn': `ON COMP PEAK LOG ${thr} ${ratio} 1 ${makeup} 10 10.0  151 POST 0 100 OFF` });
  const step = COPY.overStep;
  const budget = COPY.overBudget;

  const EDGES: Edge[] = [
    ['gate threshold 6 dB up', {}, gate({ thresholdDb: -34 }), gate({ thresholdDb: -33.5 }), step('Gate threshold')],
    ['gate threshold 6 dB down', {}, gate({ thresholdDb: -46 }), gate({ thresholdDb: -46.5 }), step('Gate threshold')],
    ['gate threshold floor -80 dB', gateLine('-76.0', '20.0'), gate({ thresholdDb: -80 }), gate({ thresholdDb: -80.5 }), budget('Gate threshold')],
    ['gate threshold ceiling 0 dB', gateLine('-4.0', '20.0'), gate({ thresholdDb: 0 }), gate({ thresholdDb: 0.5 }), budget('Gate threshold')],
    ['gate range 6 dB', {}, gate({ rangeDb: 26 }), gate({ rangeDb: 27 }), step('Gate range')],
    ['gate range floor 3 dB', gateLine('-40.0', '6.0'), gate({ rangeDb: 3 }), gate({ rangeDb: 2 }), budget('Gate range')],
    ['gate range ceiling 60 dB', gateLine('-40.0', '57.0'), gate({ rangeDb: 60 }), gate({ rangeDb: 61 }), budget('Gate range')],
    ['gate attack times 2', {}, gate({ attackMs: 20 }), gate({ attackMs: 21 }), step('Gate attack')],
    ['gate attack divided by 2', {}, gate({ attackMs: 5 }), gate({ attackMs: 4 }), step('Gate attack')],
    ['gate hold times 2', {}, gate({ holdMs: 100 }), gate({ holdMs: 101 }), step('Gate hold')],
    ['gate release divided by 2', {}, gate({ releaseMs: 129 }), gate({ releaseMs: 128 }), step('Gate release')],
    ['compressor threshold 3 dB down', {}, comp({ thresholdDb: -26 }), comp({ thresholdDb: -26.5 }), step('Compressor threshold')],
    ['compressor threshold 3 dB up', {}, comp({ thresholdDb: -20 }), comp({ thresholdDb: -19.5 }), step('Compressor threshold')],
    ['compressor ratio one index up', {}, comp({ ratio: '4.0' }), comp({ ratio: '5.0' }), step('Compressor ratio')],
    ['compressor ratio one index down', {}, comp({ ratio: '2.5' }), comp({ ratio: '2.0' }), step('Compressor ratio')],
    ['compressor makeup 3 dB', {}, comp({ makeupDb: 6 }), comp({ makeupDb: 6.5 }), step('Compressor makeup')],
    ['compressor makeup floor 0 dB', {}, comp({ makeupDb: 0 }), comp({ makeupDb: -0.5 }), budget('Compressor makeup')],
    ['compressor makeup ceiling 12 dB', compLine('-23.0', '3.0', '10.0'), comp({ makeupDb: 12 }), comp({ makeupDb: 12.5 }), budget('Compressor makeup')],
    ['compressor attack times 2', {}, comp({ attackMs: 20 }), comp({ attackMs: 21 }), step('Compressor attack')],
    ['compressor hold divided by 2', {}, comp({ holdMs: 5 }), comp({ holdMs: 4.9 }), step('Compressor hold')],
    ['compressor release times 2', {}, comp({ releaseMs: 302 }), comp({ releaseMs: 303 }), step('Compressor release')],
    ['fader 3 dB up', {}, fader(-7), fader(-6.9), step('Fader')],
    ['fader 3 dB down', {}, fader(-13), fader(-13.1), step('Fader')],
    ['fader ceiling +10 dB', { '/ch/05/mix': 'ON +8.0 ON +0 OFF   -oo' }, fader(10), fader(10.1), budget('Fader')],
    ['send 3 dB', {}, send(-7), send(-6.5), step('Bus 13 send')],
    ['send ceiling 0 dB', { '/ch/05/mix/13': 'ON -2.0 +0 POST 0' }, send(0), send(0.5), budget('Bus 13 send')],
    ['FX return 3 dB', {}, fxReturn(-4), fxReturn(-3.9), step('FX return level')],
    ['FX return ceiling 0 dB', { '/fxrtn/01/mix': 'ON -2.0 ON -100 OFF   -oo' }, fxReturn(0), fxReturn(0.1), budget('FX return level')],
  ];
  it.each(EDGES)('%s', async (...edge) => checkEdge(edge, wide));

  it.each([
    ['fader', 6, fader, -10, '/ch/05/mix/fader'],
    ['send', 6, send, -10, '/ch/05/mix/13/level'],
    ['FX return', 6, fxReturn, -7, '/fxrtn/01/mix/fader'],
    ['compressor threshold', 12, (db: number) => comp({ thresholdDb: db }), -23, '/ch/05/dyn/thr'],
  ])('%s stays within %d dB of the baseline over a whole session', async (_name, limit, at, from, address) => {
    const rig = await armed({}, wide);
    // 2.5 dB at a time, so grid rounding never makes a step longer than 3 dB.
    for (const moved of [2.5, 5, 7.5, 10, limit].filter((m) => m <= limit)) expect(await rig.apply(...at(from - moved))).toEqual({ outcome: 'applied' });
    const before = rig.desk.writes().length;
    expect(await rig.apply(...at(from - limit - 0.5))).toMatchObject({ outcome: 'refused', error: expect.stringContaining('session') });
    expect(rig.desk.writes()).toHaveLength(before);
    expect(new Set(addresses(rig))).toEqual(new Set([address]));
    expect(await rig.writer.revertSession()).toMatchObject({ success: true, restored: 1 });
  });

  it('never moves a level to -oo', async () => {
    const rig = await armed({}, wide);
    for (const writes of [fader(-Infinity), send(-Infinity), fxReturn(-Infinity)]) expect(await rig.apply(...writes)).toEqual(refused(COPY.staleStep));
    expect(rig.desk.writes()).toEqual([]);
  });

  it.each([
    ['a compressor on an expander', { '/ch/05/dyn': 'ON EXP PEAK LOG -23.0 3.0 1 3.00 10 10.0  151 POST 0 100 OFF' }, comp({ on: false }), COPY.compressorMode],
    ['a ducking gate', { '/ch/05/gate': 'ON DUCK -40.0 20.0 10 50.2  258 0' }, gate({ on: false }), COPY.gateMode],
    ['a monitor bus', {}, send(-9, 1), COPY.sendBus(1)],
    ['a send that is off', { '/ch/05/mix/13': 'OFF -10.0 +0 POST 0' }, send(-9), COPY.sendOff(13)],
    ['a send at -oo', { '/ch/05/mix/13': 'ON   -oo +0 POST 0' }, send(-9), COPY.sendOff(13)],
    ['an FX return that is off', { '/fxrtn/01/mix': 'OFF  -7.0 ON -100 OFF   -oo' }, fxReturn(-6), COPY.stripOff('FX return 1')],
    ['an FX return at -oo', { '/fxrtn/01/mix': 'ON   -oo ON -100 OFF   -oo' }, fxReturn(-6), COPY.faderDown('FX return 1')],
    ['an FX return in an active mute group', { '/config/mute': 'ON OFF OFF OFF OFF OFF' }, fxReturn(-6), COPY.muteGroup('FX return 1')],
    ['an FX return under a muted DCA', { '/dca/1': 'OFF   0.0' }, fxReturn(-6), COPY.dca('FX return 1')],
  ])('refuses %s (§6, §9)', async (_name, desk, writes, error) => {
    const rig = await armed(desk, wide);
    expect(await rig.apply(...writes)).toEqual(refused(error));
    expect(rig.desk.writes()).toEqual([]);
  });

  it('refuses when an FX return line does not read', async () => {
    const rig = await armed({}, wide);
    rig.desk.set('/fxrtn/01/grp', 'garbled');
    expect(await rig.apply(...fxReturn(-6))).toEqual(refused(COPY.unreadable));
    expect(rig.desk.writes()).toEqual([]);
  });

  it.each([
    ['threshold within 0.25 dB', comp({ thresholdDb: -22 }), compLine('-22.2', '3.0', '3.00'), true],
    ['threshold past 0.25 dB', comp({ thresholdDb: -22 }), compLine('-22.5', '3.0', '3.00'), false],
    ['ratio exactly', comp({ ratio: '2.5' }), compLine('-23.0', '2.5', '3.00'), true],
    ['ratio one off', comp({ ratio: '2.5' }), compLine('-23.0', '3.0', '3.00'), false],
    ['makeup within half a grid step', comp({ makeupDb: 4 }), compLine('-23.0', '3.0', '4.25'), true],
    ['makeup past half a grid step', comp({ makeupDb: 4 }), compLine('-23.0', '3.0', '4.50'), false],
    ['range at the top of its grid', gate({ rangeDb: 60 }), gateLine('-40.0', '59.5'), true],
    ['fader within 0.1 dB', fader(-9), { '/ch/05/mix': 'ON -9.1 ON +0 OFF   -oo' }, true],
    ['fader past 0.1 dB', fader(-9), { '/ch/05/mix': 'ON -9.3 ON +0 OFF   -oo' }, false],
  ])('read back tolerance (§12): %s', async (_name, writes, shown, passes) => {
    const rig = await armed(gateLine('-40.0', '57.0'), wide);
    rig.desk.onWrite = () => {
      for (const [path, rest] of Object.entries(shown)) rig.desk.set(path, rest);
      return false;
    };
    expect(await rig.apply(...writes)).toEqual(passes ? { outcome: 'applied' } : { outcome: 'unconfirmed', error: COPY.mismatch });
  });

  it('lists the bus of a send the engineer changed', async () => {
    const rig = await armed({}, wide);
    await rig.apply(...send(-9));
    rig.desk.set('/ch/05/mix/13', 'ON   -oo +0 POST 0');
    expect(await rig.writer.revertSession()).toMatchObject({
      success: true,
      kept: [{ target: { channel: CH }, change: { parameter: 'fx-send-level', bus: 13, unit: 'dB', deskValue: -Infinity } }],
    });
  });

  it('applies and reverts a whole gate and compressor step', async () => {
    const rig = await armed({}, wide);
    const before = [rig.desk.text('/ch/05/gate'), rig.desk.text('/ch/05/dyn')];
    expect(await rig.apply(...gate({ on: false, thresholdDb: -38, holdMs: 70 }), ...comp({ ratio: '4.0', releaseMs: 200, makeupDb: 4 }))).toEqual({ outcome: 'applied' });
    expect(addresses(rig)[0]).toBe('/ch/05/gate/on');
    expect(await rig.writer.revertChannel({ channel: CH })).toEqual({ success: true, restored: 6, kept: [] });
    expect([rig.desk.text('/ch/05/gate'), rig.desk.text('/ch/05/dyn')]).toEqual(before);
  });
});

describe('an encoder refusal sends nothing of the step (§11.5)', () => {
  it('encodes every message before the first send', async () => {
    vi.resetModules();
    vi.doMock('../console-loader', async (importActual) => {
      const actual = await importActual<typeof import('../console-loader')>();
      const real = actual.loadConsoleModule();
      return {
        ...actual,
        loadConsoleModule: () => ({
          ...real,
          encodeSoundcheckWriteMessage: (m: Parameters<typeof real.encodeSoundcheckWriteMessage>[0]) => {
            if (m.address === '/ch/05/eq/3/g') throw new real.OscError('refused');
            return real.encodeSoundcheckWriteMessage(m);
          },
        }),
      };
    });
    const strict = await import('./console-soundcheck-write');
    vi.doUnmock('../console-loader');
    vi.resetModules();
    const rig = await armed({}, strict);
    expect(await rig.apply(gain(-1), gain(-3, 2), gain(-1, 3))).toEqual(refused(COPY.staleStep));
    expect(rig.desk.writes()).toEqual([]);
    expect(rig.writer.canRevert()).toBe(false);
  });
});

describe('copy', () => {
  const texts = Object.values(COPY).map((c) => (typeof c === 'function' ? (c as (x: unknown) => string)(1) : c));
  it('is plain sentences without a hyphen or dash, and never says agent', () => {
    for (const text of texts) {
      expect(text).not.toMatch(/[-\u2010-\u2015\u2212]|\bagent\b/i);
      expect(text).toMatch(/\.$/);
    }
  });
});

describe('the read encoder', () => {
  it('still refuses what this writer sends', async () => {
    const rig = await armed();
    await rig.apply(gain(-1));
    for (const { address, value } of rig.desk.writes()) {
      expect(() => encodeOscMessage({ address, args: [{ type: 'f', value: value as number }] })).toThrow();
    }
  });
});
