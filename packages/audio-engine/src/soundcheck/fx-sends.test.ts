import { describe, it, expect } from "vitest";
import { recommendFxSends, type RecommendFxSendsInput } from "./fx-sends.js";
import { soundcheckRoleProfile } from "./roles.js";

const vocalFx = soundcheckRoleProfile("lead-vocal").fx!;
const snareFx = soundcheckRoleProfile("snare").fx!;

const input = (over: Partial<RecommendFxSendsInput> = {}): RecommendFxSendsInput => ({
  channels: [{ channel: 1, role: "lead-vocal", sends: [{ bus: 15, on: true, level: -10 }] }],
  fxSlots: [{ slot: 3, buses: [15] }],
  fxReturns: [5, 6, 7].map((fxReturn) => ({ fxReturn, faderDb: -7 })),
  ...over,
});

describe("recommendFxSends", () => {
  it("sets the send and both returns of the slot it feeds from the role table", () => {
    expect(recommendFxSends(input())).toEqual([
      { kind: "fx-send", basis: "role-default", channel: 1, bus: 15, levelDb: vocalFx.sendLevelDb },
      { kind: "fx-return", basis: "role-default", fxReturn: 5, levelDb: vocalFx.returnLevelDb },
      { kind: "fx-return", basis: "role-default", fxReturn: 6, levelDb: vocalFx.returnLevelDb },
    ]);
  });

  it.each([
    ["off", { bus: 15, on: false, level: -10 }],
    ["all the way down", { bus: 15, on: true, level: -Infinity }],
    ["to a bus that feeds no FX slot", { bus: 4, on: true, level: -10 }],
  ])("ignores a send that is %s", (_label, send) => {
    expect(recommendFxSends(input({ channels: [{ channel: 1, role: "lead-vocal", sends: [send] }] }))).toEqual([]);
  });

  it("ignores a role without FX numbers", () => {
    const channels = [{ channel: 1, role: "kick", sends: [{ bus: 15, on: true, level: -10 }] } as const];
    expect(recommendFxSends(input({ channels }))).toEqual([]);
  });

  it("gives a shared return the lowest level its roles ask for", () => {
    const sends = [{ bus: 15, on: true, level: -10 }];
    const channels = [
      { channel: 1, role: "lead-vocal", sends } as const,
      { channel: 2, role: "snare", sends } as const,
    ];
    const returns = recommendFxSends(input({ channels })).filter((r) => r.kind === "fx-return");
    expect(snareFx.returnLevelDb).not.toBe(vocalFx.returnLevelDb);
    expect(returns.map((r) => r.levelDb)).toEqual([5, 6].map(() => Math.min(vocalFx.returnLevelDb, snareFx.returnLevelDb)));
  });

  it("leaves a return that is all the way down", () => {
    const fxReturns = [{ fxReturn: 5, faderDb: -Infinity }, { fxReturn: 6, faderDb: -7 }];
    expect(recommendFxSends(input({ fxReturns })).filter((r) => r.kind === "fx-return")).toHaveLength(1);
  });

  it("suggests a send once when its bus feeds two slots", () => {
    const fxSlots = [{ slot: 1, buses: [15] }, { slot: 3, buses: [15, 15] }];
    expect(recommendFxSends(input({ fxSlots })).filter((r) => r.kind === "fx-send")).toHaveLength(1);
  });
});
