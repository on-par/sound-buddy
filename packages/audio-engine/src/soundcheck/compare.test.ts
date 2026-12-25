import { describe, it, expect } from "vitest";
import { comparePasses } from "./compare.js";
import type { ComparePassesInput } from "./compare.js";

describe("comparePasses (contract stub)", () => {
  it("refuses to supply a verdict until its rules are built", () => {
    const signal: ComparePassesInput["before"]["room"] = {
      curveDb: [],
      rmsDbfs: -20,
      peakDbfs: -6,
      loudnessDb: -21,
      features: {
        crestDb: 14,
        psrDb: null,
        plrDb: null,
        lraDb: 4,
        spectralFlatness: null,
        presenceToBodyDb: null,
        lowToBodyDb: null,
        mudToBodyDb: null,
        transientDensityPerSec: 0,
      },
      levels: { p10Dbfs: -50, p50Dbfs: -30, p90Dbfs: -20, p99Dbfs: -12 },
    };
    const pass = { channel: 1, durationSec: 10, freqs: [], room: signal, dry: null, noiseCurveDb: null };
    const target = { freqs: [], dbOffsets: [] };
    expect(() => comparePasses({ before: pass, after: pass, predictedDeltaDb: null, target })).toThrow(/is a contract stub/);
  });
});
