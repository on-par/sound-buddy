// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, vi } from 'vitest';
import type { OscMessage } from '@sound-buddy/console/dist-cjs/index.js';
import { loadConsoleModule } from '../console-loader';
import {
  createVocalEqConsoleWriter,
  channelEqReadPaths,
  parseChannelEqSnapshot,
  validateApplyRequest,
  validateUndoRequest,
  planVocalEqApply,
  readbackMismatches,
  writeGateError,
  sendEqWriteMessages,
  MAX_BAND_GAIN_CHANGE_DB,
  READBACK_SETTLE_MS,
  WRITE_NEEDS_CONSENT_ERROR,
  WRITE_NEEDS_OPT_IN_ERROR,
  WRITE_BUSY_ERROR,
  type ChannelEqSnapshot,
  type ConsoleEqWriteDeps,
  type EqWriteSocket,
} from './console-eq-write';
import type { VocalEqApplyRequest } from './api';

const { oscToEqFreqHz, oscToEqGainDb, oscToEqQ, oscToHpfHz, EQ_BAND_TYPE_ENUM, HPF_SLOPE_ENUM, decodeOscMessage } =
  loadConsoleModule();

const IP = '192.168.1.50';
const ON = { consoleNetworkConsentGranted: true, vocalAutoEqConsoleWriteEnabled: true };
const isValidIp = (ip: unknown): ip is string => ip === IP || ip === '192.168.1.51';

// ── A fake M32 ───────────────────────────────────────────────────────────────
// Holds a channel's EQ in engineering units, renders the console's /node text,
// and applies the OSC writes Sound Buddy sends (decoding the raw floats with
// the package's forward scalings, like the console does).

type Band = { type: string; freqHz: number; gainDb: number; q: number };
interface FakeChannel {
  on: boolean;
  eqOn: boolean;
  hpf: { on: boolean; slope: number; freqHz: number };
  bands: Band[];
}

const TOKENS = Object.entries(EQ_BAND_TYPE_ENUM as Record<string, number>);
const SLOPES = Object.entries(HPF_SLOPE_ENUM as Record<string, number>);

function freqText(hz: number): string {
  return hz < 1000 ? hz.toFixed(1) : (hz / 1000).toFixed(2).replace('.', 'k');
}
function signed(db: number): string {
  return `${db < 0 ? '-' : '+'}${Math.abs(db).toFixed(2)}`;
}

function channelOf(over: Partial<FakeChannel> = {}): FakeChannel {
  return {
    on: true,
    eqOn: true,
    hpf: { on: true, slope: 24, freqHz: 80 },
    bands: [
      { type: 'PEQ', freqHz: 200, gainDb: -2, q: 2 },
      { type: 'PEQ', freqHz: 1000, gainDb: 0, q: 2 },
      { type: 'PEQ', freqHz: 3000, gainDb: 1, q: 2 },
      { type: 'HShv', freqHz: 10000, gainDb: 2, q: 0.7 },
    ],
    ...over,
  };
}

function fakeConsole(initial: Record<number, FakeChannel>) {
  const channels = structuredClone(initial);
  const pad = (n: number) => String(n).padStart(2, '0');
  const sent: OscMessage[] = [];
  return {
    channels,
    sent,
    line(path: string): string {
      const m = /^\/ch\/(\d\d)\/(mix|preamp|eq)(?:\/(\d))?$/.exec(path);
      if (!m) throw new Error(`fake console: unexpected read ${path}`);
      const n = Number(m[1]);
      const ch = channels[n];
      const base = `/ch/${pad(n)}`;
      if (m[2] === 'mix') return `${base}/mix ${ch.on ? 'ON' : 'OFF'} -10.0 OFF +0 OFF -oo`;
      if (m[2] === 'preamp') return `${base}/preamp +0.0 OFF ${ch.hpf.on ? 'ON' : 'OFF'} ${ch.hpf.slope} ${Math.round(ch.hpf.freqHz)}`;
      if (!m[3]) return `${base}/eq ${ch.eqOn ? 'ON' : 'OFF'}`;
      const b = ch.bands[Number(m[3]) - 1];
      return `${base}/eq/${m[3]} ${b.type} ${freqText(b.freqHz)} ${signed(b.gainDb)} ${b.q.toFixed(1)}`;
    },
    apply(message: OscMessage) {
      sent.push(message);
      const m = /^\/ch\/(\d\d)\/(?:eq\/(\d)\/(type|f|g|q)|eq\/(on)|preamp\/(hpon|hpf|hpslope))$/.exec(message.address)!;
      const ch = channels[Number(m[1])];
      const v = message.args[0].value as number;
      if (m[2]) {
        const b = ch.bands[Number(m[2]) - 1];
        if (m[3] === 'type') b.type = TOKENS.find(([, i]) => i === v)![0];
        if (m[3] === 'f') b.freqHz = oscToEqFreqHz(v);
        if (m[3] === 'g') b.gainDb = oscToEqGainDb(v);
        if (m[3] === 'q') b.q = oscToEqQ(v);
      } else if (m[4]) ch.eqOn = v === 1;
      else if (m[5] === 'hpon') ch.hpf.on = v === 1;
      else if (m[5] === 'hpf') ch.hpf.freqHz = oscToHpfHz(v);
      else ch.hpf.slope = Number(SLOPES.find(([, i]) => i === v)![0]);
    },
  };
}

function depsFor(desk: ReturnType<typeof fakeConsole>, over: Partial<ConsoleEqWriteDeps> = {}): ConsoleEqWriteDeps {
  return {
    readLine: vi.fn(async (_ip: string, path: string) => desk.line(path)),
    send: vi.fn(async (_ip: string, messages: OscMessage[]) => messages.forEach((m) => desk.apply(m))),
    sleep: vi.fn(async () => {}),
    log: vi.fn(),
    isValidIp,
    ...over,
  };
}

const request = (over: Partial<VocalEqApplyRequest> = {}): VocalEqApplyRequest => ({
  ip: IP,
  channel: 3,
  hpf: { freqHz: 100, slope: 18 },
  bands: [
    { type: 'peq', freqHz: 3150, gainDb: -3, q: 2 },
    { type: 'peq', freqHz: 250, gainDb: -2.5, q: 1.4 },
  ],
  ...over,
});

// ── Pure pieces ──────────────────────────────────────────────────────────────

describe('writeGateError', () => {
  it('needs console access and the separate Labs opt-in, both explicitly true', () => {
    expect(writeGateError(ON)).toBeNull();
    expect(writeGateError({ ...ON, consoleNetworkConsentGranted: false })).toBe(WRITE_NEEDS_CONSENT_ERROR);
    expect(writeGateError({ ...ON, vocalAutoEqConsoleWriteEnabled: false })).toBe(WRITE_NEEDS_OPT_IN_ERROR);
    expect(writeGateError({} as typeof ON)).toBe(WRITE_NEEDS_CONSENT_ERROR);
    expect(WRITE_NEEDS_OPT_IN_ERROR).toMatch(/Settings ▸ Labs/);
  });
});

describe('validateApplyRequest — main never trusts the renderer', () => {
  it('accepts a coach result and copies only the known fields', () => {
    const raw = { ...request(), extra: 'x', bands: [{ type: 'peq', freqHz: 3150, gainDb: -3, q: 2, reason: 'resonance' }] };
    expect(validateApplyRequest(raw, isValidIp)).toEqual({
      ok: true,
      request: { ip: IP, channel: 3, hpf: { freqHz: 100, slope: 18 }, bands: [{ type: 'peq', freqHz: 3150, gainDb: -3, q: 2 }] },
    });
    expect(validateApplyRequest(request({ bands: [] }), isValidIp).ok).toBe(true);
  });

  it.each([
    ['not an object', null, /Learn the vocal again/],
    ['a bad ip', { ...request(), ip: '8.8.8.8' }, /console IP/],
    ['channel 0', { ...request(), channel: 0 }, /channel 1 to 32/],
    ['channel 33', { ...request(), channel: 33 }, /channel 1 to 32/],
    ['a fractional channel', { ...request(), channel: 2.5 }, /channel 1 to 32/],
    ['no hpf', { ...request(), hpf: null }, /high-pass/],
    ['HPF below 20 Hz', request({ hpf: { freqHz: 10, slope: 18 } }), /high-pass/],
    ['HPF above 400 Hz', request({ hpf: { freqHz: 500, slope: 18 } }), /high-pass/],
    ['an unknown slope', { ...request(), hpf: { freqHz: 100, slope: 6 } }, /high-pass/],
    ['bands not a list', { ...request(), bands: 'x' }, /bands/],
    ['five bands', { ...request(), bands: Array(5).fill(request().bands[0]) }, /at most 4/],
    ['a shelf band', { ...request(), bands: [{ ...request().bands[0], type: 'highShelf' }] }, /bell/],
    ['a band that is not an object', { ...request(), bands: [7] }, /bell/],
    ['a boost over +3 dB', request({ bands: [{ type: 'peq', freqHz: 1000, gainDb: 3.5, q: 2 }] }), /−6 to \+3 dB/],
    ['a cut past −6 dB', request({ bands: [{ type: 'peq', freqHz: 1000, gainDb: -6.5, q: 2 }] }), /−6 to \+3 dB/],
    ['NaN gain', request({ bands: [{ type: 'peq', freqHz: 1000, gainDb: Number.NaN, q: 2 }] }), /−6 to \+3 dB/],
    ['Q below 0.7', request({ bands: [{ type: 'peq', freqHz: 1000, gainDb: -1, q: 0.5 }] }), /Q 0.7 to 4/],
    ['Q above 4', request({ bands: [{ type: 'peq', freqHz: 1000, gainDb: -1, q: 5 }] }), /Q 0.7 to 4/],
    ['a band under 20 Hz', request({ bands: [{ type: 'peq', freqHz: 10, gainDb: -1, q: 2 }] }), /20 Hz to 20 kHz/],
    ['a band over 20 kHz', request({ bands: [{ type: 'peq', freqHz: 25000, gainDb: -1, q: 2 }] }), /20 Hz to 20 kHz/],
  ])('refuses %s with an actionable error', (_label, raw, message) => {
    const result = validateApplyRequest(raw, isValidIp);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(message);
  });
});

describe('validateUndoRequest', () => {
  it('takes only ip and channel', () => {
    expect(validateUndoRequest({ ip: IP, channel: 7, bands: [{}] }, isValidIp)).toEqual({ ok: true, request: { ip: IP, channel: 7 } });
  });
  it.each([
    [undefined, /Learn the vocal again/],
    [{ ip: 'nope', channel: 1 }, /console IP/],
    [{ ip: IP, channel: 40 }, /channel 1 to 32/],
  ])('refuses %j', (raw, message) => {
    const result = validateUndoRequest(raw, isValidIp);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(message);
  });
});

describe('channelEqReadPaths + parseChannelEqSnapshot', () => {
  const desk = fakeConsole({ 3: channelOf({ on: false }) });

  it('reads mix (for mute), preamp (HPF), the EQ switch and the four bands', () => {
    expect(channelEqReadPaths(3)).toEqual(['/ch/03/mix', '/ch/03/preamp', '/ch/03/eq', '/ch/03/eq/1', '/ch/03/eq/2', '/ch/03/eq/3', '/ch/03/eq/4']);
  });

  it('parses the console text into a snapshot, any band type included', () => {
    const snap = parseChannelEqSnapshot(3, channelEqReadPaths(3).map((p) => desk.line(p)));
    expect(snap).toEqual({
      muted: true,
      eqOn: true,
      hpf: { on: true, slope: 24, freqHz: 80 },
      bands: [
        { type: 'PEQ', freqHz: 200, gainDb: -2, q: 2 },
        { type: 'PEQ', freqHz: 1000, gainDb: 0, q: 2 },
        { type: 'PEQ', freqHz: 3000, gainDb: 1, q: 2 },
        { type: 'HShv', freqHz: 10000, gainDb: 2, q: 0.7 },
      ],
    });
  });

  it.each([
    ['a missing line', (l: string[]) => l.slice(0, 6)],
    ['another channel’s line', (l: string[]) => [l[0].replace('/ch/03', '/ch/04'), ...l.slice(1)]],
    ['an unparsable band line', (l: string[]) => [...l.slice(0, 3), '/ch/03/eq/1 garbage', ...l.slice(4)]],
    ['an unknown band type', (l: string[]) => [...l.slice(0, 3), l[3].replace('PEQ', 'XYZ'), ...l.slice(4)]],
    ['an unparsable band frequency', (l: string[]) => [...l.slice(0, 3), l[3].replace('200.0', '2x0'), ...l.slice(4)]],
    ['an unknown HPF slope', (l: string[]) => [l[0], l[1].replace(' 24 ', ' 6 '), ...l.slice(2)]],
    ['no mix line', (l: string[]) => ['/ch/03/config "Vox" 1 RD 1', ...l.slice(1)]],
  ])('refuses %s', (_label, mangle) => {
    const lines = channelEqReadPaths(3).map((p) => desk.line(p));
    expect(typeof parseChannelEqSnapshot(3, mangle(lines))).toBe('string');
  });
});

const snapshot = (over: Partial<ChannelEqSnapshot> = {}): ChannelEqSnapshot => ({
  muted: false,
  eqOn: true,
  hpf: { on: true, slope: 24, freqHz: 80 },
  bands: [
    { type: 'PEQ', freqHz: 200, gainDb: -2, q: 2 },
    { type: 'PEQ', freqHz: 1000, gainDb: 0, q: 2 },
    { type: 'PEQ', freqHz: 3000, gainDb: 1, q: 2 },
    { type: 'HShv', freqHz: 10000, gainDb: 2, q: 0.7 },
  ],
  ...over,
});

describe('planVocalEqApply', () => {
  it('sets the HPF, the coach bands in bands 1..n, flattens the rest as bells, and turns EQ on', () => {
    const plan = planVocalEqApply(snapshot(), request());
    expect(plan).toEqual({
      ok: true,
      eq: {
        on: true,
        hpf: { on: true, freqHz: 100, slope: 18 },
        bands: [
          { type: 'PEQ', freqHz: 3150, gainDb: -3, q: 2 },
          { type: 'PEQ', freqHz: 250, gainDb: -2.5, q: 1.4 },
          { type: 'PEQ', freqHz: 3000, gainDb: 0, q: 2 },
          { type: 'PEQ', freqHz: 10000, gainDb: 0, q: 0.7 },
        ],
      },
    });
  });

  it('refuses a muted channel', () => {
    const plan = planVocalEqApply(snapshot({ muted: true }), request());
    expect(plan).toEqual({ ok: false, error: expect.stringMatching(/muted.*Unmute/) });
  });

  it(`refuses a band that would move more than ${MAX_BAND_GAIN_CHANGE_DB} dB from what the console has`, () => {
    const big = snapshot({ bands: snapshot().bands.map((b, i) => (i === 0 ? { ...b, gainDb: 4 } : b)) });
    const plan = planVocalEqApply(big, request());
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.error).toMatch(/Band 1 would move 7\.0 dB.*Learn again/);
  });

  it('counts a band on a switched-off EQ as flat', () => {
    const off = snapshot({ eqOn: false, bands: snapshot().bands.map((b) => ({ ...b, gainDb: 12, type: 'LCut' })) });
    expect(planVocalEqApply(off, request()).ok).toBe(true);
  });

  it('will not replace an active low or high cut band', () => {
    const cut = snapshot({ bands: snapshot().bands.map((b, i) => (i === 3 ? { ...b, type: 'HCut' } : b)) });
    const plan = planVocalEqApply(cut, request());
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.error).toMatch(/Band 4 .*high cut/);
    const lcut = snapshot({ bands: snapshot().bands.map((b, i) => (i === 0 ? { ...b, type: 'LCut' } : b)) });
    const lplan = planVocalEqApply(lcut, request());
    if (!lplan.ok) expect(lplan.error).toMatch(/Band 1 .*low cut/);
    expect(lplan.ok).toBe(false);
  });
});

describe('readbackMismatches', () => {
  const eq = { on: true, hpf: { on: true, freqHz: 100, slope: 18 as const }, bands: snapshot().bands };

  it('accepts values within the console’s own step size', () => {
    const actual = snapshot({
      hpf: { on: true, slope: 18, freqHz: 101 },
      bands: eq.bands.map((b) => ({ ...b, freqHz: b.freqHz * 1.02, gainDb: b.gainDb + 0.2, q: b.q * 1.05 })),
    });
    expect(readbackMismatches(eq, actual)).toEqual([]);
  });

  it('names every parameter that did not land', () => {
    const actual = snapshot({
      eqOn: false,
      hpf: { on: false, slope: 12, freqHz: 150 },
      bands: eq.bands.map((b, i) => (i === 1 ? { ...b, type: 'VEQ', freqHz: 2000, gainDb: -4, q: 1 } : b)),
    });
    expect(readbackMismatches(eq, actual)).toEqual([
      'EQ on (wanted on, console has off)',
      'high-pass on (wanted on, console has off)',
      'high-pass slope (wanted 18 dB/oct, console has 12 dB/oct)',
      'high-pass frequency (wanted 100 Hz, console has 150 Hz)',
      'band 2 type (wanted PEQ, console has VEQ)',
      'band 2 frequency (wanted 1000 Hz, console has 2000 Hz)',
      'band 2 gain (wanted 0.0 dB, console has -4.0 dB)',
      'band 2 Q (wanted 2.0, console has 1.0)',
    ]);
  });

  it('ignores the HPF when the write left it alone, and EQ on when not set', () => {
    expect(readbackMismatches({ hpf: null, bands: [] }, snapshot({ eqOn: false }))).toEqual([]);
  });
});

// ── The writer ───────────────────────────────────────────────────────────────

describe('createVocalEqConsoleWriter — apply', () => {
  it('snapshots, writes the plan, waits, reads back and reports success', async () => {
    const desk = fakeConsole({ 3: channelOf() });
    const deps = depsFor(desk);
    const writer = createVocalEqConsoleWriter(deps);

    const result = await writer.apply(ON, request());

    expect(result).toEqual({ success: true, mismatches: [], undoAvailable: true });
    expect(deps.sleep).toHaveBeenCalledWith(READBACK_SETTLE_MS);
    expect(desk.channels[3].hpf).toEqual({ on: true, slope: 18, freqHz: expect.closeTo(100, 6) });
    expect(desk.channels[3].bands[0]).toEqual({ type: 'PEQ', freqHz: expect.closeTo(3150, 6), gainDb: expect.closeTo(-3, 6), q: expect.closeTo(2, 6) });
    expect(desk.channels[3].bands[3].type).toBe('PEQ');
    expect(desk.sent.every((m) => m.address.startsWith('/ch/03/'))).toBe(true);
    expect(writer.hasSnapshot(IP, 3)).toBe(true);
  });

  it('reports readback mismatches but keeps Undo available', async () => {
    const desk = fakeConsole({ 3: channelOf() });
    // A console that ignores gain writes.
    const deps = depsFor(desk, {
      send: vi.fn(async (_ip: string, messages: OscMessage[]) => messages.filter((m) => !m.address.endsWith('/g')).forEach((m) => desk.apply(m))),
    });
    const result = await createVocalEqConsoleWriter(deps).apply(ON, request());
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.undoAvailable).toBe(true);
      expect(result.mismatches).toContain('band 1 gain (wanted -3.0 dB, console has -2.0 dB)');
    }
  });

  it('refuses before touching the network when the gate is closed or the payload is bad', async () => {
    const desk = fakeConsole({ 3: channelOf() });
    const deps = depsFor(desk);
    const writer = createVocalEqConsoleWriter(deps);
    expect(await writer.apply({ ...ON, consoleNetworkConsentGranted: false }, request())).toEqual({
      success: false,
      error: WRITE_NEEDS_CONSENT_ERROR,
      undoAvailable: false,
    });
    expect(await writer.apply({ ...ON, vocalAutoEqConsoleWriteEnabled: false }, request())).toMatchObject({ error: WRITE_NEEDS_OPT_IN_ERROR });
    expect(await writer.apply(ON, { ...request(), channel: 99 })).toMatchObject({ success: false, error: expect.stringMatching(/channel 1 to 32/) });
    expect(deps.readLine).not.toHaveBeenCalled();
    expect(deps.send).not.toHaveBeenCalled();
  });

  it('refuses a muted channel without writing anything', async () => {
    const desk = fakeConsole({ 3: channelOf({ on: false }) });
    const deps = depsFor(desk);
    const result = await createVocalEqConsoleWriter(deps).apply(ON, request());
    expect(result).toMatchObject({ success: false, error: expect.stringMatching(/muted/), undoAvailable: false });
    expect(deps.send).not.toHaveBeenCalled();
  });

  it('refuses when the channel EQ cannot be read', async () => {
    const desk = fakeConsole({ 3: channelOf() });
    const deps = depsFor(desk, { readLine: vi.fn(async () => { throw new Error('No reply from console'); }) });
    const result = await createVocalEqConsoleWriter(deps).apply(ON, request());
    expect(result).toMatchObject({ success: false, error: expect.stringMatching(/Couldn't read channel 3.*powered on/) });
    expect(deps.send).not.toHaveBeenCalled();
  });

  it('refuses when what the console sent back does not parse', async () => {
    const desk = fakeConsole({ 3: channelOf() });
    const deps = depsFor(desk, { readLine: vi.fn(async () => '/ch/03/nonsense') });
    const result = await createVocalEqConsoleWriter(deps).apply(ON, request());
    expect(result).toMatchObject({ success: false, error: expect.stringMatching(/Couldn't read channel 3/) });
  });

  it('keeps the FIRST snapshot across repeated applies, so Undo returns to the pre-Sound-Buddy EQ', async () => {
    const desk = fakeConsole({ 3: channelOf() });
    const writer = createVocalEqConsoleWriter(depsFor(desk));
    await writer.apply(ON, request());
    await writer.apply(ON, request({ bands: [{ type: 'peq', freqHz: 500, gainDb: -1, q: 1 }] }));
    const undo = await writer.undo(ON, { ip: IP, channel: 3 });
    expect(undo).toEqual({ success: true, mismatches: [], undoAvailable: false });
    expect(desk.channels[3].bands[3]).toEqual({ type: 'HShv', freqHz: expect.closeTo(10000, 4), gainDb: expect.closeTo(2, 6), q: expect.closeTo(0.7, 6) });
    expect(desk.channels[3].hpf).toEqual({ on: true, slope: 24, freqHz: expect.closeTo(80, 6) });
  });

  it('a send failure is actionable and still offers Undo of whatever landed', async () => {
    const desk = fakeConsole({ 3: channelOf() });
    const deps = depsFor(desk, { send: vi.fn(async () => { throw new Error('EHOSTUNREACH'); }) });
    const result = await createVocalEqConsoleWriter(deps).apply(ON, request());
    expect(result).toEqual({ success: false, error: expect.stringMatching(/EHOSTUNREACH.*Undo on console/), undoAvailable: true });
  });

  it('a readback failure after writing is reported, with Undo available', async () => {
    const desk = fakeConsole({ 3: channelOf() });
    let reads = 0;
    const deps = depsFor(desk, {
      readLine: vi.fn(async (_ip: string, path: string) => {
        reads += 1;
        if (reads > channelEqReadPaths(3).length) throw new Error('timeout');
        return desk.line(path);
      }),
    });
    const result = await createVocalEqConsoleWriter(deps).apply(ON, request());
    expect(result).toEqual({ success: false, error: expect.stringMatching(/could not read it back/), undoAvailable: true });
  });

  it('a readback that no longer parses is reported, and a non-Error send failure still reads well', async () => {
    const desk = fakeConsole({ 3: channelOf() });
    let reads = 0;
    const garbled = depsFor(desk, {
      readLine: vi.fn(async (_ip: string, path: string) => (++reads > channelEqReadPaths(3).length ? '/ch/03/eq garbage' : desk.line(path))),
    });
    expect(await createVocalEqConsoleWriter(garbled).apply(ON, request())).toMatchObject({
      success: false,
      error: expect.stringMatching(/could not read it back \(Couldn't read channel 3/),
    });
    const stringly = depsFor(fakeConsole({ 3: channelOf() }), { send: vi.fn(() => Promise.reject('socket closed')) });
    expect(await createVocalEqConsoleWriter(stringly).apply(ON, request())).toMatchObject({ error: expect.stringContaining('(socket closed)') });
  });

  it('runs one change at a time', async () => {
    const desk = fakeConsole({ 3: channelOf(), 4: channelOf() });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const deps = depsFor(desk, { sleep: vi.fn(() => gate) });
    const writer = createVocalEqConsoleWriter(deps);
    const first = writer.apply(ON, request());
    expect(await writer.apply(ON, request({ channel: 4 }))).toEqual({ success: false, error: WRITE_BUSY_ERROR, undoAvailable: false });
    expect(await writer.undo(ON, { ip: IP, channel: 3 })).toMatchObject({ error: WRITE_BUSY_ERROR });
    release();
    expect((await first).success).toBe(true);
  });
});

describe('createVocalEqConsoleWriter — undo', () => {
  it('needs a snapshot taken by an apply on that console and channel', async () => {
    const desk = fakeConsole({ 3: channelOf() });
    const deps = depsFor(desk);
    const writer = createVocalEqConsoleWriter(deps);
    await writer.apply(ON, request());
    expect(await writer.undo(ON, { ip: IP, channel: 4 })).toMatchObject({ success: false, error: expect.stringMatching(/Nothing to undo on channel 4/) });
    expect(await writer.undo(ON, { ip: '192.168.1.51', channel: 3 })).toMatchObject({ success: false });
    expect(writer.hasSnapshot(IP, 3)).toBe(true);
  });

  it('refuses when the gate is closed or the payload is bad', async () => {
    const desk = fakeConsole({ 3: channelOf() });
    const writer = createVocalEqConsoleWriter(depsFor(desk));
    await writer.apply(ON, request());
    expect(await writer.undo({ ...ON, vocalAutoEqConsoleWriteEnabled: false }, { ip: IP, channel: 3 })).toEqual({
      success: false,
      error: WRITE_NEEDS_OPT_IN_ERROR,
      undoAvailable: true,
    });
    expect(await writer.undo(ON, { ip: IP })).toMatchObject({ success: false, error: expect.stringMatching(/channel 1 to 32/) });
  });

  it('restores an EQ that was off, and keeps the snapshot when the restore did not land', async () => {
    const desk = fakeConsole({ 3: channelOf({ eqOn: false, hpf: { on: false, slope: 12, freqHz: 20 } }) });
    let ignoreWrites = false;
    const deps = depsFor(desk, {
      send: vi.fn(async (_ip: string, messages: OscMessage[]) => {
        if (!ignoreWrites) messages.forEach((m) => desk.apply(m));
      }),
    });
    const writer = createVocalEqConsoleWriter(deps);
    await writer.apply(ON, request());
    expect(desk.channels[3].eqOn).toBe(true);

    ignoreWrites = true;
    const failed = await writer.undo(ON, { ip: IP, channel: 3 });
    expect(failed).toMatchObject({ success: true, undoAvailable: true });
    if (failed.success) expect(failed.mismatches.length).toBeGreaterThan(0);

    ignoreWrites = false;
    expect(await writer.undo(ON, { ip: IP, channel: 3 })).toEqual({ success: true, mismatches: [], undoAvailable: false });
    expect(desk.channels[3].eqOn).toBe(false);
    expect(desk.channels[3].hpf.on).toBe(false);
  });

  it('a failed undo send is actionable and keeps the snapshot', async () => {
    const desk = fakeConsole({ 3: channelOf() });
    const send = vi.fn(async (_ip: string, messages: OscMessage[]) => messages.forEach((m) => desk.apply(m)));
    const writer = createVocalEqConsoleWriter(depsFor(desk, { send }));
    await writer.apply(ON, request());
    send.mockRejectedValueOnce(new Error('ENETDOWN'));
    expect(await writer.undo(ON, { ip: IP, channel: 3 })).toEqual({
      success: false,
      error: expect.stringMatching(/ENETDOWN.*try Undo again/),
      undoAvailable: true,
    });
  });
});

// ── The UDP send ─────────────────────────────────────────────────────────────

function fakeSocket(failOn?: number) {
  const sent: Uint8Array[] = [];
  let closed = false;
  const socket: EqWriteSocket = {
    bind: (cb) => cb(),
    send: (msg, port, address, cb) => {
      expect([port, address]).toEqual([10023, IP]);
      sent.push(msg);
      cb(sent.length === failOn ? new Error('send failed') : null);
    },
    on: () => {},
    close: () => { closed = true; },
  };
  return { socket, sent, isClosed: () => closed };
}

describe('sendEqWriteMessages', () => {
  const messages: OscMessage[] = [
    { address: '/ch/03/eq/1/g', args: [{ type: 'f', value: 0.4 }] },
    { address: '/ch/03/eq/on', args: [{ type: 'i', value: 1 }] },
  ];

  it('encodes every message through the EQ write guard, sends them in order on one socket, and closes it', async () => {
    const fake = fakeSocket();
    await sendEqWriteMessages({ createSocket: () => fake.socket, log: vi.fn() }, IP, messages);
    expect(fake.sent.map((b) => decodeOscMessage(b).address)).toEqual(['/ch/03/eq/1/g', '/ch/03/eq/on']);
    expect(fake.isClosed()).toBe(true);
  });

  it('refuses the whole batch before sending anything if one message is off the allowlist', async () => {
    const fake = fakeSocket();
    const bad = [...messages, { address: '/ch/03/mix/fader', args: [{ type: 'f' as const, value: 1 }] }];
    await expect(sendEqWriteMessages({ createSocket: () => fake.socket, log: vi.fn() }, IP, bad)).rejects.toThrow(/only channel EQ/);
    expect(fake.sent).toEqual([]);
  });

  it('rejects and closes the socket when a send fails', async () => {
    const fake = fakeSocket(1);
    await expect(sendEqWriteMessages({ createSocket: () => fake.socket, log: vi.fn() }, IP, messages)).rejects.toThrow('send failed');
    expect(fake.sent).toHaveLength(1);
    expect(fake.isClosed()).toBe(true);
  });

  it('ignores a socket error that arrives after the batch finished', async () => {
    const fake = fakeSocket();
    let onError: ((err: Error) => void) | undefined;
    const socket: EqWriteSocket = { ...fake.socket, on: (_event, listener) => { onError = listener; } };
    await sendEqWriteMessages({ createSocket: () => socket, log: vi.fn() }, IP, messages);
    expect(() => onError!(new Error('late'))).not.toThrow();
  });

  it('rejects on a socket error', async () => {
    const socket: EqWriteSocket = {
      bind: () => {},
      send: () => {},
      on: (_event, listener) => listener(new Error('EADDRINUSE')),
      close: vi.fn(),
    };
    await expect(sendEqWriteMessages({ createSocket: () => socket, log: vi.fn() }, IP, messages)).rejects.toThrow('EADDRINUSE');
    expect(socket.close).toHaveBeenCalled();
  });
});
