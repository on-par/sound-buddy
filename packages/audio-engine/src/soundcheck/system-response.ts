import { eqCurveDb, type ChannelEq } from "../vocal-eq/peq.js";

/** Fewer channels than this cannot separate the PA and room from the sources. */
export const MIN_SYSTEM_RESPONSE_CHANNELS = 3;

/** A point with a signal-to-noise weight under this is too close to the noise to use. */
const MIN_USABLE_WEIGHT = 0.5;

export interface SystemResponseChannel {
  channel: number;
  /**
   * Curves are compared at their own level, so all channels need the same
   * level reference: a fader or gain difference reads as PA and room response.
   */
  roomCurveDb: readonly number[];
  dryCurveDb: readonly number[];
  currentEq: ChannelEq;
  /** Signal-to-noise weight (0 to 1) per grid point. Absent = every point is usable. */
  pointWeights?: readonly number[];
}

export interface SystemResponseInput {
  freqs: readonly number[];
  channels: readonly SystemResponseChannel[];
}

/** Reported to the engineer only. Never written to the console. */
export interface SystemResponse {
  /** The covered grid points only; a point too few channels cover is left out. */
  freqs: readonly number[];
  /** Median PA and room magnitude (dB) per entry of `freqs`. */
  magnitudeDb: number[];
  channelCount: number;
}

function assertGridLength(channel: number, name: string, values: readonly number[], pointCount: number): void {
  if (values.length !== pointCount) {
    throw new Error(
      `The ${name} of channel ${channel} has ${values.length} values but the frequency grid has ${pointCount} points; pass one value per grid point.`,
    );
  }
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Room minus dry minus the channel's own EQ, or null where the channel has no usable signal. */
function channelResponse(c: SystemResponseChannel, freqs: readonly number[]): Array<number | null> {
  assertGridLength(c.channel, "room curve", c.roomCurveDb, freqs.length);
  assertGridLength(c.channel, "dry curve", c.dryCurveDb, freqs.length);
  if (c.pointWeights) assertGridLength(c.channel, "point weights", c.pointWeights, freqs.length);
  const eq = eqCurveDb(c.currentEq, freqs);
  return freqs.map((_, i) => {
    const response = c.roomCurveDb[i] - c.dryCurveDb[i] - eq[i];
    const usable = (c.pointWeights?.[i] ?? 1) >= MIN_USABLE_WEIGHT && Number.isFinite(response);
    return usable ? response : null;
  });
}

/** Median PA and room response, or null when no point has MIN_SYSTEM_RESPONSE_CHANNELS channels. */
export function estimateSystemResponse(input: SystemResponseInput): SystemResponse | null {
  const responses = input.channels.map((c) => channelResponse(c, input.freqs));
  const freqs: number[] = [];
  const magnitudeDb: number[] = [];
  const contributors = new Set<number>();
  input.freqs.forEach((f, i) => {
    const covering = responses.flatMap((r, index) => {
      const db = r[i];
      return db === null ? [] : [{ index, db }];
    });
    if (covering.length < MIN_SYSTEM_RESPONSE_CHANNELS) return;
    for (const { index } of covering) contributors.add(index);
    freqs.push(f);
    magnitudeDb.push(median(covering.map((c) => c.db)));
  });
  return freqs.length === 0 ? null : { freqs, magnitudeDb, channelCount: contributors.size };
}
