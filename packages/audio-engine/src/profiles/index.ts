// Ideal EQ profiles + level-invariant comparison (PRD 05).
//
// A profile is a *relative* target shape on the same fixed log-frequency grid as
// {@link SpectrumCurve} (48 points, 20 Hz–20 kHz). `dbOffsets` encodes tilt/shape
// only — never absolute level. Comparison level-matches the measured curve to the
// target (mean-subtraction) before taking the per-point deviation, so raising a
// mix's overall gain leaves the deviation shape and match score unchanged.
//
// Shipped here as a typed module rather than raw JSON: ESM (`module: Node16`) JSON
// imports need per-Node import attributes plus a dist-copy step, which is brittle.
// The data is still static and versioned in packages/audio-engine/src/profiles/,
// and is the single source of truth mirrored by the renderer's inline copy.

import type { ContentType } from "../types.js";
import { BAND_METADATA, type BandKey } from "../bands.js";

export interface IdealProfile {
  id: string;
  label: string;
  /** One-line description surfaced in the UI. */
  description: string;
  /** Center frequency per grid point (Hz); equals {@link GRID_FREQS}. */
  freqs: number[];
  /** Relative target shape (dB), level-invariant. Same length as `freqs`. */
  dbOffsets: number[];
}

/** Named 7-band region of the spectrum, matching the legacy meter bands. */
export interface BandDeviation {
  band: string;
  label: string;
  /** Mean deviation (measured − target, dB) across the band's grid points. */
  deviation: number;
}

export interface ProfileComparison {
  profileId: string;
  /** Per-grid-point deviation (measured − target, dB) after level-matching. */
  deviation: number[];
  /** 0–100; 100 = perfect match. `100 − PENALTY_PER_DB × weighted-RMS deviation`. */
  matchScore: number;
  /** Mean deviation per named band (for the report card). */
  bands: BandDeviation[];
  /** Most over-target band (largest positive mean deviation), or null if none. */
  topOver: BandDeviation | null;
  /** Most under-target band (largest negative mean deviation), or null if none. */
  topUnder: BandDeviation | null;
}

/** Number of grid points — matches spectrum.py's GRID_POINTS. */
export const GRID_POINTS = 48;

/**
 * Fixed log-spaced grid, 20 Hz → 20 kHz. Mirrors `np.geomspace(20, 20000, 48)`
 * in packages/audio-engine/scripts/spectrum.py — `freq[i] = 20 · 1000^(i/47)`.
 */
export const GRID_FREQS: number[] = Array.from(
  { length: GRID_POINTS },
  (_, i) => 20 * Math.pow(1000, i / (GRID_POINTS - 1)),
);

// ── Named bands (mirror the legacy 7-band meters) ─────────────────────────────
const BANDS: Array<{ band: string; label: string; lo: number; hi: number }> = BAND_METADATA.map((b) => ({
  band: b.key,
  label: b.label,
  lo: b.lo,
  hi: b.hi,
}));

// ── Shape helpers (evaluated on GRID_FREQS to build dbOffsets) ─────────────────
const log2 = (f: number) => Math.log2(f);
const clamp01 = (x: number) => Math.max(0, Math.min(1, x));

/** Gaussian bell in log-frequency. `bw` is the std-dev in octaves. */
function bell(centerHz: number, gainDb: number, bw: number) {
  return (f: number) => gainDb * Math.exp(-0.5 * Math.pow((log2(f) - log2(centerHz)) / bw, 2));
}

/** Low shelf: full `gainDb` well below `cornerHz`, 0 well above (smoothstep). */
function lowShelf(cornerHz: number, gainDb: number, widthOct = 1.5) {
  return (f: number) => {
    const t = clamp01((log2(cornerHz) - log2(f)) / (2 * widthOct) + 0.5);
    return gainDb * (t * t * (3 - 2 * t));
  };
}

/** High shelf: full `gainDb` well above `cornerHz`, 0 well below (smoothstep). */
function highShelf(cornerHz: number, gainDb: number, widthOct = 1.5) {
  return (f: number) => {
    const t = clamp01((log2(f) - log2(cornerHz)) / (2 * widthOct) + 0.5);
    return gainDb * (t * t * (3 - 2 * t));
  };
}

function shapeOn(base: number[], ...terms: Array<(f: number) => number>): number[] {
  return GRID_FREQS.map((f, i) => {
    const sum = terms.reduce((acc, term) => acc + term(f), base[i]);
    return Math.round(sum * 100) / 100;
  });
}

function centeredOnGrid(values: number[]): number[] {
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  return values.map((v) => Math.round((v - mean) * 100) / 100);
}

// Long term average speech spectrum: Byrne et al. 1994, JASA 96(4), Table II, combined
// male and female column at 70 dB SPL, one third octave band levels in dB. See ADR 0169.
export const BYRNE_1994_LTASS_THIRD_OCTAVE_DB:ReadonlyArray<readonly [number, number]> = [
  [63, 38.6], [80, 43.5], [100, 54.4], [125, 57.7], [160, 56.8], [200, 60.2], [250, 60.3], [315, 59.0],
  [400, 62.1], [500, 62.1], [630, 60.5], [800, 56.8], [1000, 53.7], [1250, 53.0], [1600, 52.0], [2000, 48.7],
  [2500, 48.1], [3150, 46.8], [4000, 45.6], [5000, 44.5], [6300, 44.3], [8000, 43.7], [10000, 43.4],
  [12500, 41.3], [16000, 40.7],
];

// A one third octave band level minus 10*log10(centre Hz) is a per Hz density, the same
// basis as the analysed curve. Interpolated on the grid in log frequency, held flat past
// the table ends, then centred on the grid mean.
export function densityOffsetsFromThirdOctave(table: ReadonlyArray<readonly [number, number]>): number[] {
  const points = table.map(([hz, level]) => [log2(hz), level - 10 * Math.log10(hz)] as const);
  const first = points[0];
  const last = points[points.length - 1];
  const densityAt = (hz: number): number => {
    const x = log2(hz);
    if (x <= first[0]) return first[1];
    if (x >= last[0]) return last[1];
    let i = 1;
    while (points[i][0] < x) i += 1;
    const [x0, y0] = points[i - 1];
    const [x1, y1] = points[i];
    return y0 + ((x - x0) / (x1 - x0)) * (y1 - y0);
  };
  return centeredOnGrid(GRID_FREQS.map(densityAt));
}

export const LTASS_DENSITY_OFFSETS: number[] = densityOffsetsFromThirdOctave(BYRNE_1994_LTASS_THIRD_OCTAVE_DB);

// Pink noise has equal energy per octave, so its per Hz density falls 10*log10(f), about
// 3 dB per octave. The balanced music target. See ADR 0169.
export const PINK_DENSITY_OFFSETS:number[] = centeredOnGrid(GRID_FREQS.map((f) => -10 * Math.log10(f)));

// ── Built-in profiles ─────────────────────────────────────────────────────────
export const PROFILES: IdealProfile[] = [
  {
    id: "flat",
    label: "Flat",
    description: "Neutral reference — no target tilt.",
    freqs: GRID_FREQS,
    dbOffsets: GRID_FREQS.map(() => 0),
  },
  {
    id: "music-fullrange",
    label: "Music – Balanced",
    description: "Balanced mix: gentle low warmth and a soft presence lift.",
    freqs: GRID_FREQS,
    dbOffsets: shapeOn(
      PINK_DENSITY_OFFSETS,
      lowShelf(120, 3, 1.5), // low-end warmth
      bell(4500, 2.5, 1.1), // presence lift
      highShelf(12000, -1.5, 1.2), // gentle air roll-off
    ),
  },
  {
    id: "worship-service",
    label: "Worship – Classic",
    description: "Reference target captured from a full worship service mix.",
    freqs: GRID_FREQS,
    dbOffsets: [
      3.0, 3.0, 3.0, 15.0, 15.0, 18, 18, 18, 18, 18, 16.0, 13.5, 11.0, 11.5, 12.5, 10.5, 8.0,
      8.5, 9.0, 8.0, 5.5, 4.0, 2.5, 7.0, 6.5, 5.5, 6.0, 2.0, 2.0, 1.0, -1.5, -3.0, -6.0, -8.0,
      -10.0, -13.5, -15.5, -14.0, -14.0, -14.5, -17.0, -17.0, -17.0, -18, -18, -18, -18, -18,
    ],
  },
  {
    // Provenance: measured on the iPad mic at FOH from a mix Patrick called good-sounding
    // (Oct 11 2026 reference recording, #1725): long-term spectrum on this
    // grid, in the dbOffsets convention. iOS uses it as the Music auto target;
    // the Mac live default stays worship-service. Advisory tolerances for
    // reading it (the coach keeps its global 3 dB threshold): +/-3 dB from
    // 250 Hz to 6 kHz, +/-4 dB at 100-250 Hz and 6-12 kHz, +/-6 dB below
    // 100 Hz and above 12 kHz, where iPad mic roll-off and the recording's
    // AAC low-pass make the measurement less trustworthy.
    id: "worship-room",
    label: "Worship – Full Band",
    description: "Shape of a good-sounding full-band worship mix (Oct 11 2026 reference).",
    freqs: GRID_FREQS,
    dbOffsets: [
      -8.0, -7.5, -6.0, -3.5, -1.0, 1.5, 4.0, 6.5, 9.0, 11.0, 12.0, 12.0, 10.5, 8.5, 6.5, 5.5, 4.5, 4.0, 4.0,
      4.5, 4.5, 4.5, 4.5, 4.5, 3.5, 2.5, 1.0, -0.5, -2.0, -3.5, -5.5, -7.5, -11.0, -13.5, -16.5, -19.0, -21.0,
      -22.5, -23.5, -24.5, -26.0, -27.0, -28.5, -30.0, -31.5, -33.0, -34.5, -35.0,
    ],
  },
  {
    id: "speech-podcast",
    label: "Speech – Clear Voice",
    description: "Intelligibility: high-pass tilt, 2–5 kHz presence bump.",
    freqs: GRID_FREQS,
    dbOffsets: shapeOn(
      LTASS_DENSITY_OFFSETS,
      lowShelf(100, -3, 1.0), // gentle rumble cut
      bell(3000, 2, 1.0), // intelligibility bump
    ),
  },
  {
    id: "broadcast",
    label: "Speech – Broadcast",
    description: "Loudness-normalized speech: controlled lows, gentle presence.",
    freqs: GRID_FREQS,
    dbOffsets: [...LTASS_DENSITY_OFFSETS],
  },
];

const BY_ID = new Map(PROFILES.map((p) => [p.id, p]));

export function getProfile(id: string | undefined | null): IdealProfile | undefined {
  return id ? BY_ID.get(id) : undefined;
}

/**
 * Default profile id for a content classification (PRD 04 → 05). Speech maps to
 * the podcast target, music/mixed to the worship-service target, everything else to flat.
 */
export function defaultProfileForContentType(ct: ContentType | undefined): string {
  switch (ct) {
    case "speech":
      return "speech-podcast";
    case "music":
    case "mixed":
      return "worship-service";
    default:
      return "flat";
  }
}

/**
 * Default profile for a LIVE capture, which carries no content classifier (the
 * stream path never runs the speech/music classifier). Before this, Auto fell
 * through defaultProfileForContentType(undefined) to "flat", so a live mix was
 * judged against a flat reference — and any full-range music reads bass-heavy
 * against flat. A church's live feed is a worship service, so Auto resolves to
 * the same target Auto already picks for music/mixed files.
 */
export const LIVE_CAPTURE_DEFAULT_PROFILE_ID = "worship-service";

export function defaultProfileForLiveCapture(): string {
  return LIVE_CAPTURE_DEFAULT_PROFILE_ID;
}

// ── 7-band targets ────────────────────────────────────────────────────────────

/** Relative target level per legacy meter band (dB), derived from a profile. */
export type BandTargets = Record<BandKey, number>;

/** Linear-frequency samples taken per band when reducing a profile to a band
 *  target. The measured band levels are mean power over the FFT's uniformly
 *  spaced bins, so the profile is sampled the same way (uniform in Hz) rather
 *  than on its own log grid — otherwise a wide band like brilliance would be
 *  weighted toward its low edge. */
const BAND_TARGET_SAMPLES = 256;

/** Linear interpolation of a profile's dB shape in log-frequency, clamped to the
 *  grid's end values outside it. Non-finite offsets are skipped (treated as a
 *  gap), mirroring finiteMean's tolerance for silence floors. */
function profileDbAt(profile: { freqs: number[]; dbOffsets: number[] }, hz: number): number | null {
  const { freqs, dbOffsets } = profile;
  const n = freqs.length;
  if (hz <= freqs[0]) return Number.isFinite(dbOffsets[0]) ? dbOffsets[0] : null;
  if (hz >= freqs[n - 1]) return Number.isFinite(dbOffsets[n - 1]) ? dbOffsets[n - 1] : null;
  let i = 1;
  while (i < n - 1 && freqs[i] < hz) i += 1;
  const a = dbOffsets[i - 1];
  const b = dbOffsets[i];
  if (!Number.isFinite(a) || !Number.isFinite(b)) return Number.isFinite(a) ? a : Number.isFinite(b) ? b : null;
  const t = (log2(hz) - log2(freqs[i - 1])) / (log2(freqs[i]) - log2(freqs[i - 1]));
  // A degenerate grid (duplicate or non-positive frequencies) makes t NaN;
  // hold the lower value rather than poison the band with NaN.
  return Number.isFinite(t) ? a + (b - a) * t : a;
}

/**
 * Reduce a profile's relative shape to one target level per legacy 7-band meter
 * band, so the report card's band-balance rule can judge the measured bands
 * against an ideal curve instead of a flat reference. Each band is the
 * power-domain mean of the profile shape sampled uniformly in Hz across the
 * band — the same reduction the measured band levels use. The flat profile
 * yields all zeros (the pre-existing flat-reference behaviour); a missing,
 * empty, or grid-mismatched profile is treated as flat.
 */
export function bandTargetsFromProfile(
  profile: { freqs: number[]; dbOffsets: number[] } | null | undefined,
): BandTargets {
  const zero = Object.fromEntries(BAND_METADATA.map((b) => [b.key, 0])) as BandTargets;
  if (
    !profile ||
    !Array.isArray(profile.freqs) ||
    !Array.isArray(profile.dbOffsets) ||
    profile.freqs.length === 0 ||
    profile.freqs.length !== profile.dbOffsets.length
  ) {
    return zero;
  }
  const out = { ...zero };
  for (const band of BAND_METADATA) {
    let powerSum = 0;
    let n = 0;
    for (let k = 0; k < BAND_TARGET_SAMPLES; k++) {
      const hz = band.lo + ((band.hi - band.lo) * (k + 0.5)) / BAND_TARGET_SAMPLES;
      const db = profileDbAt(profile, hz);
      if (db === null) continue;
      powerSum += Math.pow(10, db / 10);
      n += 1;
    }
    out[band.key] = n > 0 ? 10 * Math.log10(powerSum / n) : 0;
  }
  return out;
}

// ── Comparison ────────────────────────────────────────────────────────────────

/** Penalty applied to the weighted-RMS deviation (dB) when scoring, per dB. */
export const PENALTY_PER_DB = 4;

/**
 * Perceptual weights per grid point: mids/presence (~200 Hz–6 kHz) matter most,
 * the extremes least. Keeps the match score from being dominated by rumble or air.
 */
const POINT_WEIGHTS: number[] = GRID_FREQS.map((f) => {
  if (f >= 200 && f <= 6000) return 1;
  if (f < 200) return 0.5;
  return 0.6; // > 6 kHz
});

/** Mean of the finite entries of `xs` (ignores −inf/NaN silence floors). */
function finiteMean(xs: number[]): number {
  let sum = 0;
  let n = 0;
  for (const x of xs) {
    if (Number.isFinite(x)) {
      sum += x;
      n += 1;
    }
  }
  return n > 0 ? sum / n : 0;
}

/**
 * Compare a measured spectrum curve against an ideal profile. Both are reduced to
 * their mean (over finite points) and subtracted, so the deviation is invariant to
 * a global level offset. Returns null if the curve is missing or grid-mismatched.
 */
export function compareToProfile(
  curve: { freqs: number[]; db: number[] } | undefined,
  profile: IdealProfile,
): ProfileComparison | null {
  if (!curve || !Array.isArray(curve.db) || curve.db.length !== profile.dbOffsets.length) {
    return null;
  }

  const measuredMean = finiteMean(curve.db);
  const targetMean = finiteMean(profile.dbOffsets);

  // Per-point deviation, tracking which measured bins are real. Silent bins
  // (−inf/NaN floors, e.g. no sub-bass in a speech file) are EXCLUDED from
  // scoring rather than counted as an on-target 0 — otherwise a fully silent
  // file would score a perfect 100.
  const valid: boolean[] = new Array(curve.db.length);
  const deviation = curve.db.map((db, i) => {
    const ok = Number.isFinite(db);
    valid[i] = ok;
    return ok ? (db - measuredMean) - (profile.dbOffsets[i] - targetMean) : 0;
  });

  // Weighted RMS over the valid bins → match score.
  let wsum = 0;
  let wtot = 0;
  deviation.forEach((d, i) => {
    if (!valid[i]) return;
    const w = POINT_WEIGHTS[i] ?? 1;
    wsum += w * d * d;
    wtot += w;
  });
  if (wtot === 0) return null; // no real spectral content to compare against
  const wrms = Math.sqrt(wsum / wtot);
  const matchScore = Math.round(Math.max(0, Math.min(100, 100 - PENALTY_PER_DB * wrms)));

  // Per-band mean deviation for the report card (valid bins only).
  const bands: BandDeviation[] = BANDS.map(({ band, label, lo, hi }) => {
    const vals: number[] = [];
    GRID_FREQS.forEach((f, i) => {
      if (f >= lo && f < hi && valid[i]) vals.push(deviation[i]);
    });
    return { band, label, deviation: vals.length ? finiteMean(vals) : 0 };
  });

  let topOver: BandDeviation | null = null;
  let topUnder: BandDeviation | null = null;
  for (const b of bands) {
    if (b.deviation > 0 && (!topOver || b.deviation > topOver.deviation)) topOver = b;
    if (b.deviation < 0 && (!topUnder || b.deviation < topUnder.deviation)) topUnder = b;
  }

  return { profileId: profile.id, deviation, matchScore, bands, topOver, topUnder };
}
