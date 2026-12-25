import { DEFAULT_VOCAL_TARGET_ID, vocalTarget, type VocalEqLimits, type VocalTarget } from "../vocal-eq/solve.js";
import type { SoundcheckRole } from "./types.js";

/** Relative target shape for one role, in the form solveVocalEq takes. No points = the role has no target. */
export interface SoundcheckEqTarget extends VocalTarget {
  /** Built-in profile the shape comes from. */
  profileId?: string;
  /** Role limits that replace the solver's defaults. */
  limits?: Partial<VocalEqLimits>;
}

interface RoleTarget {
  profileId: string;
  limits: Partial<VocalEqLimits>;
}

/** Neither spoken words nor a backing part needs the lowest octave a lead vocal may use. */
const SUPPORTING_VOICE_HPF_MIN_HZ = 80;

// Provisional. Only the voice profiles describe one source on its own. The
// music and worship profiles describe a whole mix, so an instrument has no
// target yet and gets no EQ recommendation.
const ROLE_TARGETS: Readonly<Partial<Record<SoundcheckRole, RoleTarget>>> = {
  "lead-vocal": { profileId: DEFAULT_VOCAL_TARGET_ID, limits: {} },
  "backing-vocal": { profileId: DEFAULT_VOCAL_TARGET_ID, limits: { hpfMinHz: SUPPORTING_VOICE_HPF_MIN_HZ } },
  speech: { profileId: DEFAULT_VOCAL_TARGET_ID, limits: { hpfMinHz: SUPPORTING_VOICE_HPF_MIN_HZ } },
};

/** The role's EQ target, or one with no points for a role that has none. */
export function eqTargetForRole(role: SoundcheckRole): SoundcheckEqTarget {
  const entry = ROLE_TARGETS[role];
  if (!entry) return { freqs: [], dbOffsets: [] };
  const { freqs, dbOffsets } = vocalTarget(entry.profileId);
  return { freqs: [...freqs], dbOffsets: [...dbOffsets], profileId: entry.profileId, limits: { ...entry.limits } };
}
