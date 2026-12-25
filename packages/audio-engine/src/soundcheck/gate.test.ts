import { describe, it, expect } from "vitest";
import { recommendGate } from "./gate.js";

describe("recommendGate (contract stub)", () => {
  it("refuses to supply a value until its rules are built", () => {
    expect(() => recommendGate({
      channel: 1,
      levels: { p10Dbfs: -70, p50Dbfs: -50, p90Dbfs: -20, p99Dbfs: -10 },
      stemToConsoleOffsetDb: 0,
      role: "kick",
      current: { on: false, mode: "GATE", thr: -80, range: 60, attack: 10, hold: 50.2, release: 258 },
    })).toThrow(/is a contract stub/);
  });
});
