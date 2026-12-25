import type { FxReturnRecommendation, FxSendRecommendation, SoundcheckRole } from "./types.js";

/** Same fields as ChannelSend in packages/console, less the channel. */
export interface FxChannelSend {
  bus: number;
  on: boolean;
  /** dB, or -Infinity when the send is all the way down. */
  level: number;
}

export interface FxSendsChannel {
  channel: number;
  role: SoundcheckRole;
  sends: readonly FxChannelSend[];
}

export interface FxSlotSource {
  slot: number;
  /** Mix buses that feed the slot. */
  buses: readonly number[];
}

export interface FxReturnLevel {
  fxReturn: number;
  faderDb: number;
}

export interface RecommendFxSendsInput {
  channels: readonly FxSendsChannel[];
  fxSlots: readonly FxSlotSource[];
  fxReturns: readonly FxReturnLevel[];
}

export function recommendFxSends(_input: RecommendFxSendsInput): Array<FxSendRecommendation | FxReturnRecommendation> {
  throw new Error("recommendFxSends is a contract stub. Build soundcheck/fx-sends.ts before calling it.");
}
