// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Turns the measurement mic's meter ticks into one measurement per Virtual
// Soundcheck pass (ADR-0176). Pure: no Electron, no I/O, no clock. Times are
// epoch seconds, the unit of stream.py's `ts`; pass boundaries must use it too.
//
// Levels and magnitude curves only. The mic runs on its own clock, so nothing
// here compares its timing with the playback.
//
// The audio-engine helpers are injected (PassEngine) because the app loads the
// engine at run time through an Electron-aware loader (see ipc/engine-loader.ts).

import type {
  ListenBlockSummary,
  ListenFeatures,
  ListenTick,
} from '@sound-buddy/audio-engine/dist-cjs/analyze/listen-features';
import type {
  LevelDistribution,
  SoundcheckPassMeasurement,
} from '@sound-buddy/audio-engine/dist-cjs/soundcheck/index';

type ListenFeaturesModule = typeof import('@sound-buddy/audio-engine/dist-cjs/analyze/listen-features');

/** What this module needs from analyze/listen-features.js and profiles/index.js. */
export interface PassEngine
  extends Pick<ListenFeaturesModule, 'extractTickListenFeatures' | 'integratedLoudnessDb' | 'loudnessRangeDb'> {
  /** GRID_FREQS */
  gridFreqs: readonly number[];
}

/** Points in stream.py's meter curve (GRID_POINTS). */
const CURVE_POINTS = 48;
const MS_PER_SECOND = 1000;
/** Longest silence from the stream that still leaves a trustworthy average. */
const MAX_TICK_GAP_SEC = 1;
/** Loudness is gated over blocks of this length, as the Mixer listen store does. */
const LOUDNESS_BLOCK_SEC = 1;
/** Slack for time arithmetic: epoch seconds in a double resolve to about 0.2 µs. */
const TIME_EPSILON_SEC = 1e-6;
const DB_EPSILON = 1e-6;

/** Default margin over ambient (dB) for a curve point to count. */
export const USABLE_MARGIN_DB = 10;
/** Two passes agree within both of these (dB). */
export const PASS_RMS_TOLERANCE_DB = 1.0;
export const PASS_CURVE_TOLERANCE_DB = 1.5;

/** One meter tick of the measurement mic. */
export interface PassTick {
  /** Epoch seconds. */
  ts: number;
  rms: number;
  peak: number;
  clipping: boolean;
  curve: number[];
}

export interface AmbientMeasurement {
  curveDb: readonly number[];
  rmsDbfs: number;
  tickCount: number;
}

export type PassInvalidReason = 'too-few-ticks' | 'tick-gap';

/** The engine's pass shape plus how far the capture itself can be trusted. */
export interface PassMeasurement extends SoundcheckPassMeasurement {
  /**
   * True when any kept tick clipped. stream.py latches a clip for 1.5 s, longer
   * than the guard, so a clip just before the pass can still set this.
   */
  clipping: boolean;
  /** Ticks kept after the guard. */
  tickCount: number;
  /** The mic is treated as running on its own clock, never the playback's (ADR 0003). */
  clockDomain: 'independent';
  valid: boolean;
  invalidReason: PassInvalidReason | null;
}

export interface PassCollectorOptions {
  /** Time after the pass start whose ticks are dropped. */
  guardMs: number;
  /** Fewer kept ticks than this make the pass invalid. No ticks at all always does. */
  minTicks: number;
}

export interface PassStart {
  /** 1-based console input channel. */
  channel: number;
  /** Epoch seconds. */
  ts: number;
  /** Room noise taken before the pass, or null. */
  ambient: AmbientMeasurement | null;
}

export interface PassCollector {
  /** Opens a pass. A pass still open is dropped. */
  startPass(start: PassStart): void;
  /** Ignored while no pass is open. */
  addTick(tick: PassTick): void;
  /** Closes the pass at `ts` (epoch seconds) and measures it. */
  endPass(ts: number): PassMeasurement;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isCurve(value: unknown): value is number[] {
  return Array.isArray(value) && value.length === CURVE_POINTS && value.every(isFiniteNumber);
}

/**
 * The mic strip of one measurement line, or null when it is not a complete
 * meter tick. Other line types are skipped quietly; a broken meter tick is
 * reported to `warn` (the caller's logger), by field name only.
 */
export function passTickFrom(line: Record<string, unknown>, warn: (message: string) => void): PassTick | null {
  if (line.type !== 'meter') return null;
  const drop = (field: string): null => {
    warn(`measurement tick dropped: missing or invalid "${field}"`);
    return null;
  };
  // The measurement stream always captures exactly one strip (#1524).
  const strip = Array.isArray(line.channels) ? (line.channels[0] as Record<string, unknown> | undefined) : undefined;
  if (!strip) return drop('channels');
  const { ts } = line;
  const { rms, peak, clipping, curve } = strip;
  if (!isFiniteNumber(ts)) return drop('ts');
  if (!isFiniteNumber(rms)) return drop('rms');
  if (!isFiniteNumber(peak)) return drop('peak');
  if (!isCurve(curve)) return drop('curve');
  return { ts, rms, peak, clipping: clipping === true, curve };
}

function dbToPower(db: number): number {
  return 10 ** (db / 10);
}

function mean(values: readonly number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, v) => sum + v, 0) / values.length;
}

/** Mean in the power domain; -Infinity when empty. */
function powerMeanDb(levels: readonly number[]): number {
  return 10 * Math.log10(mean(levels.map(dbToPower)));
}

function powerMeanCurve(ticks: readonly PassTick[]): number[] {
  return Array.from({ length: CURVE_POINTS }, (_, i) => powerMeanDb(ticks.map((t) => t.curve[i])));
}

function maxPeak(ticks: readonly PassTick[]): number {
  return Math.max(...ticks.map((t) => t.peak));
}

/** Linear-interpolated percentiles of the tick levels. */
function levelDistribution(ticks: readonly PassTick[]): LevelDistribution {
  const sorted = ticks.map((t) => t.rms).sort((a, b) => a - b);
  const at = (fraction: number): number => {
    if (sorted.length === 0) return -Infinity;
    const position = fraction * (sorted.length - 1);
    const low = Math.floor(position);
    const high = Math.ceil(position);
    return sorted[low] + (sorted[high] - sorted[low]) * (position - low);
  };
  return { p10Dbfs: at(0.1), p50Dbfs: at(0.5), p90Dbfs: at(0.9), p99Dbfs: at(0.99) };
}

/**
 * One block per full second. The engine weighs every block equally, so a partial
 * last second joins the block before it instead of counting as a whole one.
 */
function loudnessBlocks(ticks: readonly PassTick[], startSec: number, durationSec: number): ListenBlockSummary[] {
  const lastIndex = Math.max(0, Math.floor((durationSec + TIME_EPSILON_SEC) / LOUDNESS_BLOCK_SEC) - 1);
  const blocks = new Map<number, PassTick[]>();
  for (const tick of ticks) {
    const index = Math.min(lastIndex, Math.floor((tick.ts - startSec + TIME_EPSILON_SEC) / LOUDNESS_BLOCK_SEC));
    const block = blocks.get(index);
    if (block) block.push(tick);
    else blocks.set(index, [tick]);
  }
  return [...blocks.values()].map((block) => ({
    meanSquare: mean(block.map((t) => dbToPower(t.rms))),
    peakDbfs: maxPeak(block),
  }));
}

/** True when the stream went quiet for too long anywhere in the kept span, ends included. */
function hasTickGap(ticks: readonly PassTick[], fromSec: number, toSec: number): boolean {
  const times = [fromSec, ...ticks.map((t) => t.ts), toSec];
  return times.some((ts, i) => i > 0 && ts - times[i - 1] > MAX_TICK_GAP_SEC + TIME_EPSILON_SEC);
}

export function createPassCollector({ guardMs, minTicks }: PassCollectorOptions, engine: PassEngine): PassCollector {
  let open: { start: PassStart; ticks: PassTick[] } | null = null;

  function measure(start: PassStart, collected: readonly PassTick[], endSec: number): PassMeasurement {
    const fromSec = start.ts + guardMs / MS_PER_SECOND;
    const ticks = collected.filter((t) => t.ts >= fromSec - TIME_EPSILON_SEC && t.ts <= endSec + TIME_EPSILON_SEC);
    const durationSec = Math.max(0, endSec - fromSec);
    const peakDbfs = maxPeak(ticks);

    const blocks = loudnessBlocks(ticks, fromSec, durationSec);
    const loudness = engine.integratedLoudnessDb(blocks);
    const loudnessDb = Number.isFinite(loudness) ? loudness : null;
    // One call over the whole pass describes the whole pass, but it sees a
    // single block, so plrDb and lraDb come from the blocks. psrDb is left as
    // the engine gives it: over one block it equals crestDb.
    const listenTicks: readonly ListenTick[] = ticks;
    const features: ListenFeatures = {
      ...engine.extractTickListenFeatures(listenTicks, durationSec).features,
      plrDb: loudnessDb === null ? null : peakDbfs - loudnessDb,
      lraDb: engine.loudnessRangeDb(blocks),
    };

    let invalidReason: PassInvalidReason | null = null;
    if (ticks.length === 0 || ticks.length < minTicks) invalidReason = 'too-few-ticks';
    else if (hasTickGap(ticks, fromSec, endSec)) invalidReason = 'tick-gap';

    return {
      channel: start.channel,
      durationSec,
      freqs: engine.gridFreqs,
      room: {
        curveDb: powerMeanCurve(ticks),
        rmsDbfs: powerMeanDb(ticks.map((t) => t.rms)),
        peakDbfs,
        loudnessDb,
        features,
        levels: levelDistribution(ticks),
      },
      dry: null,
      noiseCurveDb: start.ambient?.curveDb ?? null,
      clipping: ticks.some((t) => t.clipping),
      tickCount: ticks.length,
      clockDomain: 'independent',
      valid: invalidReason === null,
      invalidReason,
    };
  }

  return {
    startPass(start) {
      open = { start, ticks: [] };
    },
    addTick(tick) {
      open?.ticks.push(tick);
    },
    endPass(ts) {
      if (!open) throw new Error('No measurement pass is open. Call startPass before endPass.');
      const { start, ticks } = open;
      open = null;
      return measure(start, ticks, ts);
    },
  };
}

/** Room noise with nothing playing, or null when no tick was captured. */
export function ambientFrom(ticks: readonly PassTick[]): AmbientMeasurement | null {
  if (ticks.length === 0) return null;
  return {
    curveDb: powerMeanCurve(ticks),
    rmsDbfs: powerMeanDb(ticks.map((t) => t.rms)),
    tickCount: ticks.length,
  };
}

/** Per curve point: true when the pass is at least `marginDb` above ambient. */
export function usablePoints(
  pass: SoundcheckPassMeasurement,
  ambient: AmbientMeasurement,
  marginDb = USABLE_MARGIN_DB,
): boolean[] {
  return pass.room.curveDb.map((db, i) => db - ambient.curveDb[i] >= marginDb - DB_EPSILON);
}

/** True when two valid passes repeat within the level and curve tolerances. */
export function passesAgree(a: PassMeasurement, b: PassMeasurement): boolean {
  if (!a.valid || !b.valid) return false;
  const rmsDifference = Math.abs(a.room.rmsDbfs - b.room.rmsDbfs);
  const curveDifference = Math.sqrt(mean(a.room.curveDb.map((db, i) => (db - b.room.curveDb[i]) ** 2)));
  return (
    rmsDifference <= PASS_RMS_TOLERANCE_DB + DB_EPSILON && curveDifference <= PASS_CURVE_TOLERANCE_DB + DB_EPSILON
  );
}
