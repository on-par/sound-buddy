import { describe, it, expect } from "vitest";
import { recommendCompressor } from "./dynamics.js";

describe("recommendCompressor (contract stub)", () => {
  it("refuses to supply a value until its rules are built", () => {
    expect(() => recommendCompressor({
      channel: 1,
      levels: { p10Dbfs: -50, p50Dbfs: -30, p90Dbfs: -20, p99Dbfs: -12 },
      stemToConsoleOffsetDb: 0,
      role: "lead-vocal",
      current: { on: true, mode: "COMP", thr: -23, ratio: 5, knee: 1, mgain: 0 },
    })).toThrow(/is a contract stub/);
  });
});
