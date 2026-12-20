// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// The Mixer's Console view: a digital console surface drawn from what the
// Mixer already reads (ADR-0099 read path, #1843). A bank bar pages the input
// channels sixteen at a time plus the buses; each strip shows its scribble
// strip, an EQ preview with trim, a fader with a dB scale beside a segmented
// LED meter, a dB readout and the mute state. Main LR is pinned on the right.
// The selected input opens a detail deck with trim, low cut and the 4-band
// parametric EQ. Everything here is display only: the Mixer reads the console
// and never changes it, so knobs and faders show values and selecting a strip
// or a band is the only interaction. Pure functions, no DOM.

import type {
  ConsoleChannelStateDto,
  ConsoleStripDetailDto,
  ConsoleSurfacesDto,
} from '../../../electron/ipc/api';
import { parseConsoleFreq } from '../../../electron/ipc/console-eq-signals';
import { linearToDbfs } from './rules';
import { busName, channelName, channelNumber, faderPercent, formatDb, formatReadAge } from './view-model';

// ─── Copy ────────────────────────────────────────────────────────────────────

export const CONSOLE_VIEW_LABEL = 'Console';
export const CONSOLE_BANKS_LABEL = 'Console banks';
export const BUSES_BANK_LABEL = 'Buses';
export const CHANNEL_HEADER_PREFIX = 'CH';
export const BUS_HEADER_PREFIX = 'BUS';
export const MAIN_HEADER = 'MAIN';
export const MAIN_DEFAULT_NAME = 'Main LR';
export const MASTER_TAG = 'MASTER';
export const TRIM_LABEL = 'TRIM';
export const LOW_CUT_LABEL = 'LOW CUT';
export const FREQ_LABEL = 'FREQ';
export const GAIN_LABEL = 'GAIN';
export const Q_KNOB_LABEL = 'Q';
export const EQ_LABEL = 'EQ';
export const BAND_LABEL = 'BAND';
export const MUTE_KEY = 'M';
export const MUTED_TAG = 'Muted';
export const UNREAD_VALUE = '--';
export const EQ_NOT_READ = 'EQ not read yet';
export const CONSOLE_VIEW_ONLY = 'View only. The Mixer reads the console and never changes it.';
export const CONSOLE_PICK_STRIP = 'Select an input strip to see its trim, low cut and EQ.';
export const CONSOLE_NO_CHANNELS = 'No channels read yet. Start watching the console to fill the surface.';

export function inputBankLabel(first: number, last: number): string {
  return `Inputs ${first} to ${last}`;
}

export function bandTitle(band: number): string {
  return `${BAND_LABEL} ${band}`;
}

// ─── Banks ───────────────────────────────────────────────────────────────────

export const BANK_SIZE = 16;
export const BUSES_BANK_ID = 'buses';

export interface ConsoleBank {
  id: string;
  label: string;
  kind: 'input' | 'bus';
  first: number;
  last: number;
}

/** Input banks of sixteen over the channels the console reported, then one
 *  Buses bank when any bus surface was read. */
export function consoleBanks(channelCount: number, busCount: number): ConsoleBank[] {
  const banks: ConsoleBank[] = [];
  for (let first = 1; first <= channelCount; first += BANK_SIZE) {
    const last = Math.min(first + BANK_SIZE - 1, channelCount);
    banks.push({ id: `inputs-${first}`, label: inputBankLabel(first, last), kind: 'input', first, last });
  }
  if (busCount > 0) banks.push({ id: BUSES_BANK_ID, label: BUSES_BANK_LABEL, kind: 'bus', first: 1, last: busCount });
  return banks;
}

export function activeBank(banks: readonly ConsoleBank[], id: string | null): ConsoleBank | null {
  return banks.find((b) => b.id === id) ?? banks[0] ?? null;
}

// ─── Labels ──────────────────────────────────────────────────────────────────

const HZ_PER_KHZ = 1000;
const TEN_KHZ = 10_000;
const TENTHS = 10;

function roundTenth(v: number): number {
  const r = (Math.sign(v) * Math.round(Math.abs(v) * TENTHS)) / TENTHS;
  return Math.abs(r) < Number.EPSILON ? 0 : r;
}

/** Console style frequency: "80", "1.1k", "10k". */
export function hzLabel(hz: number): string {
  if (hz < HZ_PER_KHZ) return Math.round(hz).toFixed(0);
  return `${(hz / HZ_PER_KHZ).toFixed(hz >= TEN_KHZ ? 0 : 1)}k`;
}

/** Signed one decimal dB: "+3.0", "-6.3", "0.0". */
export function dbLabel(db: number): string {
  const r = roundTenth(db);
  if (r === 0) return '0.0';
  return `${r > 0 ? '+' : ''}${r.toFixed(1)}`;
}

export function qLabel(q: number): string {
  return q.toFixed(1);
}

/** Strip readout without a unit: "-12.5", "+5.0", "0.0", "-∞", or a
 *  placeholder before the first read. */
export function faderReadout(db: number | null): string {
  if (db === null) return UNREAD_VALUE;
  if (!Number.isFinite(db)) return '-∞';
  return dbLabel(db);
}

// ─── Fader scale ─────────────────────────────────────────────────────────────

const FADER_TICK_DBS: readonly number[] = [10, 5, 0, -5, -10, -20, -30, -50, -Infinity];

export interface FaderTick {
  db: number;
  label: string;
  percent: number;
  unity: boolean;
}

/** The dB marks beside every fader, placed on the same taper as the cap. */
export const FADER_TICKS: readonly FaderTick[] = FADER_TICK_DBS.map((db) => ({
  db,
  label: Number.isFinite(db) ? (db > 0 ? `+${db}` : `${db}`) : '-∞',
  percent: faderPercent(db),
  unity: db === 0,
}));

// ─── Meters ──────────────────────────────────────────────────────────────────

export const METER_SEGMENTS = 30;
const METER_FLOOR_DBFS = -60;
const METER_SOFT_DBFS = -18;
const METER_HOT_DBFS = -6;
const SEGMENT_EPSILON = 1e-9;

export type SegmentTone = 'good' | 'soft' | 'hot';

export interface MeterSegment {
  lit: boolean;
  tone: SegmentTone;
}

function meterPosition(dbfs: number): number {
  return Math.min(1, Math.max(0, (dbfs - METER_FLOOR_DBFS) / -METER_FLOOR_DBFS));
}

function segmentIndex(position: number, n: number): number {
  return Math.floor(position * n + SEGMENT_EPSILON);
}

/** Segmented LED meter, bottom segment first, on a -60..0 dBFS scale: green,
 *  soft green from -18 dBFS, amber from -6 dBFS (red stays for real alarms).
 *  `linear` is the console's 0..1 level; null keeps the meter dark. */
export function meterSegments(linear: number | null, n: number = METER_SEGMENTS): MeterSegment[] {
  const lit = linear === null ? 0 : segmentIndex(meterPosition(linearToDbfs(linear)), n);
  const hotFrom = segmentIndex(meterPosition(METER_HOT_DBFS), n);
  const softFrom = segmentIndex(meterPosition(METER_SOFT_DBFS), n);
  return Array.from({ length: n }, (_, i) => ({
    lit: i < lit,
    tone: i >= hotFrom ? 'hot' : i >= softFrom ? 'soft' : 'good',
  }));
}

// ─── Parameter laws and knobs ────────────────────────────────────────────────

export interface Law {
  min: number;
  max: number;
  log: boolean;
}

/** X32/M32 parameter ranges for the processing controls. */
export const TRIM_LAW: Law = { min: -18, max: 18, log: false };
export const HPF_LAW: Law = { min: 20, max: 400, log: true };
export const FREQ_LAW: Law = { min: 20, max: 20_000, log: true };
export const GAIN_LAW: Law = { min: -15, max: 15, log: false };
/** Q runs from 10 at the left stop to 0.3 at the right one, as on the desk. */
export const Q_LAW: Law = { min: 10, max: 0.3, log: true };

export function lawPosition(law: Law, value: number): number {
  const lo = Math.min(law.min, law.max);
  const hi = Math.max(law.min, law.max);
  const v = Math.min(hi, Math.max(lo, value));
  const n = law.log ? Math.log(v / law.min) / Math.log(law.max / law.min) : (v - law.min) / (law.max - law.min);
  return Math.min(1, Math.max(0, n));
}

const KNOB_SWEEP_DEG = 270;
const KNOB_START_DEG = 135;
const KNOB_POINTER_START_DEG = -135;
const KNOB_CENTER = 20;
const KNOB_RADIUS = 16;
/** Side of the knob dial's square SVG viewBox. */
export const KNOB_BOX = KNOB_CENTER * 2;
const HALF_TURN_DEG = 180;
const BIPOLAR_CENTER = 0.5;
const ARC_EPSILON = 1e-6;

function knobPoint(position: number): string {
  const rad = ((KNOB_START_DEG + KNOB_SWEEP_DEG * position) * Math.PI) / HALF_TURN_DEG;
  return `${(KNOB_CENTER + KNOB_RADIUS * Math.cos(rad)).toFixed(2)} ${(KNOB_CENTER + KNOB_RADIUS * Math.sin(rad)).toFixed(2)}`;
}

/** SVG arc (40 x 40 box) along the knob's 270 degree sweep, clockwise from
 *  `from` to `to` (0..1). Empty for an empty span. */
export function knobArcPath(from: number, to: number): string {
  if (to - from < ARC_EPSILON) return '';
  const large = (to - from) * KNOB_SWEEP_DEG > HALF_TURN_DEG ? 1 : 0;
  return `M${knobPoint(from)} A${KNOB_RADIUS} ${KNOB_RADIUS} 0 ${large} 1 ${knobPoint(to)}`;
}

export interface KnobView {
  label: string;
  valueText: string;
  position: number;
  bipolar: boolean;
  active: boolean;
  track: string;
  arc: string;
  /** Pointer rotation in degrees, 0 = straight up. */
  angle: number;
}

/** A rotary knob at `position` (0..1). A bipolar knob fills from the top. */
export function knobView(label: string, valueText: string, position: number, opts: { bipolar: boolean; active: boolean }): KnobView {
  const p = Math.min(1, Math.max(0, position));
  const from = opts.bipolar ? Math.min(BIPOLAR_CENTER, p) : 0;
  const to = opts.bipolar ? Math.max(BIPOLAR_CENTER, p) : p;
  return {
    label,
    valueText,
    position: p,
    bipolar: opts.bipolar,
    active: opts.active,
    track: knobArcPath(0, 1),
    arc: knobArcPath(from, to),
    angle: KNOB_POINTER_START_DEG + KNOB_SWEEP_DEG * p,
  };
}

// ─── EQ bands ────────────────────────────────────────────────────────────────

export type EqBandKind = 'lowCut' | 'lowShelf' | 'peq' | 'veq' | 'highShelf' | 'highCut';

export interface EqBandView {
  kind: EqBandKind;
  short: string;
  freqHz: number;
  gainDb: number;
  q: number;
  usesGain: boolean;
  usesQ: boolean;
}

export const BAND_SHAPES: Readonly<Record<string, { kind: EqBandKind; short: string }>> = {
  LCut: { kind: 'lowCut', short: 'LCUT' },
  LShv: { kind: 'lowShelf', short: 'LSHV' },
  PEQ: { kind: 'peq', short: 'PEQ' },
  VEQ: { kind: 'veq', short: 'VEQ' },
  HShv: { kind: 'highShelf', short: 'HSHV' },
  HCut: { kind: 'highCut', short: 'HCUT' },
};

function makeBand(kind: EqBandKind, short: string, freqHz: number, gainDb: number, q: number): EqBandView {
  const cut = kind === 'lowCut' || kind === 'highCut';
  return { kind, short, freqHz, gainDb, q, usesGain: !cut, usesQ: kind === 'peq' || kind === 'veq' };
}

/** One console band ("PEQ", "1k09", gain, Q) for display, or null when the
 *  shape or frequency is one this view cannot read. */
export function eqBand(b: { type: string; freq: string; gain: number; q: number }): EqBandView | null {
  const shape = BAND_SHAPES[b.type];
  const freqHz = parseConsoleFreq(b.freq);
  if (!shape || freqHz === null) return null;
  return makeBand(shape.kind, shape.short, freqHz, b.gain, b.q);
}

type EqBandInput = { type: string; freq: string; gain: number; q: number };

/** Writes one warn line per key; the Console view re-renders on every meter
 *  frame, so the same unreadable band is reported once, not per frame. */
export type SurfaceWarn = (key: string, line: string) => void;

export function onceLogger(log: (line: string) => void): SurfaceWarn {
  const seen = new Set<string>();
  return (key, line) => {
    if (seen.has(key)) return;
    seen.add(key);
    log(line);
  };
}

/** A channel's console bands for display. A band this view cannot read
 *  becomes null and is reported through `warn` with a reason code. */
function readEqBands(bands: readonly EqBandInput[], channel: number, warn: SurfaceWarn | undefined): (EqBandView | null)[] {
  return bands.map((b, i) => {
    const view = eqBand(b);
    if (view === null && warn) {
      const code = BAND_SHAPES[b.type] ? 'bad-freq' : 'unknown-type';
      warn(`ch${channel}-b${i + 1}-${code}`, `console-surface: unreadable EQ band ch=${channel} band=${i + 1} code=${code}`);
    }
    return view;
  });
}

const FACTORY_Q = 2;

/** The X32 factory band layout, drawn flat before a strip's EQ is read. */
export const FACTORY_BANDS: readonly EqBandView[] = [
  makeBand('lowShelf', 'LSHV', 120, 0, FACTORY_Q),
  makeBand('peq', 'PEQ', 500, 0, FACTORY_Q),
  makeBand('peq', 'PEQ', 2000, 0, FACTORY_Q),
  makeBand('highShelf', 'HSHV', 10_000, 0, FACTORY_Q),
];

// ─── EQ response (display only) ──────────────────────────────────────────────

const SAMPLE_RATE = 48_000;
const NYQUIST_GUARD = 0.45;
const BUTTERWORTH_Q = Math.SQRT1_2;
const MIN_Q = 0.3;
const DB_PER_DECADE = 20;
const GAIN_TO_AMPLITUDE = 40;
const MAG_FLOOR = 1e-9;
const DEN_FLOOR = 1e-12;

type Coeffs = readonly [number, number, number];

function magnitudeDb(b: Coeffs, a: Coeffs, f: number): number {
  const w = (2 * Math.PI * f) / SAMPLE_RATE;
  const c1 = Math.cos(w);
  const c2 = Math.cos(2 * w);
  const s1 = Math.sin(w);
  const s2 = Math.sin(2 * w);
  const nr = b[0] + b[1] * c1 + b[2] * c2;
  const ni = -(b[1] * s1 + b[2] * s2);
  const dr = a[0] + a[1] * c1 + a[2] * c2;
  const di = -(a[1] * s1 + a[2] * s2);
  const m = Math.sqrt((nr * nr + ni * ni) / Math.max(DEN_FLOOR, dr * dr + di * di));
  return DB_PER_DECADE * Math.log10(Math.max(MAG_FLOOR, m));
}

function omega(fc: number): number {
  return (2 * Math.PI * Math.min(fc, SAMPLE_RATE * NYQUIST_GUARD)) / SAMPLE_RATE;
}

function peaking(f: number, fc: number, gain: number, q: number): number {
  const A = 10 ** (gain / GAIN_TO_AMPLITUDE);
  const w0 = omega(fc);
  const al = Math.sin(w0) / (2 * q);
  const c = -2 * Math.cos(w0);
  return magnitudeDb([1 + al * A, c, 1 - al * A], [1 + al / A, c, 1 - al / A], f);
}

function shelf(f: number, fc: number, gain: number, high: boolean): number {
  const A = 10 ** (gain / GAIN_TO_AMPLITUDE);
  const w0 = omega(fc);
  const c = Math.cos(w0);
  const s = 2 * Math.sqrt(A) * (Math.sin(w0) / 2) * Math.SQRT2;
  if (high) {
    return magnitudeDb(
      [A * (A + 1 + (A - 1) * c + s), -2 * A * (A - 1 + (A + 1) * c), A * (A + 1 + (A - 1) * c - s)],
      [A + 1 - (A - 1) * c + s, 2 * (A - 1 - (A + 1) * c), A + 1 - (A - 1) * c - s],
      f
    );
  }
  return magnitudeDb(
    [A * (A + 1 - (A - 1) * c + s), 2 * A * (A - 1 - (A + 1) * c), A * (A + 1 - (A - 1) * c - s)],
    [A + 1 + (A - 1) * c + s, -2 * (A - 1 + (A + 1) * c), A + 1 + (A - 1) * c - s],
    f
  );
}

function highPass(f: number, fc: number): number {
  const w0 = omega(fc);
  const c = Math.cos(w0);
  const al = Math.sin(w0) / (2 * BUTTERWORTH_Q);
  return magnitudeDb([(1 + c) / 2, -(1 + c), (1 + c) / 2], [1 + al, -2 * c, 1 - al], f);
}

function lowPass(f: number, fc: number): number {
  const w0 = omega(fc);
  const c = Math.cos(w0);
  const al = Math.sin(w0) / (2 * BUTTERWORTH_Q);
  return magnitudeDb([(1 - c) / 2, 1 - c, (1 - c) / 2], [1 + al, -2 * c, 1 - al], f);
}

/** One band's magnitude in dB at `f` Hz (RBJ biquads at 48 kHz). */
export function bandResponseDb(b: EqBandView, f: number): number {
  switch (b.kind) {
    case 'lowCut':
      return highPass(f, b.freqHz);
    case 'highCut':
      return lowPass(f, b.freqHz);
    case 'lowShelf':
      return shelf(f, b.freqHz, b.gainDb, false);
    case 'highShelf':
      return shelf(f, b.freqHz, b.gainDb, true);
    default:
      return peaking(f, b.freqHz, b.gainDb, Math.max(MIN_Q, b.q));
  }
}

/** The strip's combined response: the read bands while EQ is on, plus the
 *  12 dB/oct low cut when it is on. */
export function eqResponseDb(
  f: number,
  bands: readonly (EqBandView | null)[],
  eqOn: boolean,
  hpfOn: boolean,
  hpfFreqHz: number
): number {
  let total = 0;
  if (eqOn) for (const b of bands) if (b) total += bandResponseDb(b, f);
  if (hpfOn) total += highPass(f, hpfFreqHz);
  return total;
}

// ─── EQ geometry ─────────────────────────────────────────────────────────────

export const EQ_DB_RANGE = 18;
const EQ_MIN_HZ = 20;
const EQ_SPAN = 1000;
const EQ_PAD = 0.02;
const HALF = 0.5;
export const PERCENT = 100;
const COORD_DECIMALS = 2;

/** 0..1 across, log 20 Hz to 20 kHz. */
export function eqX(f: number): number {
  return Math.min(1, Math.max(0, Math.log(Math.max(EQ_MIN_HZ, f) / EQ_MIN_HZ) / Math.log(EQ_SPAN)));
}

/** 0..1 down, ±18 dB with 0 dB in the middle. */
export function eqY(db: number): number {
  const c = Math.max(-EQ_DB_RANGE, Math.min(EQ_DB_RANGE, db));
  return HALF - (c / EQ_DB_RANGE) * (HALF - EQ_PAD);
}

function freqAt(x: number): number {
  return EQ_MIN_HZ * EQ_SPAN ** x;
}

const GRID_FREQS: readonly number[] = [50, 100, 200, 500, 1000, 2000, 5000, 10_000];
const MAJOR_FREQS: ReadonlySet<number> = new Set([100, 1000, 10_000]);
const GRID_DBS: readonly number[] = [12, 6, 0, -6, -12];

export const EQ_GRID = {
  freqLines: GRID_FREQS.map((f) => ({ x: eqX(f) * PERCENT, major: MAJOR_FREQS.has(f) })),
  dbLines: GRID_DBS.map((db) => ({ y: eqY(db) * PERCENT, zero: db === 0 })),
  freqLabels: [
    { x: eqX(100) * PERCENT, label: '100' },
    { x: eqX(1000) * PERCENT, label: '1k' },
    { x: eqX(10_000) * PERCENT, label: '10k' },
  ],
  dbLabels: [
    { y: eqY(12) * PERCENT, label: '+12' },
    { y: eqY(-12) * PERCENT, label: '-12' },
  ],
} as const;

export interface EqCurveInput {
  bands: readonly (EqBandView | null)[];
  eqOn: boolean;
  hpfOn: boolean;
  hpfFreqHz: number;
}

export interface EqCurvePaths {
  line: string;
  fill: string;
}

/** SVG paths for the response in a width x height box: the curve, and the
 *  curve closed back along the 0 dB line for the fill. */
export function eqCurvePaths(input: EqCurveInput, width: number, height: number, points: number): EqCurvePaths {
  const pts: string[] = [];
  for (let i = 0; i <= points; i++) {
    const x = i / points;
    const db = eqResponseDb(freqAt(x), input.bands, input.eqOn, input.hpfOn, input.hpfFreqHz);
    pts.push(`${(x * width).toFixed(COORD_DECIMALS)} ${(eqY(db) * height).toFixed(COORD_DECIMALS)}`);
  }
  const line = `M${pts.join(' L')}`;
  const mid = (height * HALF).toFixed(COORD_DECIMALS);
  return { line, fill: `${line} L${width.toFixed(COORD_DECIMALS)} ${mid} L${(0).toFixed(COORD_DECIMALS)} ${mid} Z` };
}

// ─── Strips ──────────────────────────────────────────────────────────────────

export const THUMB_WIDTH = 100;
export const THUMB_HEIGHT = 28;
const THUMB_POINTS = 32;
export const CURVE_WIDTH = 800;
export const CURVE_HEIGHT = 190;
const CURVE_POINTS = 200;
const ACCENT_TINT = 'mxc-t-accent';

export interface ConsoleSurfaceContext {
  channels: readonly ConsoleChannelStateDto[];
  meters: readonly number[];
  metersAvailable: boolean;
  stripDetail: readonly ConsoleStripDetailDto[];
  selected: number | null;
  /** Reports an EQ band the view could not read (see onceLogger). */
  warn?: SurfaceWarn;
}

export interface StripFader {
  percent: number;
  readout: string;
  read: boolean;
}

export interface ConsoleStripView {
  key: string;
  kind: 'input' | 'bus' | 'main';
  index: number | null;
  header: string;
  name: string;
  tintClass: string;
  selectable: boolean;
  selected: boolean;
  fader: StripFader;
  /** null until the strip's on/off has been read. */
  muted: boolean | null;
  /** null for a strip the console sends no meter for. */
  meter: MeterSegment[] | null;
  processing: { read: boolean; trim: string; thumb: EqCurvePaths } | null;
}

function stripFader(db: number | null): StripFader {
  return db === null
    ? { percent: 0, readout: UNREAD_VALUE, read: false }
    : { percent: faderPercent(db), readout: faderReadout(db), read: true };
}

function tintClass(channel: ConsoleChannelStateDto): string {
  const base = channel.color.base;
  return base === null || base === 'off' ? ACCENT_TINT : `mxc-t-${base}`;
}

function curveInput(detail: ConsoleStripDetailDto | undefined, bands: readonly (EqBandView | null)[] | null): EqCurveInput {
  const hpf = detail?.preamp?.value.hpf;
  return {
    bands: bands ?? FACTORY_BANDS,
    eqOn: detail?.eq?.value.on ?? false,
    hpfOn: hpf?.on ?? false,
    hpfFreqHz: hpf?.freq ?? HPF_LAW.min,
  };
}

function trimText(detail: ConsoleStripDetailDto | undefined): string {
  const trim = detail?.preamp?.value.trim;
  return `${TRIM_LABEL} ${trim === undefined ? UNREAD_VALUE : dbLabel(trim)}`;
}

export function inputStrips(bank: ConsoleBank, ctx: ConsoleSurfaceContext): ConsoleStripView[] {
  return ctx.channels
    .filter((c) => c.index >= bank.first && c.index <= bank.last)
    .map((c) => {
      const detail = ctx.stripDetail.find((d) => d.index === c.index);
      const eq = detail?.eq?.value;
      const bands = eq ? readEqBands(eq.bands, c.index, ctx.warn) : null;
      return {
        key: `ch-${c.index}`,
        kind: 'input',
        index: c.index,
        header: `${CHANNEL_HEADER_PREFIX} ${channelNumber(c.index)}`,
        name: channelName(c, c.index),
        tintClass: tintClass(c),
        selectable: true,
        selected: ctx.selected === c.index,
        fader: stripFader(c.faderDb),
        muted: !c.on,
        meter: meterSegments(ctx.metersAvailable ? (ctx.meters[c.index - 1] ?? 0) : null),
        processing: {
          read: detail?.eq != null,
          trim: trimText(detail),
          thumb: eqCurvePaths(curveInput(detail, bands), THUMB_WIDTH, THUMB_HEIGHT, THUMB_POINTS),
        },
      };
    });
}

export function busStrips(bank: ConsoleBank, surfaces: ConsoleSurfacesDto | null): ConsoleStripView[] {
  return (surfaces?.buses ?? [])
    .filter((b) => b.index !== null && b.index >= bank.first && b.index <= bank.last)
    .map((b) => {
      const index = b.index as number;
      const mix = b.mix?.value ?? null;
      return {
        key: `bus-${index}`,
        kind: 'bus',
        index,
        header: `${BUS_HEADER_PREFIX} ${channelNumber(index)}`,
        name: busName(surfaces, index),
        tintClass: 'mxc-t-bus',
        selectable: false,
        selected: false,
        fader: stripFader(mix?.faderDb ?? null),
        muted: mix === null ? null : !mix.on,
        meter: null,
        processing: null,
      };
    });
}

export function mainStrip(surfaces: ConsoleSurfacesDto | null): ConsoleStripView {
  const main = surfaces?.main;
  const mix = main?.mix?.value ?? null;
  const name = main?.name?.value.trim() ?? '';
  return {
    key: 'main',
    kind: 'main',
    index: null,
    header: MAIN_HEADER,
    name: name === '' ? MAIN_DEFAULT_NAME : name,
    tintClass: 'mxc-t-main',
    selectable: false,
    selected: false,
    fader: stripFader(mix?.faderDb ?? null),
    muted: mix === null ? null : !mix.on,
    meter: null,
    processing: null,
  };
}

// ─── Selected channel detail ─────────────────────────────────────────────────

export const BAND_COUNT = 4;

export interface EqNodeView {
  band: number;
  /** Percent across and down the curve box. */
  x: number;
  y: number;
  selected: boolean;
}

export interface BandCardView {
  band: number;
  short: string;
  read: boolean;
  selected: boolean;
  freq: KnobView;
  gain: KnobView;
  q: KnobView;
}

export interface ConsoleDetailView {
  index: number;
  header: string;
  name: string;
  tintClass: string;
  muted: boolean;
  readout: string;
  trim: KnobView;
  lowCut: { on: boolean; freq: KnobView } | null;
  eqOn: boolean;
  eqRead: boolean;
  curve: EqCurvePaths;
  nodes: EqNodeView[];
  bands: BandCardView[];
  readAge: string | null;
  selectedBand: number;
  /** The band whose curve node is in the tab order, or null with no nodes. */
  nodeTabStop: number | null;
}

export interface ConsoleDetailInput extends ConsoleSurfaceContext {
  selectedBand: number;
  now: number;
}

function bandCard(band: number, b: EqBandView | null, selected: boolean): BandCardView {
  if (!b) {
    const off = (label: string) => knobView(label, UNREAD_VALUE, 0, { bipolar: false, active: false });
    return { band, short: UNREAD_VALUE, read: false, selected, freq: off(FREQ_LABEL), gain: off(GAIN_LABEL), q: off(Q_KNOB_LABEL) };
  }
  return {
    band,
    short: b.short,
    read: true,
    selected,
    freq: knobView(FREQ_LABEL, hzLabel(b.freqHz), lawPosition(FREQ_LAW, b.freqHz), { bipolar: false, active: true }),
    gain: knobView(GAIN_LABEL, dbLabel(b.gainDb), lawPosition(GAIN_LAW, b.gainDb), { bipolar: true, active: b.usesGain }),
    q: knobView(Q_KNOB_LABEL, qLabel(b.q), lawPosition(Q_LAW, b.q), { bipolar: false, active: b.usesQ }),
  };
}

/** The detail deck for the selected input channel, or null with none. */
export function consoleDetail(input: ConsoleDetailInput): ConsoleDetailView | null {
  if (input.selected === null) return null;
  const channel = input.channels.find((c) => c.index === input.selected);
  if (!channel) return null;
  const detail = input.stripDetail.find((d) => d.index === channel.index);
  const preamp = detail?.preamp?.value ?? null;
  const eq = detail?.eq ?? null;
  const read = eq ? readEqBands(eq.value.bands, channel.index, input.warn) : null;
  const bands = Array.from({ length: BAND_COUNT }, (_, i) => read?.[i] ?? null);
  const curve = eqCurvePaths(curveInput(detail, read), CURVE_WIDTH, CURVE_HEIGHT, CURVE_POINTS);
  const nodes = bands.flatMap((b, i) =>
    b
      ? [{ band: i + 1, x: eqX(b.freqHz) * PERCENT, y: (b.usesGain ? eqY(b.gainDb) : HALF) * PERCENT, selected: input.selectedBand === i + 1 }]
      : []
  );
  return {
    index: channel.index,
    header: `${CHANNEL_HEADER_PREFIX} ${channelNumber(channel.index)}`,
    name: channelName(channel, channel.index),
    tintClass: tintClass(channel),
    muted: !channel.on,
    readout: formatDb(channel.faderDb),
    trim: preamp
      ? knobView(TRIM_LABEL, `${dbLabel(preamp.trim)} dB`, lawPosition(TRIM_LAW, preamp.trim), { bipolar: true, active: true })
      : knobView(TRIM_LABEL, UNREAD_VALUE, BIPOLAR_CENTER, { bipolar: true, active: false }),
    lowCut: preamp
      ? {
          on: preamp.hpf.on,
          freq: knobView(FREQ_LABEL, `${hzLabel(preamp.hpf.freq)} Hz`, lawPosition(HPF_LAW, preamp.hpf.freq), { bipolar: false, active: preamp.hpf.on }),
        }
      : null,
    eqOn: eq?.value.on ?? false,
    eqRead: eq !== null,
    curve,
    nodes,
    bands: bands.map((b, i) => bandCard(i + 1, b, input.selectedBand === i + 1)),
    readAge: eq ? formatReadAge(eq.readAt, input.now) : null,
    selectedBand: input.selectedBand,
    nodeTabStop: tabStop(nodes.map((n) => n.band), input.selectedBand),
  };
}

// ─── Whole surface ───────────────────────────────────────────────────────────

export interface ConsoleSurfaceInput extends ConsoleSurfaceContext {
  surfaces: ConsoleSurfacesDto | null;
  bankId: string | null;
  band: number;
  now: number;
}

export interface ConsoleSurfaceView {
  banks: ConsoleBank[];
  bank: ConsoleBank | null;
  strips: ConsoleStripView[];
  /** Channel indices in the shown bank that can be selected, left to right. */
  selectable: number[];
  /** The strip whose button is in the tab order, or null with none. */
  stripTabStop: number | null;
  main: ConsoleStripView;
  detail: ConsoleDetailView | null;
}

export function consoleSurfaceView(input: ConsoleSurfaceInput): ConsoleSurfaceView {
  const lastChannel = input.channels.reduce((n, c) => Math.max(n, c.index), 0);
  const lastBus = (input.surfaces?.buses ?? []).reduce((n, b) => Math.max(n, b.index ?? 0), 0);
  const banks = consoleBanks(lastChannel, lastBus);
  const bank = activeBank(banks, input.bankId);
  const strips = bank === null ? [] : bank.kind === 'input' ? inputStrips(bank, input) : busStrips(bank, input.surfaces);
  const selectable = strips.flatMap((s) => (s.selectable && s.index !== null ? [s.index] : []));
  // The deck follows a strip on screen; a selection in another bank opens none.
  const shown = strips.some((s) => s.selected);
  return {
    banks,
    bank,
    strips,
    selectable,
    stripTabStop: tabStop(selectable, input.selected),
    main: mainStrip(input.surfaces),
    detail: shown ? consoleDetail({ ...input, selectedBand: input.band }) : null,
  };
}

// ─── Keyboard ────────────────────────────────────────────────────────────────

/** The next selection for an arrow, Home or End key over `ids`, or null when
 *  the key is not a stepping key. */
export function stepSelection(ids: readonly number[], current: number | null, key: string): number | null {
  if (ids.length === 0) return null;
  const at = current === null ? -1 : ids.indexOf(current);
  switch (key) {
    case 'Home':
      return ids[0];
    case 'End':
      return ids[ids.length - 1];
    case 'ArrowRight':
      return at < 0 ? ids[0] : ids[Math.min(ids.length - 1, at + 1)];
    case 'ArrowLeft':
      return at < 0 ? ids[0] : ids[Math.max(0, at - 1)];
    default:
      return null;
  }
}

/** The one id in a roving tab group that takes Tab focus: the current one
 *  when it is shown, otherwise the first, or null for an empty group. */
export function tabStop(ids: readonly number[], current: number | null): number | null {
  if (current !== null && ids.includes(current)) return current;
  return ids[0] ?? null;
}

/** Band 2 starts selected, as in Booth Brain. */
export const DEFAULT_CONSOLE_BAND = 2;

/** The four EQ bands, for keyboard stepping across the band cards. */
export const BAND_IDS: readonly number[] = Array.from({ length: BAND_COUNT }, (_, i) => i + 1);
