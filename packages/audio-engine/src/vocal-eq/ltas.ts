// Vocal statistics over live RTA frames: voiced-frame gating, the long-term
// average spectrum (LTAS), resonances that persist across phrases, and a
// low-fundamental estimate for HPF placement. Pure functions over dB arrays on
// any log-frequency grid (the live stream uses the 48-point GRID_FREQS).

/** Frames whose total level is under this (dBFS) are silence. */
export const VOICED_FLOOR_DB = -80;
/** Voice band used to tell singing from rumble/hiss. */
export const VOICE_BAND_LOW_HZ = 100;
export const VOICE_BAND_HIGH_HZ = 5000;
/** Share of a frame's power that must sit in the voice band. */
export const VOICE_BAND_MIN_SHARE = 0.5;
/** Width (octaves) of the smoothing used to measure a peak's prominence. */
export const PEAK_SMOOTHING_OCTAVES = 1;
/** A bin is a peak in a frame when it is at least this far above the smoothed curve. */
export const PEAK_MIN_PROMINENCE_DB = 2.5;
/** A peak is persistent when it appears in at least this share of voiced frames. */
export const PEAK_MIN_PERSISTENCE = 0.6;
/** Peaks are only looked for inside this range (below is rumble, above is air). */
export const PEAK_SEARCH_LOW_HZ = 150;
export const PEAK_SEARCH_HIGH_HZ = 12000;
/** Clamp range for the lowest sung pitch. */
export const LOW_FUNDAMENTAL_MIN_HZ = 70;
export const LOW_FUNDAMENTAL_MAX_HZ = 330;
/** Voice energy "begins" where the curve rises to within this of the body level. */
export const LOW_FUNDAMENTAL_BODY_DROP_DB = 10;
/** A bin with no power in any voiced frame (digital silence) reads as this (dB). */
export const LTAS_FLOOR_DB = -140;
const BODY_LOW_HZ = 80;
const BODY_HIGH_HZ = 4000;

const toPower = (db: number) => Math.pow(10, db / 10);
const toDb = (p: number) => 10 * Math.log10(p);

/** Linear interpolation in log-frequency, clamped at the ends. `xs` ascending. */
export function logInterp(xs: readonly number[], ys: readonly number[], x: number): number {
  if (x <= xs[0]) return ys[0];
  const last = xs.length - 1;
  if (x >= xs[last]) return ys[last];
  let i = 1;
  while (xs[i] < x) i++;
  const t = Math.log(x / xs[i - 1]) / Math.log(xs[i] / xs[i - 1]);
  return ys[i - 1] + t * (ys[i] - ys[i - 1]);
}

/**
 * True when a frame looks like singing: above the silence floor, with most of
 * its power in the voice band. Non-finite bins (−∞ for digital silence) count
 * as zero power; a frame with no finite bins is rejected.
 */
export function isVoicedFrame(freqs: readonly number[], frame: readonly number[]): boolean {
  if (frame.length !== freqs.length) return false;
  let total = 0;
  let voice = 0;
  let finite = 0;
  for (let i = 0; i < frame.length; i++) {
    if (!Number.isFinite(frame[i])) continue;
    finite++;
    const p = toPower(frame[i]);
    total += p;
    if (freqs[i] >= VOICE_BAND_LOW_HZ && freqs[i] <= VOICE_BAND_HIGH_HZ) voice += p;
  }
  if (finite === 0 || total <= 0) return false;
  return toDb(total) > VOICED_FLOOR_DB && voice / total >= VOICE_BAND_MIN_SHARE;
}

export interface Ltas {
  /** Mean-power spectrum (dB) over voiced frames, or null when none were voiced. */
  db: number[] | null;
  voicedFrames: number;
  totalFrames: number;
}

/** Long-term average spectrum over the voiced frames (power-domain mean). */
export function accumulateLtas(freqs: readonly number[], frames: readonly (readonly number[])[]): Ltas {
  const sum = new Array<number>(freqs.length).fill(0);
  let voiced = 0;
  for (const frame of frames) {
    if (!isVoicedFrame(freqs, frame)) continue;
    voiced++;
    for (let i = 0; i < frame.length; i++) if (Number.isFinite(frame[i])) sum[i] += toPower(frame[i]);
  }
  if (voiced === 0) return { db: null, voicedFrames: 0, totalFrames: frames.length };
  // A bin that was −∞ in every voiced frame sits at LTAS_FLOOR_DB, not at a
  // −3000 dB value that would swamp the level match.
  return {
    db: sum.map((p) => (p > 0 ? Math.max(LTAS_FLOOR_DB, toDb(p / voiced)) : LTAS_FLOOR_DB)),
    voicedFrames: voiced,
    totalFrames: frames.length,
  };
}

/** Smooths `db` with a log-frequency boxcar `octaves` wide (power-domain mean). */
export function smoothOctaves(freqs: readonly number[], db: readonly number[], octaves: number): number[] {
  const half = octaves / 2;
  return freqs.map((f) => {
    let sum = 0;
    let n = 0;
    for (let j = 0; j < freqs.length; j++) {
      if (Math.abs(Math.log2(freqs[j] / f)) <= half && Number.isFinite(db[j])) {
        sum += toPower(db[j]);
        n++;
      }
    }
    return n === 0 ? Number.NEGATIVE_INFINITY : toDb(sum / n);
  });
}

export interface PersistentPeak {
  freqHz: number;
  /** Mean height above the 1-octave-smoothed curve across the frames it appeared in (dB). */
  prominenceDb: number;
  /** Share of voiced frames (0–1) in which this bin was a local peak. */
  persistence: number;
}

/**
 * Resonances that stay put while the singer moves: a bin counts in a frame when
 * it is a local maximum at least PEAK_MIN_PROMINENCE_DB above the smoothed
 * curve. Bins that do so in ≥ PEAK_MIN_PERSISTENCE of voiced frames are mic,
 * proximity or room resonances, not sung notes. Sorted by prominence, highest first.
 */
export function persistentPeaks(freqs: readonly number[], frames: readonly (readonly number[])[]): PersistentPeak[] {
  const hits = new Array<number>(freqs.length).fill(0);
  const heights = new Array<number>(freqs.length).fill(0);
  let voiced = 0;
  for (const frame of frames) {
    if (!isVoicedFrame(freqs, frame)) continue;
    voiced++;
    const smooth = smoothOctaves(freqs, frame, PEAK_SMOOTHING_OCTAVES);
    for (let i = 1; i < frame.length - 1; i++) {
      if (freqs[i] < PEAK_SEARCH_LOW_HZ || freqs[i] > PEAK_SEARCH_HIGH_HZ) continue;
      const rise = frame[i] - smooth[i];
      if (rise >= PEAK_MIN_PROMINENCE_DB && frame[i] >= frame[i - 1] && frame[i] >= frame[i + 1]) {
        hits[i]++;
        heights[i] += rise;
      }
    }
  }
  if (voiced === 0) return [];
  const peaks: PersistentPeak[] = [];
  for (let i = 0; i < freqs.length; i++) {
    const persistence = hits[i] / voiced;
    if (persistence >= PEAK_MIN_PERSISTENCE) {
      peaks.push({ freqHz: freqs[i], prominenceDb: heights[i] / hits[i], persistence });
    }
  }
  return peaks.sort((a, b) => b.prominenceDb - a.prominenceDb);
}

/**
 * Estimates the singer's lowest fundamental from the LTAS: the lowest frequency
 * where the curve comes within LOW_FUNDAMENTAL_BODY_DROP_DB of the voice body
 * (the loudest point between 80 Hz and 4 kHz). Clamped to a singable range.
 */
export function estimateLowFundamentalHz(freqs: readonly number[], db: readonly number[]): number {
  let body = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < freqs.length; i++) {
    if (freqs[i] >= BODY_LOW_HZ && freqs[i] <= BODY_HIGH_HZ) body = Math.max(body, db[i]);
  }
  let found = LOW_FUNDAMENTAL_MAX_HZ;
  for (let i = 0; i < freqs.length; i++) {
    if (db[i] >= body - LOW_FUNDAMENTAL_BODY_DROP_DB) {
      found = freqs[i];
      break;
    }
  }
  return Math.min(LOW_FUNDAMENTAL_MAX_HZ, Math.max(LOW_FUNDAMENTAL_MIN_HZ, found));
}
