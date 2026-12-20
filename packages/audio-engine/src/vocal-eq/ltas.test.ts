import { describe, it, expect } from "vitest";
import { GRID_FREQS, LTASS_DENSITY_OFFSETS } from "../profiles/index.js";
import {
  accumulateLtas,
  isVoicedFrame,
  persistentPeaks,
  estimateLowFundamentalHz,
  logInterp,
  LTAS_FLOOR_DB,
} from "./ltas.js";

const VOICE_LEVEL_DB = -30;

/** A speech-shaped frame at `level`, with an optional bump (dB) at `bumpHz`. */
function voiceFrame(level = VOICE_LEVEL_DB, bumpHz?: number, bumpDb = 0): number[] {
  return GRID_FREQS.map((f, i) => {
    const bump = bumpHz ? bumpDb * Math.exp(-0.5 * Math.pow(Math.log2(f / bumpHz) / 0.12, 2)) : 0;
    return level + LTASS_DENSITY_OFFSETS[i] + bump;
  });
}

function rumbleFrame(level: number): number[] {
  // Energy only below 80 Hz — handling noise / stage rumble.
  return GRID_FREQS.map((f) => (f < 80 ? level : level - 60));
}

describe("isVoicedFrame", () => {
  it("accepts a speech-shaped frame above the floor", () => {
    expect(isVoicedFrame(GRID_FREQS, voiceFrame())).toBe(true);
  });

  it("rejects silence below the absolute floor", () => {
    expect(isVoicedFrame(GRID_FREQS, voiceFrame(-110))).toBe(false);
  });

  it("rejects low-frequency rumble with no voice-band energy", () => {
    expect(isVoicedFrame(GRID_FREQS, rumbleFrame(-20))).toBe(false);
  });

  it("rejects a frame with non-finite values", () => {
    const f = voiceFrame();
    f[3] = Number.NEGATIVE_INFINITY;
    expect(isVoicedFrame(GRID_FREQS, f)).toBe(true);
    expect(isVoicedFrame(GRID_FREQS, f.map(() => Number.NaN))).toBe(false);
  });

  it("rejects a frame whose length does not match the grid", () => {
    expect(isVoicedFrame(GRID_FREQS, [1, 2, 3])).toBe(false);
  });
});

describe("accumulateLtas", () => {
  it("averages only voiced frames, ignoring silence and bleed", () => {
    const frames = [voiceFrame(), voiceFrame(-110), rumbleFrame(-20), voiceFrame()];
    const ltas = accumulateLtas(GRID_FREQS, frames);
    expect(ltas.voicedFrames).toBe(2);
    expect(ltas.totalFrames).toBe(4);
    const expected = voiceFrame();
    ltas.db!.forEach((v, i) => expect(Math.abs(v - expected[i])).toBeLessThan(1e-6));
  });

  it("averages in the power domain, not in dB", () => {
    const ltas = accumulateLtas(GRID_FREQS, [voiceFrame(-30), voiceFrame(-40)]);
    // mean power of -30 and -40 dB = -32.6 dB above the shape
    const expected = 10 * Math.log10((1e-3 + 1e-4) / 2);
    expect(Math.abs(ltas.db![20] - LTASS_DENSITY_OFFSETS[20] - expected)).toBeLessThan(0.01);
  });

  it("skips non-finite bins and keeps them at a very low floor", () => {
    const f = voiceFrame();
    f[5] = Number.NEGATIVE_INFINITY;
    const ltas = accumulateLtas(GRID_FREQS, [f]);
    expect(ltas.db![5]).toBe(LTAS_FLOOR_DB);
    expect(Math.abs(ltas.db![20] - f[20])).toBeLessThan(1e-9);
  });

  it("returns null db when nothing was voiced", () => {
    const ltas = accumulateLtas(GRID_FREQS, [voiceFrame(-110)]);
    expect(ltas.db).toBeNull();
    expect(ltas.voicedFrames).toBe(0);
  });
});

describe("persistentPeaks", () => {
  it("finds a resonance present in every phrase", () => {
    const frames = Array.from({ length: 10 }, () => voiceFrame(VOICE_LEVEL_DB, 3000, 8));
    const peaks = persistentPeaks(GRID_FREQS, frames);
    expect(peaks.length).toBeGreaterThanOrEqual(1);
    const top = peaks[0];
    expect(Math.abs(Math.log2(top.freqHz / 3000))).toBeLessThan(1 / 3);
    expect(top.persistence).toBeGreaterThanOrEqual(0.9);
    expect(top.prominenceDb).toBeGreaterThan(3);
  });

  it("orders several resonances by prominence, highest first", () => {
    const frames = Array.from({ length: 6 }, () => {
      const base = voiceFrame(VOICE_LEVEL_DB, 800, 8);
      const hi = voiceFrame(VOICE_LEVEL_DB, 4000, 14);
      return base.map((v, i) => v + hi[i] - voiceFrame()[i]);
    });
    const peaks = persistentPeaks(GRID_FREQS, frames);
    expect(peaks.length).toBeGreaterThanOrEqual(2);
    expect(Math.abs(Math.log2(peaks[0].freqHz / 4000))).toBeLessThan(1 / 3);
    for (let i = 1; i < peaks.length; i++) expect(peaks[i - 1].prominenceDb).toBeGreaterThanOrEqual(peaks[i].prominenceDb);
  });

  it("ignores a peak that moves with the sung note", () => {
    const notes = [400, 600, 900, 1300, 2000, 3000, 4500, 7000];
    const frames = notes.map((hz) => voiceFrame(VOICE_LEVEL_DB, hz, 8));
    expect(persistentPeaks(GRID_FREQS, frames)).toEqual([]);
  });

  it("tolerates a run of silent bins inside the search range", () => {
    const frames = Array.from({ length: 4 }, () => {
      const f = voiceFrame(VOICE_LEVEL_DB, 3000, 8);
      return f.map((v, i) => (GRID_FREQS[i] > 6000 && GRID_FREQS[i] < 14000 ? Number.NEGATIVE_INFINITY : v));
    });
    const peaks = persistentPeaks(GRID_FREQS, frames);
    expect(peaks.every((p) => Number.isFinite(p.prominenceDb))).toBe(true);
    expect(peaks.some((p) => Math.abs(Math.log2(p.freqHz / 3000)) < 1 / 3)).toBe(true);
  });

  it("returns nothing for no voiced frames", () => {
    expect(persistentPeaks(GRID_FREQS, [voiceFrame(-110)])).toEqual([]);
  });
});

describe("estimateLowFundamentalHz", () => {
  it("finds where voice energy begins above the rumble floor", () => {
    const freqs = GRID_FREQS;
    const db = freqs.map((f) => (f < 110 ? -60 : -20));
    const est = estimateLowFundamentalHz(freqs, db);
    expect(est).toBeGreaterThanOrEqual(100);
    expect(est).toBeLessThan(140);
  });

  it("clamps to the lowest plausible singing pitch", () => {
    const db = GRID_FREQS.map(() => -20);
    expect(estimateLowFundamentalHz(GRID_FREQS, db)).toBe(70);
  });

  it("clamps to the highest plausible lowest-note", () => {
    const db = GRID_FREQS.map((f) => (f < 1000 ? -80 : -20));
    expect(estimateLowFundamentalHz(GRID_FREQS, db)).toBe(330);
  });
});

describe("logInterp", () => {
  it("interpolates linearly in log-frequency and clamps at the ends", () => {
    const xs = [100, 1000];
    const ys = [0, 10];
    expect(logInterp(xs, ys, Math.sqrt(100 * 1000))).toBeCloseTo(5, 9);
    expect(logInterp(xs, ys, 10)).toBe(0);
    expect(logInterp(xs, ys, 20000)).toBe(10);
  });
});
