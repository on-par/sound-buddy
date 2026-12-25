import { describe, it, expect } from "vitest";
import { recommendGate, type RecommendGateInput } from "./gate.js";
import { soundcheckRoleProfile } from "./roles.js";

const input = (over: Partial<RecommendGateInput> = {}): RecommendGateInput => ({
  channel: 1,
  levels: { p10Dbfs: -50.2, p50Dbfs: -40, p90Dbfs: -20, p99Dbfs: -10 },
  stemToConsoleOffsetDb: 0,
  role: "kick",
  current: { on: false, mode: "GATE", thr: -80, range: 60, attack: 10, hold: 50.2, release: 258 },
  ...over,
});

describe("recommendGate", () => {
  it.each(["kick", "snare", "tom"] as const)("sets %s to P10 + 6 dB on the grid with the role's times", (role) => {
    // -50.2 + 6 = -44.2, on the 0.5 dB grid.
    expect(recommendGate(input({ role }))).toEqual({
      kind: "gate",
      basis: "measured",
      channel: 1,
      thresholdDb: -44,
      ...soundcheckRoleProfile(role).gate,
    });
  });

  it("moves the threshold with the stem to console offset", () => {
    expect(recommendGate(input({ stemToConsoleOffsetDb: -10 }))!.thresholdDb).toBeCloseTo(-54, 9);
  });

  it("accepts a spread of exactly 20 dB and leaves a smaller one alone", () => {
    const levels = { p10Dbfs: -40.1, p50Dbfs: -30, p90Dbfs: -20.1, p99Dbfs: -10 };
    expect(recommendGate(input({ levels }))).not.toBeNull();
    expect(recommendGate(input({ levels: { ...levels, p90Dbfs: -20.2 } }))).toBeNull();
  });

  it.each(["lead-vocal", "bass", "hi-hat", "other"] as const)("leaves %s alone", (role) => {
    expect(recommendGate(input({ role }))).toBeNull();
  });

  it("leaves a ducker alone", () => {
    expect(recommendGate(input({ current: { ...input().current, mode: "DUCK" } }))).toBeNull();
  });

  it.each([Number.NaN, -40, 50])("returns nothing when an offset of %d leaves the console's range", (stemToConsoleOffsetDb) => {
    expect(recommendGate(input({ stemToConsoleOffsetDb }))).toBeNull();
  });
});
