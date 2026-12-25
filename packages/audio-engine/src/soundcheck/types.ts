// Virtual Soundcheck shapes shared by the modules in this folder.
//
// Everything is in engineering units (dB, Hz, ms). OSC floats, addresses and
// console enums live in packages/console; the renderer DTOs live in
// app/electron/ipc/virtual-soundcheck-contract.ts.

import type { ListenFeatures } from "../analyze/listen-features.js";
import type { EqBand, HighPass } from "../vocal-eq/peq.js";

/** What a channel carries. The app contract mirrors this list; an app test keeps the two equal. */
export const SOUNDCHECK_ROLES = [
  "lead-vocal",
  "backing-vocal",
  "speech",
  "kick",
  "snare",
  "tom",
  "hi-hat",
  "overhead",
  "percussion",
  "bass",
  "electric-guitar",
  "acoustic-guitar",
  "keys",
  "playback",
  "other",
] as const;

export type SoundcheckRole = (typeof SOUNDCHECK_ROLES)[number];

/** Outcome of comparing the pass before a change with the pass after it. */
export const SOUNDCHECK_VERDICTS = ["improved", "unchanged", "worse", "inconclusive"] as const;

export type SoundcheckVerdict = (typeof SOUNDCHECK_VERDICTS)[number];

/** Percentiles of the short-term level over one pass (dBFS). */
export interface LevelDistribution {
  p10Dbfs: number;
  p50Dbfs: number;
  p90Dbfs: number;
  p99Dbfs: number;
}

/** One signal (the room mic, or the dry stem) measured over one pass. */
export interface SoundcheckSignalMeasurement {
  /** Average spectrum (dB) on the pass's `freqs`. */
  curveDb: readonly number[];
  rmsDbfs: number;
  peakDbfs: number;
  /** Integrated loudness, or null when the pass is too quiet or short to gate. */
  loudnessDb: number | null;
  features: ListenFeatures;
  levels: LevelDistribution;
}

/** One channel played alone through the desk and measured in the room. */
export interface SoundcheckPassMeasurement {
  /** 1-based console input channel. */
  channel: number;
  durationSec: number;
  /** The 48-point analysis grid (GRID_FREQS). */
  freqs: readonly number[];
  room: SoundcheckSignalMeasurement;
  /** null when the player reported no stem analysis for this pass. */
  dry: SoundcheckSignalMeasurement | null;
  /** Room noise spectrum (dB) with nothing playing, or null when it was not taken. */
  noiseCurveDb: readonly number[] | null;
}

/** measured: derived from this pass. role-default: read from the role table. */
export type RecommendationBasis = "measured" | "role-default";

interface RecommendationBase {
  basis: RecommendationBasis;
}

/** The whole channel EQ to set (absolute, never on top of the current one). */
export interface EqRecommendation extends RecommendationBase {
  kind: "eq";
  channel: number;
  /** null = leave the high-pass as it is. */
  hpf: HighPass | null;
  /** Up to four bell bands. */
  bands: EqBand[];
  /** Predicted change (dB) on the analysis grid, relative to the current EQ. */
  predictedDeltaDb: number[];
  errorBeforeDb: number;
  errorAfterDb: number;
}

export interface CompressorRecommendation extends RecommendationBase {
  kind: "compressor";
  channel: number;
  thresholdDb: number;
  ratio: 2 | 3 | 4;
  /** The console's own knee setting. Reported only: ADR-0176 §4 keeps it unwritable. */
  knee: number;
  makeupDb: number;
  attackMs: number;
  releaseMs: number;
  /** Predicted gain reduction (positive dB) at the 99th percentile level. */
  predictedReductionDb: number;
}

export interface GateRecommendation extends RecommendationBase {
  kind: "gate";
  channel: number;
  thresholdDb: number;
  rangeDb: number;
  holdMs: number;
  releaseMs: number;
}

export interface FaderRecommendation extends RecommendationBase {
  kind: "fader";
  channel: number;
  /** Change from the current fader position (dB). */
  deltaDb: number;
}

export interface FxSendRecommendation extends RecommendationBase {
  kind: "fx-send";
  channel: number;
  /** 1-based mix bus that feeds an FX slot. */
  bus: number;
  levelDb: number;
}

export interface FxReturnRecommendation extends RecommendationBase {
  kind: "fx-return";
  /** 1-based FX return. */
  fxReturn: number;
  levelDb: number;
}

export type SoundcheckRecommendation =
  | EqRecommendation
  | CompressorRecommendation
  | GateRecommendation
  | FaderRecommendation
  | FxSendRecommendation
  | FxReturnRecommendation;

/** One row of the role table. */
export interface SoundcheckRoleProfile {
  role: SoundcheckRole;
  /** Only percussive roles get a gate suggestion. */
  percussive: boolean;
  /** Solo room loudness relative to the anchor channel (dB). */
  balanceOffsetDb: number;
  /** null = no compressor suggestion for this role. */
  compressor: { targetReductionDb: number; attackMs: number; releaseMs: number; knee: number } | null;
  /** null = no gate suggestion for this role. */
  gate: { rangeDb: number; holdMs: number; releaseMs: number } | null;
  /** null = no FX suggestion for this role. */
  fx: { sendLevelDb: number; returnLevelDb: number } | null;
}
