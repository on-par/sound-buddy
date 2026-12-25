import type { SoundcheckEqTarget } from "./eq-targets.js";
import type { SoundcheckPassMeasurement, SoundcheckVerdict } from "./types.js";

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
  targetErrorBeforeDb: number;
  targetErrorAfterDb: number;
  verdict: SoundcheckVerdict;
}

export function comparePasses(_input: ComparePassesInput): PassComparison {
  throw new Error("comparePasses is a contract stub. Build soundcheck/compare.ts before calling it.");
}
