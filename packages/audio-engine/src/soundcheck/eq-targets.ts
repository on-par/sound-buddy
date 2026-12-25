import type { VocalTarget } from "../vocal-eq/solve.js";
import type { SoundcheckRole } from "./types.js";

/** Relative target shape for one role, in the form solveVocalEq takes. */
export type SoundcheckEqTarget = VocalTarget;

export function eqTargetForRole(_role: SoundcheckRole): SoundcheckEqTarget {
  throw new Error("eqTargetForRole is a contract stub. Build soundcheck/eq-targets.ts before calling it.");
}
