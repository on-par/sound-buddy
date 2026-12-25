import type { GateRecommendation, LevelDistribution, SoundcheckRole } from "./types.js";

/** Same fields as ChannelGate in packages/console, which this package does not depend on. */
export interface GateSettings {
  on: boolean;
  /** Console mode token. */
  mode: string;
  thr: number;
  range: number;
  attack: number;
  hold: number;
  release: number;
}

export interface RecommendGateInput {
  channel: number;
  /** Dry stem levels. */
  levels: LevelDistribution;
  /** Added to a stem level to get the level at the console's gate (dB). */
  stemToConsoleOffsetDb: number;
  role: SoundcheckRole;
  current: GateSettings;
}

/** null = leave the gate as it is. */
export function recommendGate(_input: RecommendGateInput): GateRecommendation | null {
  throw new Error("recommendGate is a contract stub. Build soundcheck/gate.ts before calling it.");
}
