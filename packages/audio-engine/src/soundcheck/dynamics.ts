import { soundcheckRoleProfile } from "./roles.js";
import type { CompressorRecommendation, LevelDistribution, SoundcheckRole } from "./types.js";

/** The only console mode where a lower threshold means more gain reduction. */
const COMPRESSOR_MODE = "COMP";

/**
 * Lowest crest (dB) that earns each ratio, highest first. Peakier material gets
 * the higher ratio. The ratios are entries of RATIO_TOKENS (ADR-0163 §3).
 * PROVISIONAL crest limits, signed off together with the role table.
 */
const RATIO_BY_CREST: ReadonlyArray<{ minCrestDb: number; ratio: CompressorRecommendation["ratio"] }> = [
  { minCrestDb: 18, ratio: 4 },
  { minCrestDb: 12, ratio: 3 },
];
/** dB. A crest computed from two levels can land just under its limit. */
const CREST_EPSILON_DB = 1e-9;
const LOWEST_RATIO: CompressorRecommendation["ratio"] = 2;

/** Same limit as OVER_COMP_GR_DB_THRESHOLD in the Mixer's rules.ts. */
const MAX_PREDICTED_REDUCTION_DB = 10;

/** Console threshold range and grid. */
const THRESHOLD_MIN_DB = -60;
const THRESHOLD_MAX_DB = 0;
const GRID_DB = 0.5;
/** Grid steps. Absorbs float noise when a value sits on the grid. */
const GRID_EPSILON = 1e-9;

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
  /** Dry stem crest (dB). Picks the ratio, so nothing is recommended without it. */
  crestDb?: number | null;
  /** Added to a stem level to get the level at the console's compressor (dB). */
  stemToConsoleOffsetDb: number;
  role: SoundcheckRole;
  current: CompressorSettings;
}

function ratioForCrest(crestDb: number): CompressorRecommendation["ratio"] {
  return RATIO_BY_CREST.find((step) => crestDb >= step.minCrestDb - CREST_EPSILON_DB)?.ratio ?? LOWEST_RATIO;
}

/** Lowest grid value strictly above `db`. */
function gridAbove(db: number): number {
  return (Math.floor(db / GRID_DB + GRID_EPSILON) + 1) * GRID_DB;
}

function toGrid(db: number): number {
  return Math.round(db / GRID_DB) * GRID_DB;
}

/**
 * Target settings, not clamped to a step: the writer does that. Reduction is
 * predicted with a hard knee. null = leave the compressor as it is.
 */
export function recommendCompressor(input: RecommendCompressorInput): CompressorRecommendation | null {
  const profile = soundcheckRoleProfile(input.role).compressor;
  const crestDb = input.crestDb ?? Number.NaN;
  if (input.current.mode !== COMPRESSOR_MODE || profile === null || !Number.isFinite(crestDb)) return null;

  const ratio = ratioForCrest(crestDb);
  const slope = 1 - 1 / ratio;
  const p50 = input.levels.p50Dbfs + input.stemToConsoleOffsetDb;
  const p90 = input.levels.p90Dbfs + input.stemToConsoleOffsetDb;
  const p99 = input.levels.p99Dbfs + input.stemToConsoleOffsetDb;
  if (![p50, p90, p99].every(Number.isFinite)) return null;

  const thresholdDb = Math.max(
    toGrid(p90 - profile.targetReductionDb / slope),
    gridAbove(p99 - MAX_PREDICTED_REDUCTION_DB / slope),
  );
  if (thresholdDb < THRESHOLD_MIN_DB || thresholdDb > THRESHOLD_MAX_DB) return null;

  const reductionAt = (levelDb: number): number => Math.max(0, levelDb - thresholdDb) * slope;
  return {
    kind: "compressor",
    basis: "measured",
    channel: input.channel,
    thresholdDb,
    ratio,
    knee: profile.knee,
    // Restores the median level only, so quiet passages gain as little as possible before feedback.
    makeupDb: toGrid(reductionAt(p50)),
    attackMs: profile.attackMs,
    releaseMs: profile.releaseMs,
    predictedReductionDb: reductionAt(p99),
  };
}
