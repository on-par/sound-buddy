import { describe, it, expect } from "vitest";
import { recommendBalance } from "./balance.js";

describe("recommendBalance (contract stub)", () => {
  it("refuses to supply a value until its rules are built", () => {
    expect(() =>
      recommendBalance({
        anchorChannel: 1,
        channels: [{ channel: 1, role: "lead-vocal", roomLoudnessDb: -20, faderDb: 0 }],
      }),
    ).toThrow(/is a contract stub/);
  });
});
