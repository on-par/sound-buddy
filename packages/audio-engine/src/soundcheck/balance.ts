import type { FaderRecommendation, SoundcheckRole } from "./types.js";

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

/** One entry per channel whose fader should move. */
export function recommendBalance(_input: RecommendBalanceInput): FaderRecommendation[] {
  throw new Error("recommendBalance is a contract stub. Build soundcheck/balance.ts before calling it.");
}
