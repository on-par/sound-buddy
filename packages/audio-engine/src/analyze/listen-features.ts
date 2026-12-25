import type { ChannelWindowData } from "../stream/types.js";
import { GRID_FREQS, GRID_POINTS } from "../profiles/index.js";
import { bandEnergy } from "./spectral.js";
import { amplitudeToDbfs, peakMinusRmsDb } from "./levels.js";

export interface ListenBand {
  low: number;
  high: number;
}

export const LISTEN_BODY_BAND_HZ: Readonly<ListenBand> = Object.freeze({ low: 500, high: 2000 });
export const LISTEN_PRESENCE_BAND_HZ: Readonly<ListenBand> = Object.freeze({ low: 2000, high: 5000 });
export const LISTEN_LOW_BAND_HZ: Readonly<ListenBand> = Object.freeze({ low: 60, high: 250 });
export const LISTEN_MUD_BAND_HZ: Readonly<ListenBand> = Object.freeze({ low: 250, high: 500 });

export const LISTEN_FFT_SIZE = 4096;
export const LISTEN_MIN_FFT_SIZE = 32;
export const LISTEN_FFT_HOP_DIVISOR = 4;
export const LISTEN_SILENCE_FLOOR_DB = -120;
export const LISTEN_MIN_AMPLITUDE = 1e-10;
export const LISTEN_FLATNESS_AMIN = 1e-10;

export const LISTEN_ONSET_FRAME_SECONDS = 0.01;
export const LISTEN_ONSET_RISE_DB = 6;
export const LISTEN_ONSET_FLOOR_DBFS = -60;

export const LISTEN_HISTORY_BLOCKS = 60;
export const LISTEN_SHORT_TERM_BLOCKS = 3;
export const LISTEN_ABSOLUTE_GATE_DBFS = -70;
export const LISTEN_INTEGRATED_RELATIVE_GATE_DB = 10;
export const LISTEN_LRA_RELATIVE_GATE_DB = 20;
export const LISTEN_LRA_LOW_PERCENTILE = 0.1;
export const LISTEN_LRA_HIGH_PERCENTILE = 0.95;
const LEVEL_PERCENTILES = Object.freeze({ p10: 0.1, p50: 0.5, p90: 0.9, p99: 0.99 });

export interface ListenBlockSummary {
  meanSquare: number;
  peakDbfs: number;
}

export interface ListenHistory {
  blocks: readonly ListenBlockSummary[];
  lastEnvelopeDbfs: number | null;
}

export const EMPTY_LISTEN_HISTORY: ListenHistory = Object.freeze({ blocks: Object.freeze([]), lastEnvelopeDbfs: null });

export interface ListenBlockInput {
  peakDbfs: number;
  meanSquare: number;
  curve: readonly number[] | null;
  envelopeDbfs: readonly number[];
  durationSec: number;
}

export interface ListenFeatures {
  crestDb: number | null;
  psrDb: number | null;
  plrDb: number | null;
  lraDb: number;
  spectralFlatness: number | null;
  presenceToBodyDb: number | null;
  lowToBodyDb: number | null;
  mudToBodyDb: number | null;
  transientDensityPerSec: number;
}

export type ListenTick = Pick<ChannelWindowData, "peak" | "rms" | "curve">;

/** Percentiles of the short-term level over the active part of a pass (dBFS), plus its crest. */
export interface ListenLevelDistribution {
  p10Dbfs: number;
  p50Dbfs: number;
  p90Dbfs: number;
  p99Dbfs: number;
  /** Loudest peak minus mean active RMS, or null when either is unreadable. */
  crestDb: number | null;
}

export interface ListenFeatureResult {
  features: ListenFeatures;
  history: ListenHistory;
}

function finiteOrNull(value: number): number | null {
  return Number.isFinite(value) ? value : null;
}

function meanOf(values: readonly number[]): number {
  if (values.length === 0) return 0;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

export function powerToDb(power: number): number {
  return power > 0 ? 10 * Math.log10(power) : -Infinity;
}

export function dbToPower(db: number): number {
  return Number.isNaN(db) ? 0 : Math.pow(10, db / 10);
}

export function crestFactorDb(peakDbfs: number, rmsDbfs: number): number | null {
  return finiteOrNull(peakMinusRmsDb(peakDbfs, rmsDbfs));
}

export function spectralFlatness(curve: readonly number[] | null): number | null {
  if (curve === null || curve.length === 0) return null;
  let logSum = 0;
  let sum = 0;
  for (const db of curve) {
    const p = Math.max(LISTEN_FLATNESS_AMIN, dbToPower(db));
    logSum += Math.log(p);
    sum += p;
  }
  return Math.exp(logSum / curve.length) / (sum / curve.length);
}

export function bandRatioDb(curve: readonly number[] | null, band: ListenBand, reference: ListenBand): number | null {
  if (curve === null) return null;
  const grid = { freqs: GRID_FREQS, db: [...curve] };
  return finiteOrNull(bandEnergy(grid, band.low, band.high) - bandEnergy(grid, reference.low, reference.high));
}

export function countOnsets(envelopeDbfs: readonly number[]): number {
  let onsets = 0;
  for (let i = 1; i < envelopeDbfs.length; i++) {
    const level = envelopeDbfs[i];
    if (level >= LISTEN_ONSET_FLOOR_DBFS && level - envelopeDbfs[i - 1] >= LISTEN_ONSET_RISE_DB) onsets += 1;
  }
  return onsets;
}

export function transientDensity(envelopeDbfs: readonly number[], durationSec: number): number {
  return durationSec > 0 ? countOnsets(envelopeDbfs) / durationSec : 0;
}

export function shortTermLoudnessDb(blocks: readonly ListenBlockSummary[]): number {
  return powerToDb(meanOf(blocks.slice(-LISTEN_SHORT_TERM_BLOCKS).map((b) => b.meanSquare)));
}

function gateLevels(levels: readonly number[], relativeGateDb: number): number[] {
  const absolute = levels.filter((l) => l > LISTEN_ABSOLUTE_GATE_DBFS);
  const relative = powerToDb(meanOf(absolute.map(dbToPower))) - relativeGateDb;
  return absolute.filter((l) => l > relative);
}

export function integratedLoudnessDb(blocks: readonly ListenBlockSummary[]): number {
  const gated = gateLevels(blocks.map((b) => powerToDb(b.meanSquare)), LISTEN_INTEGRATED_RELATIVE_GATE_DB);
  return powerToDb(meanOf(gated.map(dbToPower)));
}

function percentile(sorted: readonly number[], fraction: number): number {
  const pos = fraction * (sorted.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function shortTermSeries(blocks: readonly ListenBlockSummary[]): number[] {
  const series: number[] = [];
  for (let end = Math.min(LISTEN_SHORT_TERM_BLOCKS, blocks.length); end <= blocks.length; end++) {
    series.push(shortTermLoudnessDb(blocks.slice(Math.max(0, end - LISTEN_SHORT_TERM_BLOCKS), end)));
  }
  return series;
}

export function loudnessRangeDb(blocks: readonly ListenBlockSummary[]): number {
  const gated = gateLevels(shortTermSeries(blocks), LISTEN_LRA_RELATIVE_GATE_DB).sort((a, b) => a - b);
  if (gated.length === 0) return 0;
  return percentile(gated, LISTEN_LRA_HIGH_PERCENTILE) - percentile(gated, LISTEN_LRA_LOW_PERCENTILE);
}

export function extractListenFeatures(input: ListenBlockInput, history: ListenHistory = EMPTY_LISTEN_HISTORY): ListenFeatureResult {
  const blocks = [...history.blocks, { meanSquare: input.meanSquare, peakDbfs: input.peakDbfs }].slice(-LISTEN_HISTORY_BLOCKS);
  const envelope = history.lastEnvelopeDbfs === null ? input.envelopeDbfs : [history.lastEnvelopeDbfs, ...input.envelopeDbfs];
  const lastEnvelopeDbfs = input.envelopeDbfs.length > 0 ? input.envelopeDbfs[input.envelopeDbfs.length - 1] : history.lastEnvelopeDbfs;
  const rmsDbfs = amplitudeToDbfs(Math.sqrt(input.meanSquare));
  const loudestPeak = Math.max(...blocks.map((b) => b.peakDbfs));
  return {
    features: {
      crestDb: crestFactorDb(input.peakDbfs, rmsDbfs),
      psrDb: finiteOrNull(input.peakDbfs - shortTermLoudnessDb(blocks)),
      plrDb: finiteOrNull(loudestPeak - integratedLoudnessDb(blocks)),
      lraDb: loudnessRangeDb(blocks),
      spectralFlatness: spectralFlatness(input.curve),
      presenceToBodyDb: bandRatioDb(input.curve, LISTEN_PRESENCE_BAND_HZ, LISTEN_BODY_BAND_HZ),
      lowToBodyDb: bandRatioDb(input.curve, LISTEN_LOW_BAND_HZ, LISTEN_BODY_BAND_HZ),
      mudToBodyDb: bandRatioDb(input.curve, LISTEN_MUD_BAND_HZ, LISTEN_BODY_BAND_HZ),
      transientDensityPerSec: transientDensity(envelope, input.durationSec),
    },
    history: { blocks, lastEnvelopeDbfs },
  };
}

function fftInPlace(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const angle = (-2 * Math.PI) / len;
    const wr = Math.cos(angle);
    const wi = Math.sin(angle);
    const half = len >> 1;
    for (let start = 0; start < n; start += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < half; k++) {
        const a = start + k;
        const b = a + half;
        const xr = re[b] * cr - im[b] * ci;
        const xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr;
        im[b] = im[a] - xi;
        re[a] += xr;
        im[a] += xi;
        const nr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = nr;
      }
    }
  }
}

function fftSizeFor(length: number): number {
  const cap = Math.min(length, LISTEN_FFT_SIZE);
  let size = 1;
  while (size * 2 <= cap) size *= 2;
  return size;
}

function gridEdges(): number[] {
  const mids = GRID_FREQS.slice(1).map((f, i) => Math.sqrt(GRID_FREQS[i] * f));
  const first = (GRID_FREQS[0] * GRID_FREQS[0]) / mids[0];
  const last = (GRID_FREQS[GRID_POINTS - 1] * GRID_FREQS[GRID_POINTS - 1]) / mids[mids.length - 1];
  return [first, ...mids, last];
}

function amplitudeDb(power: number): number {
  if (power <= 0) return LISTEN_SILENCE_FLOOR_DB;
  return 20 * Math.log10(Math.max(Math.sqrt(power), LISTEN_MIN_AMPLITUDE));
}

function curveFromPower(power: Float64Array, binHz: number): number[] {
  const edges = gridEdges();
  const lastBin = power.length - 1;
  return GRID_FREQS.map((center, i) => {
    let sum = 0;
    let count = 0;
    for (let k = Math.ceil(edges[i] / binHz); k <= lastBin && k * binHz < edges[i + 1]; k++) {
      sum += power[k];
      count += 1;
    }
    const bandPower = count > 0 ? sum / count : power[Math.min(lastBin, Math.round(center / binHz))];
    return amplitudeDb(bandPower);
  });
}

export function pcmGridCurve(samples: ArrayLike<number>, sampleRate: number): number[] | null {
  const size = fftSizeFor(samples.length);
  if (size < LISTEN_MIN_FFT_SIZE) return null;
  const hop = size / LISTEN_FFT_HOP_DIVISOR;
  const window = new Float64Array(size);
  let windowSum = 0;
  for (let i = 0; i < size; i++) {
    window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size);
    windowSum += window[i];
  }
  const scale = 1 / (windowSum * windowSum);
  const bins = size / 2 + 1;
  const power = new Float64Array(bins);
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  let frames = 0;
  for (let start = 0; start + size <= samples.length; start += hop) {
    for (let i = 0; i < size; i++) {
      re[i] = samples[start + i] * window[i];
      im[i] = 0;
    }
    fftInPlace(re, im);
    for (let k = 0; k < bins; k++) power[k] += (re[k] * re[k] + im[k] * im[k]) * scale;
    frames += 1;
  }
  for (let k = 0; k < bins; k++) power[k] /= frames;
  return curveFromPower(power, sampleRate / size);
}

function frameEnvelope(samples: ArrayLike<number>, sampleRate: number): number[] {
  const frame = Math.max(1, Math.round(sampleRate * LISTEN_ONSET_FRAME_SECONDS));
  const envelope: number[] = [];
  for (let start = 0; start < samples.length; start += frame) {
    let peak = 0;
    const end = Math.min(samples.length, start + frame);
    for (let i = start; i < end; i++) peak = Math.max(peak, Math.abs(samples[i]));
    envelope.push(amplitudeToDbfs(peak));
  }
  return envelope;
}

export function pcmBlockInput(samples: ArrayLike<number>, sampleRate: number): ListenBlockInput {
  let peak = 0;
  let sumSquares = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    peak = Math.max(peak, Math.abs(s));
    sumSquares += s * s;
  }
  return {
    peakDbfs: amplitudeToDbfs(peak),
    meanSquare: samples.length > 0 ? sumSquares / samples.length : 0,
    curve: pcmGridCurve(samples, sampleRate),
    envelopeDbfs: frameEnvelope(samples, sampleRate),
    durationSec: samples.length / sampleRate,
  };
}

export function extractPcmListenFeatures(
  samples: ArrayLike<number>,
  sampleRate: number,
  history: ListenHistory = EMPTY_LISTEN_HISTORY,
): ListenFeatureResult {
  return extractListenFeatures(pcmBlockInput(samples, sampleRate), history);
}

export function tickBlockInput(ticks: readonly ListenTick[], durationSec: number): ListenBlockInput {
  const curves = ticks
    .map((t) => t.curve)
    .filter((c): c is number[] => Array.isArray(c) && c.length === GRID_POINTS);
  const curve = curves.length === 0 ? null : GRID_FREQS.map((_, i) => powerToDb(meanOf(curves.map((c) => dbToPower(c[i])))));
  const peaks = ticks.map((t) => t.peak);
  return {
    peakDbfs: Math.max(...peaks),
    meanSquare: meanOf(ticks.map((t) => dbToPower(t.rms))),
    curve,
    envelopeDbfs: peaks,
    durationSec,
  };
}

export function extractTickListenFeatures(
  ticks: readonly ListenTick[],
  durationSec: number,
  history: ListenHistory = EMPTY_LISTEN_HISTORY,
): ListenFeatureResult {
  return extractListenFeatures(tickBlockInput(ticks, durationSec), history);
}

/**
 * Level distribution of one pass, or null when nothing in it was active. Only
 * the absolute gate applies: a relative gate would drop the bleed between hits,
 * which is what a noise gate has to be set against.
 */
export function levelDistribution(ticks: readonly Pick<ListenTick, "peak" | "rms">[]): ListenLevelDistribution | null {
  const isActive = (dbfs: number): boolean => dbfs > LISTEN_ABSOLUTE_GATE_DBFS;
  const blocks = ticks.map((t) => ({ meanSquare: dbToPower(t.rms), peakDbfs: t.peak }));
  const levels = shortTermSeries(blocks).filter(isActive).sort((a, b) => a - b);
  if (levels.length === 0) return null;
  const active = ticks.filter((t) => isActive(t.rms));
  const activeRmsDbfs = powerToDb(meanOf(active.map((t) => dbToPower(t.rms))));
  const loudestPeak = active.reduce((peak, t) => Math.max(peak, t.peak), -Infinity);
  return {
    p10Dbfs: percentile(levels, LEVEL_PERCENTILES.p10),
    p50Dbfs: percentile(levels, LEVEL_PERCENTILES.p50),
    p90Dbfs: percentile(levels, LEVEL_PERCENTILES.p90),
    p99Dbfs: percentile(levels, LEVEL_PERCENTILES.p99),
    crestDb: crestFactorDb(loudestPeak, activeRmsDbfs),
  };
}
