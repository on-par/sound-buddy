import type { ChannelEq } from "../vocal-eq/peq.js";

/** Fewer channels than this cannot separate the PA and room from the sources. */
export const MIN_SYSTEM_RESPONSE_CHANNELS = 3;

export interface SystemResponseChannel {
  channel: number;
  roomCurveDb: readonly number[];
  dryCurveDb: readonly number[];
  currentEq: ChannelEq;
}

export interface SystemResponseInput {
  freqs: readonly number[];
  channels: readonly SystemResponseChannel[];
}

/** Reported to the engineer only. Never written to the console. */
export interface SystemResponse {
  freqs: readonly number[];
  /** Median PA and room magnitude (dB) per grid point. */
  magnitudeDb: number[];
  channelCount: number;
}

/** Median PA and room response, or null with fewer than MIN_SYSTEM_RESPONSE_CHANNELS channels. */
export function estimateSystemResponse(_input: SystemResponseInput): SystemResponse | null {
  throw new Error("estimateSystemResponse is a contract stub. Build soundcheck/system-response.ts before calling it.");
}
