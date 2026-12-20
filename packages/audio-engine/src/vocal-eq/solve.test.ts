import { describe, it, expect } from "vitest";
import { GRID_FREQS, getProfile } from "../profiles/index.js";
import { bandResponseDb, eqCurveDb, type ChannelEq } from "./peq.js";
import { solveVocalEq, DEFAULT_VOCAL_LIMITS, vocalTarget, DEFAULT_VOCAL_TARGET_ID, roundSuggestion } from "./solve.js";

const target = vocalTarget();
const LEVEL = -30;

function shaped(extra: (f: number) => number = () => 0): number[] {
  return GRID_FREQS.map((f, i) => LEVEL + target.dbOffsets[i] + extra(f));
}

const bell = (hz: number, db: number, widthOct = 0.15) => (f: number) =>
  db * Math.exp(-0.5 * Math.pow(Math.log2(f / hz) / widthOct, 2));

const octavesApart = (a: number, b: number) => Math.abs(Math.log2(a / b));

describe("vocalTarget", () => {
  it("defaults to the speech profile shape on the 48-point grid", () => {
    expect(DEFAULT_VOCAL_TARGET_ID).toBe("speech-podcast");
    expect(target.freqs).toEqual(GRID_FREQS);
    expect(target.dbOffsets).toEqual(getProfile("speech-podcast")!.dbOffsets);
  });

  it("falls back to the default for an unknown id", () => {
    expect(vocalTarget("nope").dbOffsets).toEqual(target.dbOffsets);
  });
});

describe("solveVocalEq", () => {
  it("suggests no bands when the vocal already matches the target", () => {
    const s = solveVocalEq({ freqs: GRID_FREQS, ltasDb: shaped(), target });
    expect(s.bands).toEqual([]);
    expect(s.errorBeforeDb).toBeLessThan(0.01);
  });

  it("cuts an injected +6 dB resonance at 3 kHz (within 1/3 octave)", () => {
    const s = solveVocalEq({ freqs: GRID_FREQS, ltasDb: shaped(bell(3000, 6)), target });
    expect(s.bands.length).toBeGreaterThanOrEqual(1);
    const cut = s.bands.find((b) => b.gainDb < 0)!;
    expect(octavesApart(cut.freqHz, 3000)).toBeLessThan(1 / 3);
    expect(s.errorAfterDb).toBeLessThan(s.errorBeforeDb);
  });

  it("labels a cut that sits on a persistent peak as a resonance", () => {
    const s = solveVocalEq({
      freqs: GRID_FREQS,
      ltasDb: shaped(bell(3000, 6)),
      target,
      persistentPeaks: [{ freqHz: 3000, prominenceDb: 6, persistence: 0.9 }],
    });
    expect(s.bands[0].reason).toBe("resonance");
  });

  it("labels other cuts over-target and boosts under-target", () => {
    const s = solveVocalEq({ freqs: GRID_FREQS, ltasDb: shaped((f) => bell(500, 6, 0.4)(f) + bell(5000, -5, 0.4)(f)), target });
    expect(s.bands.some((b) => b.gainDb < 0 && b.reason === "over-target")).toBe(true);
    expect(s.bands.some((b) => b.gainDb > 0 && b.reason === "under-target")).toBe(true);
  });

  it("never exceeds the cut, boost, Q, or band-count limits", () => {
    const s = solveVocalEq({
      freqs: GRID_FREQS,
      ltasDb: shaped((f) => bell(300, 20)(f) + bell(1200, -18)(f) + bell(4000, 15)(f) + bell(8000, -12)(f) + bell(2000, 10)(f)),
      target,
    });
    expect(s.bands.length).toBeLessThanOrEqual(DEFAULT_VOCAL_LIMITS.maxBands);
    for (const b of s.bands) {
      expect(b.gainDb).toBeGreaterThanOrEqual(DEFAULT_VOCAL_LIMITS.maxCutDb);
      expect(b.gainDb).toBeLessThanOrEqual(DEFAULT_VOCAL_LIMITS.maxBoostDb);
      expect(b.q).toBeGreaterThanOrEqual(DEFAULT_VOCAL_LIMITS.minQ);
      expect(b.q).toBeLessThanOrEqual(DEFAULT_VOCAL_LIMITS.maxQ);
    }
    for (let i = 0; i < s.bands.length; i++)
      for (let j = i + 1; j < s.bands.length; j++)
        expect(octavesApart(s.bands[i].freqHz, s.bands[j].freqHz)).toBeGreaterThanOrEqual(DEFAULT_VOCAL_LIMITS.minBandSpacingOct);
  });

  it("is level-invariant", () => {
    const a = solveVocalEq({ freqs: GRID_FREQS, ltasDb: shaped(bell(3000, 6)), target });
    const b = solveVocalEq({ freqs: GRID_FREQS, ltasDb: shaped(bell(3000, 6)).map((v) => v + 17), target });
    expect(b.bands).toHaveLength(a.bands.length);
    b.bands.forEach((band, i) => {
      expect(band.freqHz).toBe(a.bands[i].freqHz);
      expect(band.q).toBe(a.bands[i].q);
      expect(Math.abs(band.gainDb - a.bands[i].gainDb)).toBeLessThan(1e-9);
    });
  });

  it("backs the current EQ out of a post-EQ capture and returns an absolute EQ", () => {
    const currentEq: ChannelEq = { hpf: null, bands: [{ type: "peq", freqHz: 1000, gainDb: 5, q: 2 }] };
    const eqCurve = eqCurveDb(currentEq, GRID_FREQS);
    const ltasDb = shaped().map((v, i) => v + eqCurve[i]);
    const s = solveVocalEq({ freqs: GRID_FREQS, ltasDb, target, currentEq, captureIsPostEq: true });
    expect(s.mode).toBe("absolute");
    expect(s.bands).toEqual([]);
  });

  it("without the current EQ, a post-EQ capture yields a relative correction", () => {
    const ltasDb = shaped((f) => bandResponseDb({ type: "peq", freqHz: 1000, gainDb: 5, q: 2 }, f));
    const s = solveVocalEq({ freqs: GRID_FREQS, ltasDb, target, captureIsPostEq: true });
    expect(s.mode).toBe("relative");
    expect(s.bands.length).toBeGreaterThanOrEqual(1);
    expect(octavesApart(s.bands[0].freqHz, 1000)).toBeLessThan(1 / 3);
    expect(s.bands[0].gainDb).toBeLessThan(0);
  });

  it("treats a pre-EQ capture as absolute even when the current EQ is known", () => {
    const currentEq: ChannelEq = { hpf: null, bands: [{ type: "peq", freqHz: 1000, gainDb: 5, q: 2 }] };
    const s = solveVocalEq({ freqs: GRID_FREQS, ltasDb: shaped(), target, currentEq, captureIsPostEq: false });
    expect(s.mode).toBe("absolute");
    expect(s.bands).toEqual([]);
  });

  it("places the HPF just under the singer's lowest note, clamped", () => {
    const deep = solveVocalEq({ freqs: GRID_FREQS, ltasDb: shaped(), target, lowFundamentalHz: 82 });
    expect(deep.hpf.freqHz).toBeCloseTo(82 * DEFAULT_VOCAL_LIMITS.hpfFraction, 6);
    const high = solveVocalEq({ freqs: GRID_FREQS, ltasDb: shaped(), target, lowFundamentalHz: 330 });
    expect(high.hpf.freqHz).toBe(DEFAULT_VOCAL_LIMITS.hpfMaxHz);
    const low = solveVocalEq({ freqs: GRID_FREQS, ltasDb: shaped(), target, lowFundamentalHz: 40 });
    expect(low.hpf.freqHz).toBe(DEFAULT_VOCAL_LIMITS.hpfMinHz);
    expect(low.hpf.slope).toBe(DEFAULT_VOCAL_LIMITS.hpfSlope);
  });

  it("never boosts under its own high-pass, and predicts the HPF in the residual", () => {
    // A vocal that rolls off below its ~181 Hz fundamental.
    const ltasDb = shaped((f) => (f < 181 ? -12 * Math.log2(181 / f) : 0));
    const s = solveVocalEq({ freqs: GRID_FREQS, ltasDb, target });
    for (const b of s.bands) expect(b.freqHz).toBeGreaterThanOrEqual(s.hpf.freqHz * Math.SQRT2);
    const i = GRID_FREQS.findIndex((f) => f >= s.hpf.freqHz / 2);
    expect(s.predictedDeviationDb[i]).toBeLessThan(s.deviationDb[i]);
  });

  it("an unchanged recalled sound needs no extra bands even with a high HPF", () => {
    const seed = [{ type: "peq" as const, freqHz: 3000, gainDb: -4, q: 2 }];
    const recallTarget = { freqs: GRID_FREQS, dbOffsets: shaped().map((v, i) => v + bandResponseDb(seed[0], GRID_FREQS[i])) };
    const s = solveVocalEq({ freqs: GRID_FREQS, ltasDb: shaped(), target: recallTarget, seedBands: seed, lowFundamentalHz: 181 });
    expect(s.bands).toHaveLength(1);
    expect(s.errorAfterDb).toBeLessThan(0.01);
  });

  it("estimates the lowest note from the spectrum when none is given", () => {
    const s = solveVocalEq({ freqs: GRID_FREQS, ltasDb: shaped(), target });
    expect(s.lowFundamentalHz).toBeGreaterThanOrEqual(70);
    expect(s.hpf.freqHz).toBeGreaterThanOrEqual(DEFAULT_VOCAL_LIMITS.hpfMinHz);
  });

  it("keeps seed bands and only adds what is still needed", () => {
    const seed = [{ type: "peq" as const, freqHz: 3000, gainDb: -6, q: 2 }];
    // The saved EQ already cancels the 3 kHz bump; a new 500 Hz bump is the only drift.
    const ltasDb = shaped((f) => -bandResponseDb(seed[0], f) + bell(500, 6)(f));
    const s = solveVocalEq({ freqs: GRID_FREQS, ltasDb, target, seedBands: seed });
    expect(s.bands[0]).toMatchObject({ freqHz: 3000, gainDb: -6, reason: "saved" });
    const added = s.bands.slice(1);
    expect(added.length).toBeGreaterThanOrEqual(1);
    expect(octavesApart(added[0].freqHz, 500)).toBeLessThan(1 / 3);
    expect(added.every((b) => octavesApart(b.freqHz, 3000) >= 1 / 3)).toBe(true);
  });

  it("predicts the post-EQ deviation on the same grid", () => {
    const s = solveVocalEq({ freqs: GRID_FREQS, ltasDb: shaped(bell(3000, 6)), target });
    expect(s.predictedDeviationDb).toHaveLength(GRID_FREQS.length);
    expect(s.deviationDb).toHaveLength(GRID_FREQS.length);
  });

  it("honours custom Q limits", () => {
    const s = solveVocalEq({ freqs: GRID_FREQS, ltasDb: shaped(bell(3000, 6)), target, limits: { minQ: 1, maxQ: 2 } });
    expect(s.bands.length).toBeGreaterThanOrEqual(1);
    for (const b of s.bands) {
      expect(b.q).toBeGreaterThanOrEqual(1);
      expect(b.q).toBeLessThanOrEqual(2);
    }
  });

  it("throws an actionable error when the fit range covers no points", () => {
    expect(() => solveVocalEq({ freqs: GRID_FREQS, ltasDb: shaped(), target, limits: { fitLowHz: 5000, fitHighHz: 4000 } })).toThrow(/widen the fit range/);
  });

  it("throws an actionable error when the spectrum does not match the grid", () => {
    expect(() => solveVocalEq({ freqs: GRID_FREQS, ltasDb: [1, 2], target })).toThrow(/same length/);
  });
});

describe("roundSuggestion", () => {
  it("rounds gains to 0.5 dB, Q to 0.1, and frequency to 3 significant figures", () => {
    const r = roundSuggestion({ type: "peq", freqHz: 3141.59, gainDb: -3.26, q: 1.437, reason: "over-target" });
    expect(r).toEqual({ type: "peq", freqHz: 3140, gainDb: -3.5, q: 1.4, reason: "over-target" });
  });
});
