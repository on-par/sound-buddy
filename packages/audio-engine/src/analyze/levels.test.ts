import { describe, it, expect } from "vitest";
import { amplitudeToDbfs, peakMinusRmsDb } from "./levels.js";

describe("levels: the sox peak-minus-RMS meaning", () => {
  it("peakMinusRmsDb is peak dBFS minus RMS dBFS", () => {
    expect(peakMinusRmsDb(-6, -9)).toBeCloseTo(3, 10);
    expect(Number.isNaN(peakMinusRmsDb(-Infinity, -Infinity))).toBe(true);
  });

  it("amplitudeToDbfs maps amplitude to dBFS and silence to -Infinity", () => {
    expect(amplitudeToDbfs(0.5)).toBeCloseTo(-6.0206, 3);
    expect(amplitudeToDbfs(1)).toBeCloseTo(0, 10);
    expect(amplitudeToDbfs(0)).toBe(-Infinity);
    expect(amplitudeToDbfs(-1)).toBe(-Infinity);
  });
});
