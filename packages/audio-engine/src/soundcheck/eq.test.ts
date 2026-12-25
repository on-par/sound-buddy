import { describe, it, expect } from "vitest";
import { GRID_FREQS } from "../profiles/index.js";
import { recommendEq } from "./eq.js";

describe("recommendEq (contract stub)", () => {
  it("refuses to supply a value until its rules are built", () => {
    expect(() => recommendEq({
      channel: 1,
      freqs: GRID_FREQS,
      roomCurveDb: GRID_FREQS.map(() => 0),
      systemResponse: null,
      currentEq: { hpf: null, bands: [] },
      role: "lead-vocal",
      pointWeights: GRID_FREQS.map(() => 1),
    })).toThrow(/is a contract stub/);
  });
});
