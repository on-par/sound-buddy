// A vocalist fingerprint: what one singer on one mic sounded like at the
// soundcheck where the engineer approved their EQ. Recalling it makes the coach
// target that approved sound instead of a generic curve, so next week's
// suggestion is only the difference (a different mic, position or a cold).

import { eqCurveDb, type ChannelEq } from "./peq.js";
import { logInterp, type PersistentPeak } from "./ltas.js";
import type { VocalTarget } from "./solve.js";

export const FINGERPRINT_VERSION = 1;
export const MAX_FINGERPRINT_NAME_LENGTH = 60;
/** RMS change (dB) from the saved raw sound that counts as "something changed". */
export const DRIFT_CHANGED_DB = 3;
const FALLBACK_NAME = "Vocalist";

export interface VocalFingerprint {
  version: typeof FINGERPRINT_VERSION;
  id: string;
  name: string;
  mic: string;
  createdAt: string;
  freqs: number[];
  /** The singer's pre-EQ spectrum (dB), mean-normalized to 0. */
  rawDb: number[];
  /** The EQ the engineer approved for this sound, or null for none. */
  approvedEq: ChannelEq | null;
  lowFundamentalHz: number;
  persistentPeaks: PersistentPeak[];
}

export interface FingerprintInput extends Omit<VocalFingerprint, "version" | "rawDb" | "freqs" | "persistentPeaks"> {
  freqs: readonly number[];
  rawDb: readonly number[];
  persistentPeaks: readonly PersistentPeak[];
}

function centered(db: readonly number[]): number[] {
  const mean = db.reduce((a, b) => a + b, 0) / db.length;
  return db.map((v) => v - mean);
}

function label(s: string, fallback: string): string {
  const t = s.trim().slice(0, MAX_FINGERPRINT_NAME_LENGTH);
  return t === "" ? fallback : t;
}

export function buildFingerprint(input: FingerprintInput): VocalFingerprint {
  if (input.rawDb.length !== input.freqs.length) {
    throw new Error(
      `The vocal spectrum has ${input.rawDb.length} points but the grid has ${input.freqs.length}; capture again so both have the same length.`,
    );
  }
  return {
    version: FINGERPRINT_VERSION,
    id: input.id,
    name: label(input.name, FALLBACK_NAME),
    mic: label(input.mic, ""),
    createdAt: input.createdAt,
    freqs: [...input.freqs],
    rawDb: centered(input.rawDb),
    approvedEq: input.approvedEq,
    lowFundamentalHz: input.lowFundamentalHz,
    persistentPeaks: [...input.persistentPeaks],
  };
}

/** The approved sound (raw + approved EQ) as a target for the solver. */
export function fingerprintTarget(fp: VocalFingerprint): VocalTarget {
  const eq = fp.approvedEq ? eqCurveDb(fp.approvedEq, fp.freqs) : fp.freqs.map(() => 0);
  return { freqs: fp.freqs, dbOffsets: fp.rawDb.map((v, i) => v + eq[i]) };
}

export interface FingerprintDrift {
  /** RMS of the level-matched difference between today's raw sound and the saved one (dB). */
  rmsDb: number;
  changed: boolean;
  /** Where today differs most (today − saved, dB), or null on an empty grid. */
  biggest: { freqHz: number; deltaDb: number } | null;
}

/** How far today's raw (pre-EQ) vocal has moved from the saved fingerprint. */
export function fingerprintDrift(fp: VocalFingerprint, freqs: readonly number[], rawDb: readonly number[]): FingerprintDrift {
  const saved = freqs.map((f) => logInterp(fp.freqs, fp.rawDb, f));
  const delta = centered(rawDb.map((v, i) => v - saved[i]));
  const rmsDb = Math.sqrt(delta.reduce((a, d) => a + d * d, 0) / delta.length);
  let biggest: FingerprintDrift["biggest"] = null;
  delta.forEach((d, i) => {
    if (!biggest || Math.abs(d) > Math.abs(biggest.deltaDb)) biggest = { freqHz: freqs[i], deltaDb: d };
  });
  return { rmsDb, changed: rmsDb > DRIFT_CHANGED_DB, biggest };
}

const finiteArray = (v: unknown): v is number[] => Array.isArray(v) && v.every((x) => typeof x === "number" && Number.isFinite(x));

/** Structural check for a fingerprint read back from disk. */
export function isVocalFingerprint(v: unknown): v is VocalFingerprint {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  if (o.version !== FINGERPRINT_VERSION) return false;
  if (typeof o.id !== "string" || typeof o.name !== "string" || typeof o.mic !== "string" || typeof o.createdAt !== "string") return false;
  if (!finiteArray(o.freqs) || !finiteArray(o.rawDb) || o.freqs.length !== o.rawDb.length) return false;
  if (typeof o.lowFundamentalHz !== "number" || !Array.isArray(o.persistentPeaks)) return false;
  if (o.approvedEq !== null) {
    const eq = o.approvedEq as Record<string, unknown> | undefined;
    if (typeof eq !== "object" || !Array.isArray(eq.bands)) return false;
  }
  return true;
}
