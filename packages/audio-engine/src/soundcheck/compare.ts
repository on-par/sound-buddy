import { estimateLowFundamentalHz, logInterp, LTAS_FLOOR_DB } from "../vocal-eq/ltas.js";
import { DEFAULT_VOCAL_LIMITS, vocalLowEnd } from "../vocal-eq/solve.js";
import type { SoundcheckEqTarget } from "./eq-targets.js";
import type { SoundcheckPassMeasurement, SoundcheckVerdict } from "./types.js";

/**
 * The room curves are scored as given. When recommendEq was given a system
 * response, take the same response out of both room curves first. Otherwise a
 * change can land as predicted and still count as worse.
 */
export interface ComparePassesInput {
  before: SoundcheckPassMeasurement;
  after: SoundcheckPassMeasurement;
  /** Predicted EQ change (dB) on the pass grid, or null when the step changed no EQ. */
  predictedDeltaDb: readonly number[] | null;
  target: SoundcheckEqTarget;
}

/** Every delta is after minus before, measured in the room. */
export interface PassComparison {
  curveDeltaDb: number[];
  rmsDeltaDb: number;
  peakDeltaDb: number;
  /** null when either pass has no crest reading. */
  crestDeltaDb: number | null;
  loudnessRangeDeltaDb: number;
  /** Level-matched RMS distance from the target over the usable points. 0 when there is no target or no usable point. */
  targetErrorBeforeDb: number;
  targetErrorAfterDb: number;
  verdict: SoundcheckVerdict;
}

/** The target error has to move by at least this (dB) to count as better or worse. */
const VERDICT_MIN_ERROR_CHANGE_DB = 0.3;
/** A pass shorter than this (seconds) says too little about the channel. */
const MIN_PASS_SEC = 5;
/** Room signal this far (dB) above the room noise is usable. */
const MIN_SNR_DB = 6;
/** Fewer usable grid points than this (about 2.5 octaves) cannot carry a verdict. */
const MIN_USABLE_POINTS = 12;
/** The dry stems may differ by this much (RMS dB) and still be the same material. */
const MAX_SOURCE_DRIFT_DB = 1.5;
/** The measured change may miss the predicted one by this much (RMS dB) and still be its result. */
const MAX_UNEXPLAINED_CHANGE_DB = 3;
/** Two grids match when every frequency agrees within this ratio. */
const GRID_TOLERANCE = 0.001;

const finiteDb = (db: number) => (Number.isFinite(db) ? db : LTAS_FLOOR_DB);
const difference = (after: readonly number[], before: readonly number[]) => after.map((v, i) => finiteDb(v) - finiteDb(before[i]));

/** RMS (dB) over `points` with the mean removed: overall level is the fader's job. */
function levelMatchedRms(values: readonly number[], points: readonly number[]): number {
  if (points.length === 0) return 0;
  const mean = points.reduce((sum, i) => sum + values[i], 0) / points.length;
  return Math.sqrt(points.reduce((sum, i) => sum + (values[i] - mean) ** 2, 0) / points.length);
}

/** Silence is -Infinity. NaN is a broken measurement and must not pass for silence. */
function assertNumbers(what: string, values: readonly number[]): void {
  if (values.some((v) => Number.isNaN(v))) throw new Error(`The ${what} holds a value that is not a number; measure the pass again.`);
}

function assertComparable({ before, after, predictedDeltaDb }: ComparePassesInput): void {
  if (before.channel !== after.channel) {
    throw new Error(`Cannot compare channel ${before.channel} with channel ${after.channel}; pass two measurements of the same channel.`);
  }
  const { freqs } = before;
  const sameGrid = freqs.length === after.freqs.length && freqs.every((f, i) => Math.abs(after.freqs[i] / f - 1) < GRID_TOLERANCE);
  if (!sameGrid) {
    throw new Error("The two passes are on different frequency grids; measure both on the same frequency grid.");
  }
  const passes = [
    { pass: before, name: "first" },
    { pass: after, name: "second" },
  ];
  const curves = [
    ...passes.flatMap(({ pass, name }) => [
      { what: `room curve of the ${name} pass`, db: pass.room.curveDb },
      { what: `dry curve of the ${name} pass`, db: pass.dry?.curveDb },
      { what: `noise curve of the ${name} pass`, db: pass.noiseCurveDb },
    ]),
    { what: "predicted EQ change", db: predictedDeltaDb },
  ];
  for (const { what, db } of curves) {
    if (!db) continue;
    if (db.length !== freqs.length) {
      throw new Error(`The ${what} has ${db.length} values but the frequency grid has ${freqs.length} points; pass one value per grid point.`);
    }
    assertNumbers(what, db);
  }
  for (const { pass, name } of passes) {
    assertNumbers(`RMS level of the ${name} pass`, [pass.room.rmsDbfs]);
    assertNumbers(`peak level of the ${name} pass`, [pass.room.peakDbfs]);
  }
}

/** True where the pass is above its own room noise. */
function isAudibleAt(pass: SoundcheckPassMeasurement, i: number): boolean {
  const db = pass.room.curveDb[i];
  if (!Number.isFinite(db)) return false;
  return pass.noiseCurveDb === null || db - pass.noiseCurveDb[i] >= MIN_SNR_DB;
}

/**
 * The range the solver fits bands in for this voice. Below it is the
 * high-pass's job, so a high-pass that moved must not count as an error. The
 * lower of the two passes counts: a high-pass can only hide the lowest note.
 */
function errorRangeHz({ before, after, target }: ComparePassesInput): { low: number; high: number } {
  const lowestNoteHz = (pass: SoundcheckPassMeasurement) =>
    estimateLowFundamentalHz(pass.freqs, pass.room.curveDb.map((db, i) => (isAudibleAt(pass, i) ? db : LTAS_FLOOR_DB)));
  return {
    low: vocalLowEnd(Math.min(lowestNoteHz(before), lowestNoteHz(after)), target.limits).fitLowHz,
    high: target.limits?.fitHighHz ?? DEFAULT_VOCAL_LIMITS.fitHighHz,
  };
}

/**
 * Compares two passes of one channel. Swapping the passes and negating the
 * prediction turns improved into worse and leaves the other verdicts as they are.
 */
export function comparePasses(input: ComparePassesInput): PassComparison {
  assertComparable(input);
  const { before, after, predictedDeltaDb, target } = input;
  const { freqs } = before;
  const curveDeltaDb = difference(after.room.curveDb, before.room.curveDb);
  const range = errorRangeHz(input);
  const points = freqs.flatMap((f, i) =>
    f >= range.low && f <= range.high && isAudibleAt(before, i) && isAudibleAt(after, i) ? [i] : [],
  );

  const hasTarget = target.freqs.length > 0;
  const targetError = (pass: SoundcheckPassMeasurement) =>
    hasTarget
      ? levelMatchedRms(pass.room.curveDb.map((db, i) => db - logInterp(target.freqs, target.dbOffsets, freqs[i])), points)
      : 0;
  const targetErrorBeforeDb = targetError(before);
  const targetErrorAfterDb = targetError(after);

  const sourceDrift =
    before.dry && after.dry ? levelMatchedRms(difference(after.dry.curveDb, before.dry.curveDb), points) : 0;
  const unexplained = predictedDeltaDb
    ? levelMatchedRms(curveDeltaDb.map((d, i) => d - predictedDeltaDb[i]), points)
    : 0;
  const conclusive =
    hasTarget &&
    points.length >= MIN_USABLE_POINTS &&
    Math.min(before.durationSec, after.durationSec) >= MIN_PASS_SEC &&
    sourceDrift <= MAX_SOURCE_DRIFT_DB &&
    unexplained <= MAX_UNEXPLAINED_CHANGE_DB;

  const improvement = targetErrorBeforeDb - targetErrorAfterDb;
  let verdict: SoundcheckVerdict = "unchanged";
  if (!conclusive) verdict = "inconclusive";
  else if (improvement >= VERDICT_MIN_ERROR_CHANGE_DB) verdict = "improved";
  else if (improvement <= -VERDICT_MIN_ERROR_CHANGE_DB) verdict = "worse";

  const crestBefore = before.room.features.crestDb;
  const crestAfter = after.room.features.crestDb;
  return {
    curveDeltaDb,
    rmsDeltaDb: finiteDb(after.room.rmsDbfs) - finiteDb(before.room.rmsDbfs),
    peakDeltaDb: finiteDb(after.room.peakDbfs) - finiteDb(before.room.peakDbfs),
    crestDeltaDb: crestBefore === null || crestAfter === null ? null : crestAfter - crestBefore,
    loudnessRangeDeltaDb: after.room.features.lraDb - before.room.features.lraDb,
    targetErrorBeforeDb,
    targetErrorAfterDb,
    verdict,
  };
}
