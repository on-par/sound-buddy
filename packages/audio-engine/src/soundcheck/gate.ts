import { soundcheckRoleProfile } from "./roles.js";
import type { GateRecommendation, LevelDistribution, SoundcheckRole } from "./types.js";

/** A ducker uses the same parameters for the opposite job (ADR-0176 §6). */
const DUCKER_MODE = "DUCK";
/** Smallest P90 - P10 spread that separates the hits from the bleed. */
const MIN_SPREAD_DB = 20;
const SPREAD_EPSILON_DB = 1e-9;
/** How far above the bleed (P10) the gate opens. */
const THRESHOLD_ABOVE_P10_DB = 6;
/** Console threshold range and grid. */
const THRESHOLD_MIN_DB = -80;
const THRESHOLD_MAX_DB = 0;
const THRESHOLD_GRID_DB = 0.5;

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

/** Target settings, not clamped to a step: the writer does that. null = leave the gate as it is. */
export function recommendGate(input: RecommendGateInput): GateRecommendation | null {
  const { percussive, gate } = soundcheckRoleProfile(input.role);
  if (!percussive || gate === null || input.current.mode === DUCKER_MODE) return null;

  const { p10Dbfs, p90Dbfs } = input.levels;
  if (p90Dbfs - p10Dbfs < MIN_SPREAD_DB - SPREAD_EPSILON_DB) return null;

  const opensAtDb = p10Dbfs + input.stemToConsoleOffsetDb + THRESHOLD_ABOVE_P10_DB;
  const thresholdDb = Math.round(opensAtDb / THRESHOLD_GRID_DB) * THRESHOLD_GRID_DB;
  // Also false for NaN, so an unreadable level gives no recommendation.
  if (!(thresholdDb >= THRESHOLD_MIN_DB && thresholdDb <= THRESHOLD_MAX_DB)) return null;

  return { kind: "gate", basis: "measured", channel: input.channel, thresholdDb, ...gate };
}
