import { soundcheckRoleProfile } from "./roles.js";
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

/** Slot 1 comes back on returns 1 and 2, slot 2 on 3 and 4, and so on. */
const RETURNS_PER_SLOT = 2;

/** Same rule as isActiveSend in packages/console. */
function isActive(send: FxChannelSend): boolean {
  return send.on && Number.isFinite(send.level);
}

/**
 * Role table levels for active sends to FX buses, then for the returns of the
 * slots those sends feed. A return shared by several roles gets the lowest level
 * any of them asks for. Levels are targets: the writer clamps the step.
 */
export function recommendFxSends(input: RecommendFxSendsInput): Array<FxSendRecommendation | FxReturnRecommendation> {
  const sends: FxSendRecommendation[] = [];
  const returnLevels = new Map<number, number>();

  for (const { channel, role, sends: channelSends } of input.channels) {
    const { fx } = soundcheckRoleProfile(role);
    if (fx === null) continue;
    for (const send of channelSends) {
      const slots = input.fxSlots.filter((s) => s.buses.includes(send.bus));
      if (slots.length === 0 || !isActive(send)) continue;
      sends.push({ kind: "fx-send", basis: "role-default", channel, bus: send.bus, levelDb: fx.sendLevelDb });
      for (const { slot } of slots) {
        returnLevels.set(slot, Math.min(returnLevels.get(slot) ?? Infinity, fx.returnLevelDb));
      }
    }
  }

  const returns = input.fxReturns.flatMap(({ fxReturn, faderDb }): FxReturnRecommendation[] => {
    const levelDb = returnLevels.get(Math.ceil(fxReturn / RETURNS_PER_SLOT));
    if (levelDb === undefined || !Number.isFinite(faderDb)) return [];
    return [{ kind: "fx-return", basis: "role-default", fxReturn, levelDb }];
  });
  return [...sends, ...returns];
}
