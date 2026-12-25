import type { CompressorRecommendation, LevelDistribution, SoundcheckRole } from "./types.js";

/** Same fields as ChannelDynamics in packages/console, which this package does not depend on. */
export interface CompressorSettings {
  on: boolean;
  /** Console mode token. Only "COMP" gets a recommendation. */
  mode: string;
  thr: number;
  ratio: number;
  knee: number;
  mgain: number;
}

export interface RecommendCompressorInput {
  channel: number;
  /** Dry stem levels. */
  levels: LevelDistribution;
  /** Added to a stem level to get the level at the console's compressor (dB). */
  stemToConsoleOffsetDb: number;
  role: SoundcheckRole;
  current: CompressorSettings;
}

export function recommendCompressor(_input: RecommendCompressorInput): CompressorRecommendation | null {
  throw new Error("recommendCompressor is a contract stub. Build soundcheck/dynamics.ts before calling it.");
}
