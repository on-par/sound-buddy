import { describe, it, expect } from "vitest";
import { recommendCompressor, type RecommendCompressorInput } from "./dynamics.js";
import { soundcheckRoleProfile } from "./roles.js";

/** ADR-0163 §3 list. The console package owns it and this package does not depend on that one. */
const RATIO_TOKENS = ["1.1", "1.3", "1.5", "2.0", "2.5", "3.0", "4.0", "5.0", "7.0", "10", "20", "100"];
const OVER_COMPRESSION_DB = 10;

// Lead vocal: target reduction 4 dB.
const input = (over: Partial<RecommendCompressorInput> = {}): RecommendCompressorInput => ({
  channel: 5,
  levels: { p10Dbfs: -45, p50Dbfs: -26, p90Dbfs: -20, p99Dbfs: -16 },
  crestDb: 14,
  stemToConsoleOffsetDb: 0,
  role: "lead-vocal",
  current: { on: true, mode: "COMP", thr: -23, ratio: 5, knee: 1, mgain: 0 },
  ...over,
});

describe("recommendCompressor", () => {
  it("matches the hand-computed 3:1 case", () => {
    // T = -20 - 4 / (1 - 1/3) = -26. At P99: (-16 + 26) * 2/3 = 6.667. P50 sits on T, so no makeup.
    const rec = recommendCompressor(input());
    const profile = soundcheckRoleProfile("lead-vocal").compressor!;
    expect(rec).toMatchObject({
      kind: "compressor",
      basis: "measured",
      channel: 5,
      ratio: 3,
      thresholdDb: -26,
      makeupDb: 0,
      attackMs: profile.attackMs,
      releaseMs: profile.releaseMs,
      knee: profile.knee,
    });
    expect(rec!.predictedReductionDb).toBeCloseTo(20 / 3, 9);
  });

  it.each([
    [11.9, 2, -28], // -20 - 4 / 0.5
    [12, 3, -26],
    [17.9, 3, -26],
    [-4.4 - -16.4, 3, -26], // 12 dB, less float noise
    [18, 4, -25.5], // -20 - 4 / 0.75 = -25.33, on the 0.5 dB grid
  ])("picks the ratio for a crest of %d dB and solves the threshold for it", (crestDb, ratio, thresholdDb) => {
    const rec = recommendCompressor(input({ crestDb }))!;
    expect(rec.ratio).toBe(ratio);
    expect(rec.thresholdDb).toBeCloseTo(thresholdDb, 9);
    expect(RATIO_TOKENS).toContain(rec.ratio.toFixed(1));
  });

  it("moves the threshold with the stem to console offset", () => {
    expect(recommendCompressor(input({ stemToConsoleOffsetDb: 6 }))!.thresholdDb).toBeCloseTo(-20, 9);
  });

  it("makes up only what the median level loses", () => {
    // T = -26, P50 = -23: (3) * 2/3 = 2 dB.
    const levels = { p10Dbfs: -45, p50Dbfs: -23, p90Dbfs: -20, p99Dbfs: -16 };
    expect(recommendCompressor(input({ levels }))!.makeupDb).toBeCloseTo(2, 9);
  });

  it("raises the threshold until P99 stays under the over-compression limit", () => {
    // 4:1 wants -25.5, which is 15.4 dB at P99. The limit is -5 - 10 / 0.75 = -18.33, so -18 gives 9.75.
    const levels = { p10Dbfs: -45, p50Dbfs: -26, p90Dbfs: -20, p99Dbfs: -5 };
    const rec = recommendCompressor(input({ levels, crestDb: 20 }))!;
    expect(rec.thresholdDb).toBeCloseTo(-18, 9);
    expect(rec.predictedReductionDb).toBeCloseTo(9.75, 9);
  });

  it("stays strictly under the limit when it lands exactly on the grid", () => {
    // 2:1 limit is -4 - 10 / 0.5 = -24, which would give exactly 10 dB.
    const levels = { p10Dbfs: -45, p50Dbfs: -26, p90Dbfs: -20, p99Dbfs: -4 };
    const rec = recommendCompressor(input({ levels, crestDb: 8 }))!;
    expect(rec.thresholdDb).toBeCloseTo(-23.5, 9);
    expect(rec.predictedReductionDb).toBeLessThan(OVER_COMPRESSION_DB);
  });

  it.each(["EXP", "comp", ""])("returns nothing in mode %j", (mode) => {
    expect(recommendCompressor(input({ current: { ...input().current, mode } }))).toBeNull();
  });

  it.each(["p50Dbfs", "p90Dbfs", "p99Dbfs"] as const)("returns nothing when %s is unreadable", (key) => {
    expect(recommendCompressor(input({ levels: { ...input().levels, [key]: Number.NaN } }))).toBeNull();
  });

  it("returns nothing for a role without compressor numbers", () => {
    expect(recommendCompressor(input({ role: "other" }))).toBeNull();
  });

  it.each([undefined, null, Number.NaN])("returns nothing when the crest is %s", (crestDb) => {
    expect(recommendCompressor(input({ crestDb }))).toBeNull();
  });

  it.each([
    ["unreadable", Number.NaN],
    ["below the console's range", -50],
    ["above the console's range", 40],
  ])("returns nothing when the threshold is %s", (_label, stemToConsoleOffsetDb) => {
    expect(recommendCompressor(input({ stemToConsoleOffsetDb }))).toBeNull();
  });
});
