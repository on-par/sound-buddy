import { estimateLowFundamentalHz, logInterp, LTAS_FLOOR_DB } from "../vocal-eq/ltas.js";
import { eqCurveDb, type ChannelEq, type EqBand, type HighPass } from "../vocal-eq/peq.js";
import { FREQ_SIG_FIGS, GAIN_STEP_DB, Q_STEP, roundSuggestion, solveVocalEq, type VocalEqInput } from "../vocal-eq/solve.js";
import { eqTargetForRole } from "./eq-targets.js";
import type { SystemResponse } from "./system-response.js";
import type { EqRecommendation, SoundcheckRole } from "./types.js";

export interface RecommendEqInput {
  channel: number;
  freqs: readonly number[];
  roomCurveDb: readonly number[];
  /** Subtracted from the room curve when known. */
  systemResponse: SystemResponse | null;
  /**
   * Bands in console order (1 to 4). A switched-off EQ counts as flat: pass its
   * bands with 0 dB gain so the frequency and Q clamps still see the desk values.
   * That does not work for a stored low or high cut, which has no gain to zero:
   * make no EQ recommendation then, because ADR-0176 §6 refuses the step.
   */
  currentEq: ChannelEq;
  role: SoundcheckRole;
  /** Signal-to-noise weight (0 to 1) per grid point. */
  pointWeights: readonly number[];
}

// ADR-0176 §3: the most one step may change, and the fixed limits on the value sent.
const GAIN_STEP_CLAMP_DB = 3;
const GAIN_LIMITS_DB: Range = [-6, 3];
const FREQ_STEP_CLAMP_RATIO = 2;
const FREQ_LIMITS_HZ: Range = [20, 20000];
const Q_STEP_CLAMP_RATIO = 2;
const Q_LIMITS: Range = [0.7, 4];
const HPF_STEP_CLAMP_RATIO = Math.SQRT2;
const HPF_LIMITS_HZ: Range = [20, 400];
const MAX_BANDS = 4;

/** Points without a system estimate still carry the PA and room, so they count for less. */
const NO_SYSTEM_ESTIMATE_WEIGHT = 0.5;
/** A point with a signal-to-noise weight under this is too close to the noise to use. */
const MIN_USABLE_WEIGHT = 0.5;
/** The body of the spectrum a recommendation has to be based on. */
const EVIDENCE_RANGE_HZ: Range = [250, 12000];
/** Usable points needed in that range: about 2.5 octaves of the 48-point grid. */
const MIN_EVIDENCE_POINTS = 12;
/** The bands change only when that lowers the target error by at least this (dB). */
const MIN_IMPROVEMENT_DB = 0.15;
/** The high-pass moves only when it moves at least this far (octaves). */
const MIN_HPF_MOVE_OCT = 1 / 6;
/** A gain under this (dB) is flat. */
const FLAT_GAIN_DB = 0.05;
/** Two grid frequencies closer than this ratio are the same point. */
const SAME_POINT_RATIO = 1.001;
const ERROR_EPSILON_DB = 1e-9;

type Range = readonly [low: number, high: number];

/** The part of `limits` one step can reach, or null when it can reach none of it. */
function reachable(step: Range, limits: Range): Range | null {
  const low = Math.max(step[0], limits[0]);
  const high = Math.min(step[1], limits[1]);
  return low <= high ? [low, high] : null;
}

const ratioStep = (current: number, ratio: number): Range => [current / ratio, current * ratio];
const gainStep = (current: number): Range => [current - GAIN_STEP_CLAMP_DB, current + GAIN_STEP_CLAMP_DB];

/** One dialable parameter: its fixed limits, one step from a value, and the grid an engineer can dial. */
interface Dial {
  limits: Range;
  step: (current: number) => Range;
  round: (value: number) => number;
  /** Size of one dial position at `value`. */
  position: (value: number) => number;
}

/**
 * `wanted` as far as one step from `current` gets it, on the dial. A value
 * that rounds out of range moves one position back in. A current value that
 * one step cannot bring inside the limits comes back unchanged.
 */
function stepToward(dial: Dial, wanted: number, current: number | undefined): number {
  const range = current === undefined ? dial.limits : reachable(dial.step(current), dial.limits);
  if (range === null) return current!;
  const [low, high] = range;
  const rounded = dial.round(Math.min(high, Math.max(low, wanted)));
  if (rounded > high) return dial.round(rounded - dial.position(rounded));
  if (rounded < low) return dial.round(rounded + dial.position(rounded));
  return rounded;
}

const FLAT_BELL: EqBand = { type: "peq", freqHz: 1000, gainDb: 0, q: 1 };

const roundBand = (over: Partial<EqBand>) => roundSuggestion({ ...FLAT_BELL, ...over, reason: "over-target" });

const GAIN: Dial = {
  limits: GAIN_LIMITS_DB,
  step: gainStep,
  round: (gainDb) => roundBand({ gainDb }).gainDb,
  position: () => GAIN_STEP_DB,
};
const Q: Dial = {
  limits: Q_LIMITS,
  step: (q) => ratioStep(q, Q_STEP_CLAMP_RATIO),
  round: (q) => roundBand({ q }).q,
  position: () => Q_STEP,
};
const FREQ: Dial = {
  limits: FREQ_LIMITS_HZ,
  step: (hz) => ratioStep(hz, FREQ_STEP_CLAMP_RATIO),
  round: (freqHz) => roundBand({ freqHz }).freqHz,
  // One unit in the last of the FREQ_SIG_FIGS figures.
  position: (hz) => Math.pow(10, Math.floor(Math.log10(hz)) - (FREQ_SIG_FIGS - 1)),
};
const HPF: Dial = { ...FREQ, limits: HPF_LIMITS_HZ, step: (hz) => ratioStep(hz, HPF_STEP_CLAMP_RATIO) };

const isBell = (band: EqBand) => band.type === "peq" || band.type === "veq";
const isCutFilter = (band: EqBand) => band.type === "lowCut" || band.type === "highCut";
const isFlat = (band: EqBand) => !isCutFilter(band) && Math.abs(band.gainDb) < FLAT_GAIN_DB;

/**
 * Bands a step leaves exactly as they are: cut filters (ADR-0176 §6), shelves
 * in use, and bells one step cannot bring inside the gain limits. The solver
 * fits around them.
 */
function isKept(band: EqBand): boolean {
  if (isFlat(band)) return false;
  return !isBell(band) || reachable(gainStep(band.gainDb), GAIN_LIMITS_DB) === null;
}

/** `wanted`, one step from `current` (undefined = the console reported no band here). */
function stepBandToward(wanted: EqBand, current: EqBand | undefined): EqBand {
  return {
    type: "peq",
    freqHz: stepToward(FREQ, wanted.freqHz, current?.freqHz),
    gainDb: stepToward(GAIN, wanted.gainDb, current?.gainDb ?? 0),
    q: stepToward(Q, wanted.q, current?.q),
  };
}

/** A band the solver has no use for goes back toward flat, one step at a time. */
function stepBandToFlat(current: EqBand): EqBand {
  return isFlat(current) ? current : { ...current, gainDb: stepToward(GAIN, 0, current.gainDb) };
}

/**
 * Every way to put the wanted bands in the free console bands, each band used at
 * most once and either side left over. `null` = nothing wanted here.
 */
function assignments(freeCount: number, wantedCount: number): Array<Array<number | null>> {
  if (freeCount === 0) return [[]];
  return assignments(freeCount - 1, wantedCount).flatMap((rest) => {
    const open = Array.from({ length: wantedCount }, (_, w) => w).filter((w) => !rest.includes(w));
    return [...open, null].map((w) => [...rest, w]);
  });
}

/** Room minus the system response, and what each point is worth. */
function channelView(input: RecommendEqInput): { viewDb: number[]; weights: number[] } {
  const { freqs, roomCurveDb, pointWeights, systemResponse } = input;
  const system = systemResponse && systemResponse.freqs.length > 0 ? systemResponse : null;
  const isCovered = (f: number) => system !== null && system.freqs.some((s) => Math.max(s / f, f / s) < SAME_POINT_RATIO);
  return {
    // Points without an estimate use the nearest ones, so the spectrum has no
    // step where the estimate starts and ends. Overall level does not matter.
    viewDb: roomCurveDb.map((room, i) => {
      if (!Number.isFinite(room)) return LTAS_FLOOR_DB;
      return system ? room - logInterp(system.freqs, system.magnitudeDb, freqs[i]) : room;
    }),
    weights: roomCurveDb.map((room, i) => {
      if (!Number.isFinite(room)) return 0;
      return isCovered(freqs[i]) ? pointWeights[i] : pointWeights[i] * NO_SYSTEM_ESTIMATE_WEIGHT;
    }),
  };
}

function stepHighPass(wanted: HighPass, current: HighPass | null): HighPass | null {
  const freqHz = stepToward(HPF, wanted.freqHz, current?.freqHz);
  if (!current) return { freqHz, slope: wanted.slope };
  return Math.abs(Math.log2(freqHz / current.freqHz)) < MIN_HPF_MOVE_OCT ? null : { freqHz, slope: current.slope };
}

function assertInput(input: RecommendEqInput): void {
  const points = input.freqs.length;
  if (input.roomCurveDb.length !== points || input.pointWeights.length !== points) {
    throw new Error(
      `The frequency grid has ${points} points but channel ${input.channel} has ${input.roomCurveDb.length} room values and ${input.pointWeights.length} weights; pass one value per grid point.`,
    );
  }
  const bad = input.roomCurveDb.findIndex((db) => Number.isNaN(db));
  if (bad !== -1) {
    throw new Error(`The room value of channel ${input.channel} at ${input.freqs[bad]} Hz is not a number; measure the channel again.`);
  }
  const system = input.systemResponse;
  if (system && system.freqs.length !== system.magnitudeDb.length) {
    throw new Error(
      `The system response has ${system.magnitudeDb.length} values for ${system.freqs.length} frequencies; pass one value per frequency.`,
    );
  }
  if (input.currentEq.bands.length > MAX_BANDS) {
    throw new Error(`A channel has at most ${MAX_BANDS} EQ bands, got ${input.currentEq.bands.length}; pass the console's own bands.`);
  }
}

/**
 * HPF plus up to four bands in console order, or null when no change is worth
 * making. Every changed value is within one ADR-0176 step of the console's.
 */
export function recommendEq(input: RecommendEqInput): EqRecommendation | null {
  assertInput(input);
  const { freqs, currentEq } = input;
  const target = eqTargetForRole(input.role);
  if (target.freqs.length === 0) return null;

  const usable = freqs.map((_, i) => Number.isFinite(input.roomCurveDb[i]) && input.pointWeights[i] >= MIN_USABLE_WEIGHT);
  const evidence = freqs.filter((f, i) => usable[i] && f >= EVIDENCE_RANGE_HZ[0] && f <= EVIDENCE_RANGE_HZ[1]);
  if (evidence.length < MIN_EVIDENCE_POINTS) return null;

  const { viewDb, weights } = channelView(input);
  const currentCurve = eqCurveDb(currentEq, freqs);
  // Room noise under the lowest note must not pull the high-pass down.
  const sourceDb = viewDb.map((v, i) => (usable[i] ? v - currentCurve[i] : LTAS_FLOOR_DB));
  const solverInput: VocalEqInput = {
    freqs,
    ltasDb: viewDb,
    target,
    currentEq,
    captureIsPostEq: true,
    lowFundamentalHz: estimateLowFundamentalHz(freqs, sourceDb),
    pointWeights: weights,
    limits: target.limits,
  };
  // Scoring runs once per assignment, so the current EQ is backed out only once.
  const preEqDb = viewDb.map((v, i) => v - currentCurve[i]);
  const errorWith = (bands: readonly EqBand[]) =>
    solveVocalEq({
      ...solverInput,
      ltasDb: preEqDb,
      captureIsPostEq: false,
      seedBands: bands,
      limits: { ...target.limits, maxBands: 0 },
    }).errorAfterDb;

  const kept = currentEq.bands.filter(isKept);
  const solved = solveVocalEq({ ...solverInput, seedBands: kept });
  const wanted = solved.bands.slice(kept.length);

  // Which console band takes which wanted band decides how far one step gets,
  // so take the assignment that lands closest to the target after clamping.
  const slots = Array.from({ length: MAX_BANDS }, (_, i): EqBand | undefined => currentEq.bands[i]);
  const free = slots.flatMap((band, i) => (band && isKept(band) ? [] : [i]));
  const errorBeforeDb = errorWith(currentEq.bands);
  let best = { bands: currentEq.bands, errorDb: errorBeforeDb };
  for (const assignment of assignments(free.length, wanted.length)) {
    const bands = slots.flatMap((current, slot): EqBand[] => {
      const at = free.indexOf(slot);
      const w = at === -1 ? null : assignment[at];
      if (w !== null) return [stepBandToward(wanted[w], current)];
      if (!current) return [];
      return [at === -1 ? current : stepBandToFlat(current)];
    });
    const errorDb = errorWith(bands);
    if (errorDb < best.errorDb - ERROR_EPSILON_DB) best = { bands, errorDb };
  }
  if (errorBeforeDb - best.errorDb < MIN_IMPROVEMENT_DB) best = { bands: currentEq.bands, errorDb: errorBeforeDb };

  const hpf = stepHighPass(solved.hpf, currentEq.hpf);
  if (hpf === null && best.bands === currentEq.bands) return null;
  const nextCurve = eqCurveDb({ hpf: hpf ?? currentEq.hpf, bands: best.bands }, freqs);
  return {
    kind: "eq",
    basis: "measured",
    channel: input.channel,
    hpf,
    bands: best.bands.map((b) => ({ ...b })),
    predictedDeltaDb: nextCurve.map((v, i) => v - currentCurve[i]),
    errorBeforeDb,
    errorAfterDb: best.errorDb,
  };
}
