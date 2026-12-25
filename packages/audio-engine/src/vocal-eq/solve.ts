// Deterministic vocal EQ solver: compares a vocalist's LTAS with a target curve
// and greedily fits a small, bounded set of parametric bands plus an HPF. No
// model, no randomness — the same input always gives the same suggestion.

import { GRID_FREQS, getProfile } from "../profiles/index.js";
import { bandResponseDb, eqCurveDb, hpfResponseDb, type ChannelEq, type EqBand, type HighPass, type HpfSlope } from "./peq.js";
import { estimateLowFundamentalHz, logInterp, type PersistentPeak } from "./ltas.js";

/** The built-in profile the coach targets by default. */
export const DEFAULT_VOCAL_TARGET_ID = "speech-podcast";

export interface VocalTarget {
  freqs: readonly number[];
  /** Relative shape (dB); level is ignored. */
  dbOffsets: readonly number[];
}

export function vocalTarget(profileId: string = DEFAULT_VOCAL_TARGET_ID): VocalTarget {
  const p = getProfile(profileId) ?? getProfile(DEFAULT_VOCAL_TARGET_ID)!;
  return { freqs: p.freqs, dbOffsets: p.dbOffsets };
}

export interface VocalEqLimits {
  maxBands: number;
  /** Deepest cut (negative dB). */
  maxCutDb: number;
  /** Largest boost (dB). Boosts are kept small: they eat headroom and invite feedback. */
  maxBoostDb: number;
  minQ: number;
  maxQ: number;
  /** Bands must be at least this far apart (octaves). */
  minBandSpacingOct: number;
  /** A band must improve the weighted RMS error by at least this (dB) to be kept. */
  minImprovementDb: number;
  /** Bands smaller than this (|dB|) are not worth a knob turn. */
  minGainDb: number;
  /** Fit range — below is the HPF's job, above is air the target barely constrains. */
  fitLowHz: number;
  fitHighHz: number;
  /** Shortfalls weigh less than excesses: cutting is safer than boosting live. */
  boostWeight: number;
  /** HPF sits at this fraction of the lowest sung note… */
  hpfFraction: number;
  /** …clamped to this range. */
  hpfMinHz: number;
  hpfMaxHz: number;
  hpfSlope: HpfSlope;
}

export const DEFAULT_VOCAL_LIMITS: Readonly<VocalEqLimits> = Object.freeze({
  maxBands: 4,
  maxCutDb: -6,
  maxBoostDb: 3,
  minQ: 0.7,
  maxQ: 4,
  minBandSpacingOct: 1 / 3,
  minImprovementDb: 0.15,
  minGainDb: 1,
  fitLowHz: 100,
  fitHighHz: 12000,
  boostWeight: 0.7,
  hpfFraction: 0.8,
  hpfMinHz: 60,
  hpfMaxHz: 150,
  hpfSlope: 18,
});

const Q_CANDIDATES = [0.7, 1, 1.4, 2, 2.8, 4];
/** Bands start half an octave above the HPF corner. */
const HPF_CLEARANCE_RATIO = Math.SQRT2;
const GAIN_SCALES = [1, 0.75, 0.5];

export type BandReason = "resonance" | "over-target" | "under-target" | "saved";

export interface SuggestedBand extends EqBand {
  reason: BandReason;
}

export interface VocalEqInput {
  freqs: readonly number[];
  /** Long-term average spectrum (dB) of the vocal on `freqs`. */
  ltasDb: readonly number[];
  target: VocalTarget;
  /** The channel's EQ right now, when the console is connected. */
  currentEq?: ChannelEq;
  /** True when the capture taps the channel after its EQ (e.g. a post-EQ direct out). */
  captureIsPostEq?: boolean;
  persistentPeaks?: readonly PersistentPeak[];
  /** The singer's lowest note (Hz), e.g. from a saved profile. Estimated when absent. */
  lowFundamentalHz?: number;
  /** Bands to keep as-is (a saved profile's approved EQ); the solver fits around them. */
  seedBands?: readonly EqBand[];
  limits?: Partial<VocalEqLimits>;
  /** How much each grid point counts in the fit (0 = ignore it). Absent = every point counts fully. */
  pointWeights?: readonly number[];
}

export interface VocalEqSuggestion {
  /**
   * absolute: the bands are the whole channel EQ to set (the capture is pre-EQ, or
   * the current EQ was backed out). relative: a post-EQ capture with the current
   * EQ unknown — the bands go on top of whatever the channel has.
   */
  mode: "absolute" | "relative";
  hpf: HighPass;
  bands: SuggestedBand[];
  lowFundamentalHz: number;
  /** Weighted RMS deviation from the target (dB) before and after the suggestion. */
  errorBeforeDb: number;
  errorAfterDb: number;
  /** Level-matched deviation (measured − target, dB) before, and after the bands and HPF, on `freqs`. */
  deviationDb: number[];
  predictedDeviationDb: number[];
}

function weightedMean(r: readonly number[], w: readonly number[]): number {
  let sum = 0;
  let wsum = 0;
  for (let i = 0; i < r.length; i++) {
    sum += w[i] * r[i];
    wsum += w[i];
  }
  return sum / wsum;
}

/**
 * Level-invariant weighted RMS: the weighted mean is removed first, because an
 * overall level offset is the fader's job, not the EQ's. Shortfalls (negative
 * after level matching) count `boostWeight` as much as excesses.
 */
function weightedRms(r: readonly number[], w: readonly number[], boostWeight: number): number {
  const mean = weightedMean(r, w);
  let sum = 0;
  let wsum = 0;
  for (let i = 0; i < r.length; i++) {
    if (w[i] === 0) continue;
    const d = r[i] - mean;
    sum += w[i] * (d < 0 ? boostWeight : 1) * d * d;
    wsum += w[i];
  }
  return Math.sqrt(sum / wsum);
}

function addBand(r: readonly number[], freqs: readonly number[], band: EqBand): number[] {
  return r.map((v, i) => v + bandResponseDb(band, freqs[i]));
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

function reasonFor(band: EqBand, peaks: readonly PersistentPeak[], spacing: number): BandReason {
  if (band.gainDb > 0) return "under-target";
  const onPeak = peaks.some((p) => Math.abs(Math.log2(p.freqHz / band.freqHz)) < spacing);
  return onPeak ? "resonance" : "over-target";
}

function assertPointWeights(pointWeights: readonly number[], pointCount: number): void {
  if (pointWeights.length !== pointCount) {
    throw new Error(
      `There are ${pointWeights.length} point weights but the frequency grid has ${pointCount} points; pass one weight per grid point.`,
    );
  }
  const bad = pointWeights.findIndex((w) => !(Number.isFinite(w) && w >= 0));
  if (bad !== -1) {
    throw new Error(`Point weight ${bad} is ${pointWeights[bad]}; every point weight must be finite and zero or more.`);
  }
}

/** Where the high-pass goes for a voice's lowest note, and the frequency the bands are fitted from. */
export function vocalLowEnd(lowFundamentalHz: number, limits: Partial<VocalEqLimits> = {}): { hpfHz: number; fitLowHz: number } {
  const L: VocalEqLimits = { ...DEFAULT_VOCAL_LIMITS, ...limits };
  const hpfHz = clamp(lowFundamentalHz * L.hpfFraction, L.hpfMinHz, L.hpfMaxHz);
  // The HPF owns everything up to half an octave above its corner: fitting
  // bands there would only boost what the HPF is about to remove.
  return { hpfHz, fitLowHz: Math.max(L.fitLowHz, hpfHz * HPF_CLEARANCE_RATIO) };
}

export function solveVocalEq(input: VocalEqInput): VocalEqSuggestion {
  const L: VocalEqLimits = { ...DEFAULT_VOCAL_LIMITS, ...input.limits };
  const { freqs, ltasDb } = input;
  if (ltasDb.length !== freqs.length) {
    throw new Error(
      `The vocal spectrum has ${ltasDb.length} points but the frequency grid has ${freqs.length}; pass a spectrum and grid of the same length.`,
    );
  }
  const { pointWeights } = input;
  if (pointWeights) assertPointWeights(pointWeights, freqs.length);

  const backOut = input.captureIsPostEq === true && input.currentEq !== undefined;
  const mode = input.captureIsPostEq === true && !backOut ? "relative" : "absolute";
  const eq = backOut ? eqCurveDb(input.currentEq!, freqs) : freqs.map(() => 0);
  const raw = ltasDb.map((v, i) => v - eq[i]);

  const lowFundamentalHz = input.lowFundamentalHz ?? estimateLowFundamentalHz(freqs, raw);
  const { hpfHz, fitLowHz: fitLow } = vocalLowEnd(lowFundamentalHz, L);
  const hpf: HighPass = { freqHz: hpfHz, slope: L.hpfSlope };
  const weights: number[] = freqs.map((f, i) => (f >= fitLow && f <= L.fitHighHz ? (pointWeights?.[i] ?? 1) : 0));
  const tgt = freqs.map((f) => logInterp(input.target.freqs, input.target.dbOffsets, f));
  const diff = raw.map((v, i) => v - tgt[i]);
  const wsum = weights.reduce((a, b) => a + b, 0);
  if (wsum === 0) {
    if (pointWeights) {
      throw new Error(
        `No weighted spectrum points fall between ${Math.round(fitLow)} Hz and ${L.fitHighHz} Hz; raise at least one point weight there or widen the fit range.`,
      );
    }
    throw new Error(
      `No spectrum points fall between ${L.fitLowHz} Hz and ${L.fitHighHz} Hz; widen the fit range so it covers the vocal band.`,
    );
  }
  const mean = diff.reduce((a, v, i) => a + v * weights[i], 0) / wsum;
  const deviation = diff.map((v) => v - mean);

  const seeds: SuggestedBand[] = (input.seedBands ?? []).map((b) => ({ ...b, reason: "saved" }));
  let residual = seeds.reduce((r, b) => addBand(r, freqs, b), deviation);
  const bands: SuggestedBand[] = [...seeds];
  const peaks = input.persistentPeaks ?? [];

  while (bands.length < L.maxBands) {
    const current = weightedRms(residual, weights, L.boostWeight);
    const level = weightedMean(residual, weights);
    const centeredResidual = residual.map((v) => v - level);
    const candidates = freqs
      .map((f, i) => ({ f, i, score: weights[i] * Math.abs(centeredResidual[i]) * (centeredResidual[i] < 0 ? L.boostWeight : 1) }))
      .filter((c) => c.score > 0 && bands.every((b) => Math.abs(Math.log2(b.freqHz / c.f)) >= L.minBandSpacingOct))
      .sort((a, b) => b.score - a.score);
    let best: { band: EqBand; rms: number; r: number[] } | null = null;
    for (const c of candidates.slice(0, 3)) {
      const want = clamp(-centeredResidual[c.i], L.maxCutDb, L.maxBoostDb);
      for (const scale of GAIN_SCALES) {
        const gainDb = want * scale;
        if (Math.abs(gainDb) < L.minGainDb) continue;
        for (const q of Q_CANDIDATES) {
          if (q < L.minQ || q > L.maxQ) continue;
          const band: EqBand = { type: "peq", freqHz: c.f, gainDb, q };
          const r = addBand(residual, freqs, band);
          const rms = weightedRms(r, weights, L.boostWeight);
          if (!best || rms < best.rms) best = { band, rms, r };
        }
      }
    }
    if (!best || current - best.rms < L.minImprovementDb) break;
    bands.push({ ...best.band, reason: reasonFor(best.band, peaks, L.minBandSpacingOct) });
    residual = best.r;
  }

  const finalLevel = weightedMean(residual, weights);
  return {
    mode,
    hpf,
    bands,
    lowFundamentalHz,
    errorBeforeDb: weightedRms(deviation, weights, L.boostWeight),
    errorAfterDb: weightedRms(residual, weights, L.boostWeight),
    deviationDb: deviation,
    predictedDeviationDb: residual.map((v, i) => v - finalLevel + hpfResponseDb(hpf.freqHz, hpf.slope, freqs[i])),
  };
}

// The dial grid of roundSuggestion.
export const GAIN_STEP_DB = 0.5;
export const Q_STEP = 0.1;
export const FREQ_SIG_FIGS = 3;

/** Rounds a band to values an engineer can dial: 0.5 dB, Q 0.1, 3 significant figures. */
export function roundSuggestion(band: SuggestedBand): SuggestedBand {
  // Math.round on a negative half-step rounds toward +∞; round magnitude instead so cuts and boosts mirror.
  const gain = Math.sign(band.gainDb) * Math.round(Math.abs(band.gainDb) / GAIN_STEP_DB) * GAIN_STEP_DB;
  return {
    ...band,
    freqHz: Number(band.freqHz.toPrecision(FREQ_SIG_FIGS)),
    gainDb: gain,
    q: Number((Math.round(band.q / Q_STEP) * Q_STEP).toFixed(1)),
  };
}

/** The 48-point grid the live stream reports on, re-exported for callers. */
export const VOCAL_EQ_GRID: readonly number[] = GRID_FREQS;
