import type { ChannelEq } from "../vocal-eq/peq.js";
import type { SystemResponse } from "./system-response.js";
import type { EqRecommendation, SoundcheckRole } from "./types.js";

export interface RecommendEqInput {
  channel: number;
  freqs: readonly number[];
  roomCurveDb: readonly number[];
  /** Subtracted from the room curve when known. */
  systemResponse: SystemResponse | null;
  currentEq: ChannelEq;
  role: SoundcheckRole;
  /** Signal-to-noise weight (0 to 1) per grid point. */
  pointWeights: readonly number[];
}

/** HPF plus up to four bell bands, or null when no change is worth making. */
export function recommendEq(_input: RecommendEqInput): EqRecommendation | null {
  throw new Error("recommendEq is a contract stub. Build soundcheck/eq.ts before calling it.");
}
