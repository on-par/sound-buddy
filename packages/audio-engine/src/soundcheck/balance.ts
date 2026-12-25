import { soundcheckRoleProfile } from "./roles.js";
import type { FaderRecommendation, SoundcheckRole } from "./types.js";

/** Smaller errors than this are not worth a fader move. */
const MIN_MOVE_DB = 0.5;
const MOVE_EPSILON_DB = 1e-9;
/** Moves are rounded to 1 / this many dB. */
const STEPS_PER_DB = 10;

export interface BalanceChannel {
  channel: number;
  role: SoundcheckRole;
  /** Integrated loudness of the channel played alone in the room. */
  roomLoudnessDb: number;
  /** Current fader position (dB), -Infinity when it is all the way down. */
  faderDb: number;
}

export interface RecommendBalanceInput {
  /** Console channel the role offsets are measured against. */
  anchorChannel: number;
  channels: readonly BalanceChannel[];
}

/**
 * One entry per channel whose fader should move. `deltaDb` is the whole distance
 * to the target, not clamped to a step: the writer does that. The anchor never moves.
 */
export function recommendBalance(input: RecommendBalanceInput): FaderRecommendation[] {
  const anchor = input.channels.find((c) => c.channel === input.anchorChannel);
  if (!anchor || !Number.isFinite(anchor.roomLoudnessDb)) return [];
  const leadLevelDb = anchor.roomLoudnessDb - soundcheckRoleProfile(anchor.role).balanceOffsetDb;

  return input.channels.flatMap((c): FaderRecommendation[] => {
    if (c === anchor || !Number.isFinite(c.roomLoudnessDb) || !Number.isFinite(c.faderDb)) return [];
    const errorDb = leadLevelDb + soundcheckRoleProfile(c.role).balanceOffsetDb - c.roomLoudnessDb;
    if (Math.abs(errorDb) < MIN_MOVE_DB - MOVE_EPSILON_DB) return [];
    const deltaDb = Math.round(errorDb * STEPS_PER_DB) / STEPS_PER_DB;
    return [{ kind: "fader", basis: "measured", channel: c.channel, deltaDb }];
  });
}
