// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect } from 'vitest';
import {
  BANK_SIZE,
  EQ_DB_RANGE,
  EQ_GRID,
  FACTORY_BANDS,
  FADER_TICKS,
  GAIN_LAW,
  HPF_LAW,
  METER_SEGMENTS,
  Q_LAW,
  TRIM_LAW,
  activeBank,
  bandResponseDb,
  busStrips,
  consoleBanks,
  consoleDetail,
  consoleSurfaceView,
  dbLabel,
  eqBand,
  eqCurvePaths,
  eqResponseDb,
  eqX,
  eqY,
  faderReadout,
  hzLabel,
  inputStrips,
  knobArcPath,
  knobView,
  lawPosition,
  mainStrip,
  meterSegments,
  qLabel,
  onceLogger,
  BAND_IDS,
  stepSelection,
  tabStop,
  BAND_SHAPES,
  DEFAULT_CONSOLE_BAND,
  UNREAD_VALUE,
  type ConsoleSurfaceContext,
  type EqBandView,
} from './console-surface';
import { faderPercent } from './view-model';
import type {
  ConsoleChannelStateDto,
  ConsoleEqDto,
  ConsolePreampDto,
  ConsoleStripDetailDto,
  ConsoleSurfacesDto,
} from '../../../electron/ipc/api';

const EPS = 1e-6;
const NOW = 100_000;

function channel(index: number, overrides: Partial<ConsoleChannelStateDto> = {}): ConsoleChannelStateDto {
  return {
    index,
    name: `Ch${index}`,
    faderDb: 0,
    on: true,
    color: { base: 'blue', inverted: false },
    icon: null,
    dynamics: { on: false, mode: 'COMP', thr: 0, ratio: 1, knee: 0, mgain: 0 },
    ...overrides,
  };
}

const EQ: ConsoleEqDto = {
  on: true,
  bands: [
    { type: 'LShv', freq: '120', gain: 3, q: 2 },
    { type: 'PEQ', freq: '1k09', gain: -6, q: 2 },
    { type: 'VEQ', freq: '3k00', gain: 4, q: 1.5 },
    { type: 'HShv', freq: '10k02', gain: -2, q: 2 },
  ],
};

const PREAMP: ConsolePreampDto = { trim: 3.5, invert: false, hpf: { on: true, slope: 12, freq: 100 } };

function detail(index: number, eq: ConsoleEqDto | null = EQ, preamp: ConsolePreampDto | null = PREAMP): ConsoleStripDetailDto {
  return {
    index,
    preamp: preamp && { value: preamp, readAt: NOW - 4000 },
    gate: null,
    eq: eq && { value: eq, readAt: NOW - 6000 },
    sends: null,
  };
}

function ctx(overrides: Partial<ConsoleSurfaceContext> = {}): ConsoleSurfaceContext {
  return {
    channels: Array.from({ length: 32 }, (_, i) => channel(i + 1)),
    meters: Array.from({ length: 32 }, () => 0.5),
    metersAvailable: true,
    stripDetail: [detail(1), detail(2, null, null)],
    selected: 1,
    ...overrides,
  };
}

const SURFACES: ConsoleSurfacesDto = {
  buses: [
    { kind: 'bus', index: 1, name: { value: 'Monitors', readAt: NOW }, mix: { value: { on: true, faderDb: -5 }, readAt: NOW } },
    { kind: 'bus', index: 2, name: null, mix: { value: { on: false, faderDb: -Infinity }, readAt: NOW } },
    { kind: 'bus', index: 3, name: null, mix: null },
  ],
  main: { kind: 'main', index: null, name: { value: 'House', readAt: NOW }, mix: { value: { on: true, faderDb: -2 }, readAt: NOW } },
};

describe('consoleBanks', () => {
  it('pages the input channels sixteen at a time and adds one Buses bank', () => {
    const banks = consoleBanks(32, 16);
    expect(banks.map((b) => [b.id, b.kind, b.first, b.last])).toEqual([
      ['inputs-1', 'input', 1, BANK_SIZE],
      ['inputs-17', 'input', 17, 32],
      ['buses', 'bus', 1, 16],
    ]);
    expect(new Set(banks.map((b) => b.label)).size).toBe(banks.length);
    expect(banks[1].label).toContain('17');
    expect(banks[1].label).toContain('32');
  });

  it('clips the last input bank to the channel count and drops Buses when none were read', () => {
    expect(consoleBanks(18, 0).map((b) => [b.first, b.last])).toEqual([
      [1, 16],
      [17, 18],
    ]);
    expect(consoleBanks(0, 0)).toEqual([]);
  });

  it('activeBank picks the stored bank, else the first one, else none', () => {
    const banks = consoleBanks(32, 16);
    expect(activeBank(banks, 'buses')?.id).toBe('buses');
    expect(activeBank(banks, 'gone')?.id).toBe('inputs-1');
    expect(activeBank(banks, null)?.id).toBe('inputs-1');
    expect(activeBank([], null)).toBeNull();
  });
});

describe('labels', () => {
  it('hzLabel follows the console: whole Hz, one decimal kHz, whole kHz from 10k', () => {
    expect(hzLabel(80)).toBe('80');
    expect(hzLabel(1090)).toBe('1.1k');
    expect(hzLabel(10_020)).toBe('10k');
  });

  it('dbLabel signs non zero values and shows zero plainly', () => {
    expect(dbLabel(3)).toBe('+3.0');
    expect(dbLabel(-6.25)).toBe('-6.3');
    expect(dbLabel(0.01)).toBe('0.0');
    expect(dbLabel(-0.04)).toBe('0.0');
  });

  it('qLabel shows one decimal', () => {
    expect(qLabel(2)).toBe('2.0');
  });

  it('faderReadout shows one decimal, -∞ for off and a placeholder before the first read', () => {
    expect(faderReadout(-12.54)).toBe('-12.5');
    expect(faderReadout(5)).toBe('+5.0');
    expect(faderReadout(0)).toBe('0.0');
    expect(faderReadout(-Infinity)).toBe('-∞');
    expect(faderReadout(null)).toBe(UNREAD_VALUE);
  });
});

describe('FADER_TICKS', () => {
  it('runs from +10 down to -∞ on the same taper as the fader cap', () => {
    expect(FADER_TICKS[0].label).toBe('+10');
    expect(FADER_TICKS[FADER_TICKS.length - 1].label).toBe('-∞');
    for (const t of FADER_TICKS) expect(t.percent).toBeCloseTo(faderPercent(t.db), 6);
    expect(FADER_TICKS.filter((t) => t.unity).map((t) => t.db)).toEqual([0]);
    const percents = FADER_TICKS.map((t) => t.percent);
    expect([...percents].sort((a, b) => b - a)).toEqual(percents);
  });
});

describe('meterSegments', () => {
  it('lights segments from the bottom on a -60..0 dBFS scale', () => {
    const full = meterSegments(1);
    expect(full).toHaveLength(METER_SEGMENTS);
    expect(full.every((s) => s.lit)).toBe(true);
    const half = meterSegments(10 ** (-30 / 20));
    expect(half.filter((s) => s.lit)).toHaveLength(METER_SEGMENTS / 2);
    expect(half[0].lit).toBe(true);
    expect(half[METER_SEGMENTS - 1].lit).toBe(false);
  });

  it('runs green, then soft green from -18 dBFS, then amber from -6 dBFS, and never red', () => {
    const tones = meterSegments(1).map((s) => s.tone);
    expect(tones[0]).toBe('good');
    expect(tones[21]).toBe('soft');
    expect(tones[20]).toBe('good');
    expect(tones[27]).toBe('hot');
    expect(tones[26]).toBe('soft');
    expect(new Set(tones)).toEqual(new Set(['good', 'soft', 'hot']));
  });

  it('stays dark for silence, an unavailable meter and out of range levels', () => {
    expect(meterSegments(0).some((s) => s.lit)).toBe(false);
    expect(meterSegments(null).some((s) => s.lit)).toBe(false);
    expect(meterSegments(4).every((s) => s.lit)).toBe(true);
  });
});

describe('laws and knobs', () => {
  it('lawPosition maps linear and log ranges onto 0..1 and clamps', () => {
    expect(lawPosition(TRIM_LAW, 0)).toBeCloseTo(0.5, 6);
    expect(lawPosition(TRIM_LAW, 40)).toBe(1);
    expect(lawPosition(GAIN_LAW, -15)).toBe(0);
    expect(lawPosition(HPF_LAW, Math.sqrt(20 * 400))).toBeCloseTo(0.5, 6);
    expect(lawPosition(Q_LAW, 10)).toBeCloseTo(0, 6);
    expect(lawPosition(Q_LAW, 0.3)).toBeCloseTo(1, 6);
    expect(lawPosition(Q_LAW, 50)).toBe(0);
  });

  it('knobArcPath draws a clockwise arc on the 270 degree sweep and nothing for an empty span', () => {
    expect(knobArcPath(0, 0)).toBe('');
    const half = knobArcPath(0, 0.5);
    expect(half.startsWith('M')).toBe(true);
    expect(half).toContain(' 0 0 1 ');
    expect(knobArcPath(0, 1)).toContain(' 0 1 1 ');
  });

  it('knobView fills from the left for a plain knob and from the top for a bipolar one', () => {
    const plain = knobView('L', 'v', 0.25, { bipolar: false, active: true });
    expect(plain.arc).toBe(knobArcPath(0, 0.25));
    expect(plain.angle).toBeCloseTo(-135 + 270 * 0.25, 6);
    const cut = knobView('L', 'v', 0.25, { bipolar: true, active: false });
    expect(cut.arc).toBe(knobArcPath(0.25, 0.5));
    expect(cut.active).toBe(false);
    const boost = knobView('L', 'v', 0.75, { bipolar: true, active: true });
    expect(boost.arc).toBe(knobArcPath(0.5, 0.75));
    expect(knobView('L', 'v', 3, { bipolar: false, active: true }).position).toBe(1);
    expect(plain.track).toBe(knobArcPath(0, 1));
  });
});

describe('eqBand', () => {
  it('reads every console band shape and its gain and Q use', () => {
    const types = ['LCut', 'LShv', 'PEQ', 'VEQ', 'HShv', 'HCut'];
    const shapes = types.map((type) => eqBand({ type, freq: '1k00', gain: 2, q: 1 }));
    expect(shapes.map((b) => b?.short)).toEqual(types.map((t) => BAND_SHAPES[t].short));
    expect(shapes.map((b) => b?.kind)).toEqual(['lowCut', 'lowShelf', 'peq', 'veq', 'highShelf', 'highCut']);
    expect(shapes.map((b) => b?.usesGain)).toEqual([false, true, true, true, true, false]);
    expect(shapes.map((b) => b?.usesQ)).toEqual([false, false, true, true, false, false]);
    expect(shapes[0]?.freqHz).toBeCloseTo(1000, 6);
  });

  it('returns null for a band shape or frequency it cannot read', () => {
    expect(eqBand({ type: 'Odd', freq: '1k00', gain: 0, q: 1 })).toBeNull();
    expect(eqBand({ type: 'PEQ', freq: 'x', gain: 0, q: 1 })).toBeNull();
  });
});

describe('EQ response', () => {
  const peq = (gainDb: number): EqBandView => ({ kind: 'peq', short: 'PEQ', freqHz: 1000, gainDb, q: 2, usesGain: true, usesQ: true });

  it('a peaking band boosts by its gain at its centre and leaves far bands flat', () => {
    expect(bandResponseDb(peq(6), 1000)).toBeCloseTo(6, 1);
    expect(Math.abs(bandResponseDb(peq(6), 20))).toBeLessThan(0.1);
    expect(bandResponseDb({ ...peq(6), kind: 'veq' }, 1000)).toBeCloseTo(6, 1);
  });

  it('shelves reach their gain on their side of the corner', () => {
    const low: EqBandView = { kind: 'lowShelf', short: 'LSHV', freqHz: 200, gainDb: 6, q: 2, usesGain: true, usesQ: false };
    const high: EqBandView = { ...low, kind: 'highShelf', short: 'HSHV', freqHz: 5000, gainDb: -6 };
    expect(bandResponseDb(low, 20)).toBeCloseTo(6, 0);
    expect(Math.abs(bandResponseDb(low, 15_000))).toBeLessThan(0.2);
    expect(bandResponseDb(high, 20_000)).toBeCloseTo(-6, 0);
    expect(Math.abs(bandResponseDb(high, 30))).toBeLessThan(0.2);
  });

  it('cut filters roll off below or above their corner', () => {
    const lcut: EqBandView = { kind: 'lowCut', short: 'LCUT', freqHz: 200, gainDb: 0, q: 1, usesGain: false, usesQ: false };
    const hcut: EqBandView = { ...lcut, kind: 'highCut', short: 'HCUT', freqHz: 2000 };
    expect(bandResponseDb(lcut, 30)).toBeLessThan(-12);
    expect(Math.abs(bandResponseDb(lcut, 5000))).toBeLessThan(0.1);
    expect(bandResponseDb(hcut, 15_000)).toBeLessThan(-12);
  });

  it('sums the bands only while EQ is on, adds the low cut, and skips unread bands', () => {
    expect(eqResponseDb(1000, [peq(6), peq(3), null], true, false, 80)).toBeCloseTo(9, 1);
    expect(eqResponseDb(1000, [peq(6)], false, false, 80)).toBe(0);
    expect(eqResponseDb(30, [], false, true, 200)).toBeLessThan(-12);
  });
});

describe('EQ geometry', () => {
  it('eqX is log 20 Hz..20 kHz and eqY maps ±18 dB with 0 dB in the middle', () => {
    expect(eqX(20)).toBeCloseTo(0, 6);
    expect(eqX(20_000)).toBeCloseTo(1, 6);
    expect(eqX(632.4555)).toBeCloseTo(0.5, 4);
    expect(eqX(5)).toBe(0);
    expect(eqY(0)).toBeCloseTo(0.5, 6);
    expect(eqY(EQ_DB_RANGE)).toBeLessThan(eqY(0));
    expect(eqY(99)).toBeCloseTo(eqY(EQ_DB_RANGE), 6);
    expect(eqY(-99)).toBeCloseTo(eqY(-EQ_DB_RANGE), 6);
    expect(eqY(EQ_DB_RANGE) + eqY(-EQ_DB_RANGE)).toBeCloseTo(1, 6);
  });

  it('the grid labels +12 / -12 dB and 100 / 1k / 10k Hz, with 0 dB and the decades emphasised', () => {
    expect(EQ_GRID.dbLabels.map((l) => l.label)).toEqual(['+12', '-12']);
    expect(EQ_GRID.freqLabels.map((l) => l.label)).toEqual(['100', '1k', '10k']);
    expect(EQ_GRID.dbLines.filter((l) => l.zero)).toHaveLength(1);
    expect(EQ_GRID.freqLines.filter((l) => l.major)).toHaveLength(3);
  });

  it('eqCurvePaths draws a line across the width and closes a fill to the 0 dB line', () => {
    const flat = eqCurvePaths({ bands: FACTORY_BANDS, eqOn: true, hpfOn: false, hpfFreqHz: 80 }, 100, 40, 4);
    expect(flat.line).toBe('M0.00 20.00 L25.00 20.00 L50.00 20.00 L75.00 20.00 L100.00 20.00');
    expect(flat.fill).toBe(`${flat.line} L100.00 20.00 L0.00 20.00 Z`);
    const cut = eqCurvePaths({ bands: FACTORY_BANDS, eqOn: false, hpfOn: true, hpfFreqHz: 400 }, 100, 40, 4);
    expect(cut.line.startsWith('M0.00 ')).toBe(true);
    expect(cut.line).not.toBe(flat.line);
  });
});

describe('inputStrips', () => {
  const bank = consoleBanks(32, 16)[0];

  it('builds one strip per channel in the bank with header, name, fader, meter and processing', () => {
    const strips = inputStrips(bank, ctx());
    expect(strips).toHaveLength(BANK_SIZE);
    const s = strips[0];
    expect(s.key).toBe('ch-1');
    expect(s.kind).toBe('input');
    expect(s.index).toBe(1);
    expect(s.header).toContain('01');
    expect(s.name).toBe('Ch1');
    expect(s.tintClass).toBe('mxc-t-blue');
    expect(s.selectable).toBe(true);
    expect(s.selected).toBe(true);
    expect(strips[1].selected).toBe(false);
    expect(s.fader).toEqual({ percent: faderPercent(0), readout: '0.0', read: true });
    expect(s.muted).toBe(false);
    expect(s.meter?.filter((x) => x.lit).length).toBeGreaterThan(0);
    expect(s.processing?.read).toBe(true);
    expect(s.processing?.trim).toContain('+3.5');
    expect(s.processing?.thumb.line.startsWith('M')).toBe(true);
  });

  it('marks a muted channel, a colourless scribble and a strip whose EQ was not read yet', () => {
    const strips = inputStrips(bank, ctx({ channels: [channel(1, { on: false, color: { base: null, inverted: false } }), channel(2, { color: { base: 'off', inverted: false } })] }));
    expect(strips).toHaveLength(2);
    expect(strips[0].muted).toBe(true);
    expect(strips[0].tintClass).toBe('mxc-t-accent');
    expect(strips[1].tintClass).toBe('mxc-t-accent');
    expect(strips[1].processing?.read).toBe(false);
    expect(strips[1].processing?.trim).not.toContain('+');
  });

  it('keeps every meter dark while console meters are unavailable', () => {
    const strips = inputStrips(bank, ctx({ metersAvailable: false }));
    expect(strips.every((s) => s.meter?.every((x) => !x.lit))).toBe(true);
  });

  it('a strip past the end of the meter frame reads as silent', () => {
    const strips = inputStrips(bank, ctx({ meters: [] }));
    expect(strips[0].meter?.some((x) => x.lit)).toBe(false);
  });

  it('a bank past the channel list has no strips', () => {
    expect(inputStrips({ ...bank, first: 40, last: 55 }, ctx())).toEqual([]);
  });
});

describe('busStrips and mainStrip', () => {
  const banks = consoleBanks(32, 3);

  it('builds bus strips with no meter and no processing, and only the read fader and mute', () => {
    const strips = busStrips(banks[2], SURFACES);
    expect(strips.map((s) => s.key)).toEqual(['bus-1', 'bus-2', 'bus-3']);
    expect(strips[0].name).toBe('Monitors');
    expect(strips[0].selectable).toBe(false);
    expect(strips[0].meter).toBeNull();
    expect(strips[0].processing).toBeNull();
    expect(strips[0].fader.readout).toBe('-5.0');
    expect(strips[1].muted).toBe(true);
    expect(strips[1].fader.readout).toBe('-∞');
    expect(strips[1].name).not.toBe('');
    expect(strips[2].muted).toBeNull();
    expect(strips[2].fader).toEqual({ percent: 0, readout: '--', read: false });
  });

  it('skips a bus surface that carries no bus number', () => {
    const odd: ConsoleSurfacesDto = { ...SURFACES, buses: [...SURFACES.buses, { kind: 'bus', index: null, name: null, mix: null }] };
    expect(busStrips(banks[2], odd)).toHaveLength(3);
    expect(consoleSurfaceView({ ...ctx(), surfaces: odd, bankId: 'buses', band: 1, now: NOW }).bank?.last).toBe(3);
  });

  it('has no bus strips before the surfaces are read', () => {
    expect(busStrips(banks[2], null)).toEqual([]);
  });

  it('builds the pinned Main strip from the main surface, and an unread one before it is read', () => {
    const main = mainStrip(SURFACES);
    expect(main.key).toBe('main');
    expect(main.kind).toBe('main');
    expect(main.name).toBe('House');
    expect(main.fader.readout).toBe('-2.0');
    expect(main.muted).toBe(false);
    expect(main.meter).toBeNull();
    const unread = mainStrip(null);
    expect(unread.fader.read).toBe(false);
    expect(unread.muted).toBeNull();
    expect(unread.name).not.toBe('');
    expect(mainStrip({ ...SURFACES, main: { ...SURFACES.main, name: { value: '  ', readAt: NOW } } }).name).toBe(unread.name);
  });
});

describe('consoleDetail', () => {
  it('describes the selected channel: header, fader readout, trim, low cut, EQ, nodes and four band cards', () => {
    const d = consoleDetail({ ...ctx(), selectedBand: 2, now: NOW });
    expect(d).not.toBeNull();
    if (!d) return;
    expect(d.index).toBe(1);
    expect(d.header).toContain('01');
    expect(d.name).toBe('Ch1');
    expect(d.readout).toContain('0.0');
    expect(d.muted).toBe(false);
    expect(d.trim.valueText).toContain('+3.5');
    expect(d.trim.position).toBeCloseTo(lawPosition(TRIM_LAW, 3.5), 6);
    expect(d.lowCut?.on).toBe(true);
    expect(d.lowCut?.freq.valueText).toContain('100');
    expect(d.lowCut?.freq.active).toBe(true);
    expect(d.eqOn).toBe(true);
    expect(d.eqRead).toBe(true);
    expect(d.curve.line.startsWith('M')).toBe(true);
    expect(d.nodes.map((n) => n.band)).toEqual([1, 2, 3, 4]);
    expect(d.nodes.find((n) => n.selected)?.band).toBe(2);
    expect(d.nodes[1].y).toBeGreaterThan(50);
    expect(d.nodes[0].y).toBeLessThan(50);
    expect(d.bands.map((b) => b.short)).toEqual(['LSHV', 'PEQ', 'VEQ', 'HSHV']);
    expect(d.bands[1].selected).toBe(true);
    expect(d.bands[0].q.active).toBe(false);
    expect(d.bands[1].q.active).toBe(true);
    expect(d.bands[1].freq.valueText).toBe('1.1k');
    expect(d.bands[1].gain.valueText).toBe('-6.0');
    expect(d.readAge).not.toBeNull();
  });

  it('places a cut band node on the 0 dB line and dims its gain knob', () => {
    const eq: ConsoleEqDto = { on: true, bands: [{ type: 'LCut', freq: '80', gain: 5, q: 1 }, ...EQ.bands.slice(1)] };
    const d = consoleDetail({ ...ctx({ stripDetail: [detail(1, eq)] }), selectedBand: 1, now: NOW });
    expect(d?.nodes[0].y).toBeCloseTo(50, 6);
    expect(d?.bands[0].gain.active).toBe(false);
  });

  it('before the slow tier is read: factory curve, no nodes, dashed band cards and an off low cut', () => {
    const d = consoleDetail({ ...ctx({ selected: 2 }), selectedBand: 2, now: NOW });
    expect(d?.eqRead).toBe(false);
    expect(d?.eqOn).toBe(false);
    expect(d?.nodes).toEqual([]);
    expect(d?.bands.every((b) => !b.read && b.freq.valueText === UNREAD_VALUE)).toBe(true);
    expect(d?.lowCut).toBeNull();
    expect(d?.trim.valueText).toBe(UNREAD_VALUE);
    expect(d?.readAge).toBeNull();
  });

  it('a band the console sent in a shape it cannot read is left out of the nodes and dashed', () => {
    const eq: ConsoleEqDto = { on: true, bands: [{ type: 'Odd', freq: '80', gain: 0, q: 1 }, ...EQ.bands.slice(1)] };
    const d = consoleDetail({ ...ctx({ stripDetail: [detail(1, eq)] }), selectedBand: 1, now: NOW });
    expect(d?.nodes.map((n) => n.band)).toEqual([2, 3, 4]);
    expect(d?.bands[0].read).toBe(false);
    expect(d?.bands[0].short).toBe(UNREAD_VALUE);
  });

  it('logs one warn line per band it cannot read, with the channel, band and a reason code', () => {
    const lines: string[] = [];
    const warn = onceLogger((line) => lines.push(line));
    const eq: ConsoleEqDto = { on: true, bands: [{ type: 'Odd', freq: '80', gain: 0, q: 1 }, { type: 'PEQ', freq: 'x', gain: 0, q: 1 }, ...EQ.bands.slice(2)] };
    const c = { ...ctx({ stripDetail: [detail(1, eq)] }), warn };
    consoleDetail({ ...c, selectedBand: 1, now: NOW });
    inputStrips(consoleBanks(32, 0)[0], c);
    consoleDetail({ ...c, selectedBand: 1, now: NOW });
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/ch=1 band=1 code=unknown-type$/);
    expect(lines[1]).toMatch(/ch=1 band=2 code=bad-freq$/);
  });

  it('carries the selected band and the node that holds the tab stop', () => {
    const d = consoleDetail({ ...ctx(), selectedBand: 3, now: NOW });
    expect(d?.selectedBand).toBe(3);
    expect(d?.nodeTabStop).toBe(3);
    const eq: ConsoleEqDto = { on: true, bands: [{ type: 'Odd', freq: '80', gain: 0, q: 1 }, ...EQ.bands.slice(1)] };
    const unreadSel = consoleDetail({ ...ctx({ stripDetail: [detail(1, eq)] }), selectedBand: 1, now: NOW });
    expect(unreadSel?.nodeTabStop).toBe(2);
    expect(consoleDetail({ ...ctx({ selected: 2 }), selectedBand: 2, now: NOW })?.nodeTabStop).toBeNull();
  });

  it('a low cut that is off keeps its frequency but reads inactive', () => {
    const d = consoleDetail({ ...ctx({ stripDetail: [detail(1, EQ, { ...PREAMP, hpf: { on: false, slope: 12, freq: 120 } })] }), selectedBand: 1, now: NOW });
    expect(d?.lowCut?.on).toBe(false);
    expect(d?.lowCut?.freq.active).toBe(false);
  });

  it('is null with no selection or a selection that is not a read channel', () => {
    expect(consoleDetail({ ...ctx({ selected: null }), selectedBand: 1, now: NOW })).toBeNull();
    expect(consoleDetail({ ...ctx({ selected: 99 }), selectedBand: 1, now: NOW })).toBeNull();
  });
});

describe('keyboard stepping', () => {
  it('stepSelection moves left and right, jumps with Home and End, and clamps at the ends', () => {
    const ids = [1, 2, 3];
    expect(stepSelection(ids, 2, 'ArrowRight')).toBe(3);
    expect(stepSelection(ids, 3, 'ArrowRight')).toBe(3);
    expect(stepSelection(ids, 2, 'ArrowLeft')).toBe(1);
    expect(stepSelection(ids, 1, 'ArrowLeft')).toBe(1);
    expect(stepSelection(ids, 2, 'Home')).toBe(1);
    expect(stepSelection(ids, 1, 'End')).toBe(3);
    expect(stepSelection(ids, null, 'ArrowRight')).toBe(1);
    expect(stepSelection(ids, 9, 'ArrowLeft')).toBe(1);
    expect(stepSelection(ids, 2, 'Enter')).toBeNull();
    expect(stepSelection([], 2, 'ArrowRight')).toBeNull();
  });

  it('tabStop keeps the current id when it is shown, else the first, else none', () => {
    expect(tabStop([1, 2, 3], 2)).toBe(2);
    expect(tabStop([1, 2, 3], 9)).toBe(1);
    expect(tabStop([1, 2, 3], null)).toBe(1);
    expect(tabStop([], 2)).toBeNull();
  });

  it('onceLogger writes each key once', () => {
    const lines: string[] = [];
    const log = onceLogger((line) => lines.push(line));
    log('a', 'first');
    log('a', 'again');
    log('b', 'second');
    expect(lines).toEqual(['first', 'second']);
  });

  it('the default band is one of the four bands', () => {
    expect(DEFAULT_CONSOLE_BAND).toBeGreaterThanOrEqual(1);
    expect(DEFAULT_CONSOLE_BAND).toBeLessThanOrEqual(4);
  });

  it('BAND_IDS lets stepSelection walk bands 1 to 4 and ignore other keys', () => {
    expect(BAND_IDS).toEqual([1, 2, 3, 4]);
    expect(stepSelection(BAND_IDS, 2, 'ArrowRight')).toBe(3);
    expect(stepSelection(BAND_IDS, 4, 'ArrowRight')).toBe(4);
    expect(stepSelection(BAND_IDS, 1, 'ArrowLeft')).toBe(1);
    expect(stepSelection(BAND_IDS, 3, 'Home')).toBe(1);
    expect(stepSelection(BAND_IDS, 1, 'End')).toBe(4);
    expect(stepSelection(BAND_IDS, 2, 'x')).toBeNull();
  });
});

describe('numeric tolerance', () => {
  it('a flat factory curve sits on 0 dB within epsilon', () => {
    expect(Math.abs(eqResponseDb(1000, FACTORY_BANDS, true, false, 80))).toBeLessThan(EPS);
  });
});

describe('consoleSurfaceView', () => {
  const base = { ...ctx(), surfaces: SURFACES, bankId: null, band: 3, now: NOW };

  it('opens on the first input bank with its strips, the Main strip and the selected channel deck', () => {
    const v = consoleSurfaceView(base);
    expect(v.banks.map((b) => b.id)).toEqual(['inputs-1', 'inputs-17', 'buses']);
    expect(v.bank?.id).toBe('inputs-1');
    expect(v.strips.map((s) => s.index)).toEqual(Array.from({ length: BANK_SIZE }, (_, i) => i + 1));
    expect(v.selectable).toEqual(v.strips.map((s) => s.index));
    expect(v.main.key).toBe('main');
    expect(v.detail?.index).toBe(1);
    expect(v.detail?.bands.find((b) => b.selected)?.band).toBe(3);
    expect(v.stripTabStop).toBe(1);
  });

  it('a selection outside the shown input bank opens no deck and leaves the tab stop on the first strip', () => {
    const v = consoleSurfaceView({ ...base, selected: 5, bankId: 'inputs-17' });
    expect(v.strips.some((s) => s.selected)).toBe(false);
    expect(v.detail).toBeNull();
    expect(v.stripTabStop).toBe(17);
  });

  it('the Buses bank shows bus strips and no detail deck, since buses have no channel EQ here', () => {
    const v = consoleSurfaceView({ ...base, bankId: 'buses' });
    expect(v.strips.map((s) => s.kind)).toEqual(['bus', 'bus', 'bus']);
    expect(v.selectable).toEqual([]);
    expect(v.stripTabStop).toBeNull();
    expect(v.detail).toBeNull();
  });

  it('with nothing read yet: no banks, no strips, an unread Main and no deck', () => {
    const v = consoleSurfaceView({ ...base, channels: [], stripDetail: [], surfaces: null, selected: null });
    expect(v.banks).toEqual([]);
    expect(v.bank).toBeNull();
    expect(v.strips).toEqual([]);
    expect(v.main.fader.read).toBe(false);
    expect(v.detail).toBeNull();
  });
});
