// Parametric EQ magnitude responses (RBJ Audio EQ Cookbook biquads).
//
// Used by the vocal auto-EQ solver both to back the console's current channel EQ
// out of a post-EQ measurement and to predict what a suggested EQ will do. Pure
// math — no I/O, no state.

/** Console EQ band kinds (M32/X32 naming: LCut, LShv, PEQ, VEQ, HShv, HCut). */
export type EqBandType = "lowCut" | "lowShelf" | "peq" | "veq" | "highShelf" | "highCut";

export interface EqBand {
  type: EqBandType;
  freqHz: number;
  gainDb: number;
  q: number;
}

/** Preamp high-pass slopes the M32/X32 offers (dB/octave). */
export type HpfSlope = 12 | 18 | 24;

export interface HighPass {
  freqHz: number;
  slope: HpfSlope;
}

export interface ChannelEq {
  /** Preamp high-pass, or null when it is off. */
  hpf: HighPass | null;
  bands: EqBand[];
}

/** Evaluation sample rate. The console runs at 48 kHz. */
export const EQ_SAMPLE_RATE_HZ = 48000;

/** Butterworth Q for a 2nd-order section. */
const BUTTERWORTH_Q = Math.SQRT1_2;
/** Section Qs of a 4th-order Butterworth (two cascaded biquads). */
const BUTTERWORTH_4_QS = [0.5412, 1.3066] as const;
/** Q of the 2nd-order section in a 3rd-order Butterworth (plus one 1st-order pole). */
const BUTTERWORTH_3_Q = 1;

interface Biquad {
  b0: number;
  b1: number;
  b2: number;
  a0: number;
  a1: number;
  a2: number;
}

function magnitudeDb(c: Biquad, freqHz: number, fs: number): number {
  const w = (2 * Math.PI * freqHz) / fs;
  const cos1 = Math.cos(w);
  const sin1 = Math.sin(w);
  const cos2 = Math.cos(2 * w);
  const sin2 = Math.sin(2 * w);
  const nr = c.b0 + c.b1 * cos1 + c.b2 * cos2;
  const ni = -(c.b1 * sin1 + c.b2 * sin2);
  const dr = c.a0 + c.a1 * cos1 + c.a2 * cos2;
  const di = -(c.a1 * sin1 + c.a2 * sin2);
  const num = nr * nr + ni * ni;
  const den = dr * dr + di * di;
  return 10 * Math.log10(num / den);
}

function coefficients(band: EqBand, fs: number): Biquad {
  const A = Math.pow(10, band.gainDb / 40);
  const w0 = (2 * Math.PI * band.freqHz) / fs;
  const cos = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * band.q);
  switch (band.type) {
    case "lowCut":
      return { b0: (1 + cos) / 2, b1: -(1 + cos), b2: (1 + cos) / 2, a0: 1 + alpha, a1: -2 * cos, a2: 1 - alpha };
    case "highCut":
      return { b0: (1 - cos) / 2, b1: 1 - cos, b2: (1 - cos) / 2, a0: 1 + alpha, a1: -2 * cos, a2: 1 - alpha };
    case "lowShelf": {
      const s = 2 * Math.sqrt(A) * alpha;
      return {
        b0: A * (A + 1 - (A - 1) * cos + s),
        b1: 2 * A * (A - 1 - (A + 1) * cos),
        b2: A * (A + 1 - (A - 1) * cos - s),
        a0: A + 1 + (A - 1) * cos + s,
        a1: -2 * (A - 1 + (A + 1) * cos),
        a2: A + 1 + (A - 1) * cos - s,
      };
    }
    case "highShelf": {
      const s = 2 * Math.sqrt(A) * alpha;
      return {
        b0: A * (A + 1 + (A - 1) * cos + s),
        b1: -2 * A * (A - 1 + (A + 1) * cos),
        b2: A * (A + 1 + (A - 1) * cos - s),
        a0: A + 1 - (A - 1) * cos + s,
        a1: 2 * (A - 1 - (A + 1) * cos),
        a2: A + 1 - (A - 1) * cos - s,
      };
    }
    case "peq":
    case "veq":
      return {
        b0: 1 + alpha * A,
        b1: -2 * cos,
        b2: 1 - alpha * A,
        a0: 1 + alpha / A,
        a1: -2 * cos,
        a2: 1 - alpha / A,
      };
  }
}

/** Magnitude (dB) of one EQ band at `freqHz`. */
export function bandResponseDb(band: EqBand, freqHz: number, fs: number = EQ_SAMPLE_RATE_HZ): number {
  return magnitudeDb(coefficients(band, fs), freqHz, fs);
}

/** First-order high-pass magnitude (dB), bilinear-transformed. */
function firstOrderHighPassDb(cornerHz: number, freqHz: number, fs: number): number {
  const k = Math.tan((Math.PI * cornerHz) / fs);
  const c: Biquad = { b0: 1, b1: -1, b2: 0, a0: 1 + k, a1: k - 1, a2: 0 };
  return magnitudeDb(c, freqHz, fs);
}

/** Magnitude (dB) of the preamp high-pass at `freqHz` (Butterworth of the slope's order). */
export function hpfResponseDb(cornerHz: number, slope: HpfSlope, freqHz: number, fs: number = EQ_SAMPLE_RATE_HZ): number {
  const section = (q: number) => bandResponseDb({ type: "lowCut", freqHz: cornerHz, gainDb: 0, q }, freqHz, fs);
  if (slope === 12) return section(BUTTERWORTH_Q);
  if (slope === 18) return section(BUTTERWORTH_3_Q) + firstOrderHighPassDb(cornerHz, freqHz, fs);
  return section(BUTTERWORTH_4_QS[0]) + section(BUTTERWORTH_4_QS[1]);
}

/** Total EQ response (dB) of a channel's HPF plus bands at each frequency. */
export function eqCurveDb(eq: ChannelEq, freqs: readonly number[], fs: number = EQ_SAMPLE_RATE_HZ): number[] {
  return freqs.map((f) => {
    let total = eq.hpf ? hpfResponseDb(eq.hpf.freqHz, eq.hpf.slope, f, fs) : 0;
    for (const band of eq.bands) total += bandResponseDb(band, f, fs);
    return total;
  });
}
