import { describe, it, expect } from "vitest";
import { GRID_FREQS } from "../profiles/index.js";
import { eqCurveDb, type ChannelEq } from "../vocal-eq/peq.js";
import { comparePasses, type ComparePassesInput } from "./compare.js";
import { recommendEq } from "./eq.js";
import { eqTargetForRole } from "./eq-targets.js";
import type { SoundcheckPassMeasurement, SoundcheckSignalMeasurement } from "./types.js";

const target = eqTargetForRole("lead-vocal");
const bell = (hz: number, db: number) => GRID_FREQS.map((f) => db * Math.exp(-0.5 * Math.pow(Math.log2(f / hz) / 0.5, 2)));
const plus = (...curves: number[][]) => curves.reduce((a, b) => a.map((v, i) => v + b[i]));
const ON_TARGET = target.dbOffsets.map((v) => v - 40);
const NO_CHANGE = GRID_FREQS.map(() => 0);

function signal(curveDb: readonly number[], over: Partial<SoundcheckSignalMeasurement> = {}): SoundcheckSignalMeasurement {
  return {
    curveDb,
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
    ...over,
  };
}

function pass(curveDb: readonly number[], over: Partial<SoundcheckPassMeasurement> = {}): SoundcheckPassMeasurement {
  return { channel: 1, durationSec: 20, freqs: GRID_FREQS, room: signal(curveDb), dry: null, noiseCurveDb: null, ...over };
}

const compare = (before: SoundcheckPassMeasurement, after: SoundcheckPassMeasurement, over: Partial<ComparePassesInput> = {}) =>
  comparePasses({ before, after, predictedDeltaDb: null, target, ...over });

const HUMP = plus(ON_TARGET, bell(2000, 6));
const HALF = plus(ON_TARGET, bell(2000, 3));

describe("comparePasses", () => {
  it.each([
    { name: "closer to the target", before: HUMP, after: HALF, predicted: bell(2000, -3), verdict: "improved" },
    { name: "further from the target", before: HALF, after: HUMP, predicted: bell(2000, 3), verdict: "worse" },
    { name: "no audible change", before: HUMP, after: HUMP, predicted: null, verdict: "unchanged" },
    { name: "a level change only", before: HUMP, after: HUMP.map((v) => v - 4), predicted: null, verdict: "unchanged" },
    { name: "a change the EQ does not explain", before: HUMP, after: plus(HALF, bell(500, 14)), predicted: bell(2000, -3), verdict: "inconclusive" },
  ])("verdict fixture: $name is $verdict", ({ before, after, predicted, verdict }) => {
    expect(compare(pass(before), pass(after), { predictedDeltaDb: predicted }).verdict).toBe(verdict);
  });

  it("reports every delta as after minus before", () => {
    const quieter = signal(HALF, { rmsDbfs: -23, peakDbfs: -8 });
    const after = pass(HALF, { room: { ...quieter, features: { ...quieter.features, crestDb: 15, lraDb: 3.5 } } });
    const r = compare(pass(HUMP), after);
    r.curveDeltaDb.forEach((d, i) => expect(d).toBeCloseTo(HALF[i] - HUMP[i], 9));
    expect(r).toMatchObject({ rmsDeltaDb: -3, peakDeltaDb: -2, crestDeltaDb: 1, loudnessRangeDeltaDb: -0.5 });
    expect(r.targetErrorAfterDb).toBeLessThan(r.targetErrorBeforeDb);
    expect(compare(pass(ON_TARGET), pass(ON_TARGET)).targetErrorBeforeDb).toBeCloseTo(0, 9);
  });

  it("has no crest delta when either pass has no crest", () => {
    const room = signal(HUMP);
    const noCrest = pass(HUMP, { room: { ...room, features: { ...room.features, crestDb: null } } });
    expect(compare(pass(HUMP), noCrest).crestDeltaDb).toBeNull();
    expect(compare(noCrest, pass(HUMP)).crestDeltaDb).toBeNull();
  });

  it("stays finite and inconclusive when a pass is silent", () => {
    const silent = pass(GRID_FREQS.map(() => -Infinity), { room: signal(GRID_FREQS.map(() => -Infinity), { rmsDbfs: -Infinity, peakDbfs: -Infinity }) });
    const r = compare(silent, pass(HUMP));
    expect(r.verdict).toBe("inconclusive");
    expect([...r.curveDeltaDb, r.rmsDeltaDb, r.peakDeltaDb, r.targetErrorBeforeDb, r.targetErrorAfterDb].every(Number.isFinite)).toBe(true);
    expect(compare(silent, silent).curveDeltaDb).toEqual(NO_CHANGE);
  });

  it("is inconclusive when either pass is short", () => {
    expect(compare(pass(HUMP, { durationSec: 4.9 }), pass(HALF)).verdict).toBe("inconclusive");
    expect(compare(pass(HUMP), pass(HALF, { durationSec: 4.9 })).verdict).toBe("inconclusive");
    expect(compare(pass(HUMP, { durationSec: 5 }), pass(HALF)).verdict).toBe("improved");
  });

  it("judges only the points above the room noise", () => {
    const noisy = HUMP.map((v) => v - 3);
    expect(compare(pass(HUMP, { noiseCurveDb: noisy }), pass(HALF)).verdict).toBe("inconclusive");
    const quiet = HUMP.map((v) => v - 30);
    expect(compare(pass(HUMP, { noiseCurveDb: quiet }), pass(HALF, { noiseCurveDb: quiet })).verdict).toBe("improved");
    // The hump sits in the noise, so what is left has not changed.
    const maskHump = GRID_FREQS.map((f, i) => (f > 500 && f < 8000 ? HUMP[i] : HUMP[i] - 30));
    expect(compare(pass(HUMP, { noiseCurveDb: maskHump }), pass(HUMP)).verdict).toBe("unchanged");
  });

  it.each([120, 150, 200])("does not call a recommended high-pass worse when the voice starts at %i Hz", (lowHz) => {
    const bands = [125, 500, 2000, 8000].map((freqHz) => ({ type: "peq" as const, freqHz, gainDb: 0, q: 1 }));
    const rollOff = GRID_FREQS.map((f) => (f < lowHz ? -24 * Math.log2(lowHz / f) : 0));
    for (const hpf of [null, { freqHz: 80, slope: 18 as const }]) {
      const currentEq: ChannelEq = { hpf, bands };
      const before = plus(ON_TARGET, rollOff, eqCurveDb(currentEq, GRID_FREQS));
      const r = recommendEq({
        channel: 1,
        freqs: GRID_FREQS,
        roomCurveDb: before,
        systemResponse: null,
        currentEq,
        role: "lead-vocal",
        pointWeights: GRID_FREQS.map(() => 1),
      })!;
      expect(r.hpf).not.toBeNull();
      const c = compare(pass(before), pass(plus(before, r.predictedDeltaDb)), { predictedDeltaDb: r.predictedDeltaDb });
      expect(c.verdict).toBe("unchanged");
    }
  });

  it("still sees a low band move that is inside the voice", () => {
    const boomy = plus(ON_TARGET, bell(160, 6));
    expect(compare(pass(boomy), pass(ON_TARGET), { predictedDeltaDb: bell(160, -6) }).verdict).toBe("improved");
  });

  it("ignores changes outside the range the bands are fitted in", () => {
    const outside = GRID_FREQS.map((f) => (f < 100 || f > 12000 ? 9 : 0));
    const r = compare(pass(ON_TARGET), pass(plus(ON_TARGET, outside)));
    expect(r.verdict).toBe("unchanged");
    expect(r.targetErrorAfterDb).toBeCloseTo(r.targetErrorBeforeDb, 9);
  });

  it("rejects a reading that is not a number instead of treating it as silence", () => {
    const broken = HUMP.map((v, i) => (i === 20 ? NaN : v));
    expect(() => compare(pass(broken), pass(HALF))).toThrow(/room curve of the first pass.*measure the pass again/);
    expect(() => compare(pass(HUMP), pass(HALF, { noiseCurveDb: broken }))).toThrow(/noise curve of the second pass/);
    expect(() => compare(pass(HUMP), pass(HALF), { predictedDeltaDb: broken })).toThrow(/predicted EQ change/);
    expect(() => compare(pass(HUMP, { room: signal(HUMP, { rmsDbfs: NaN }) }), pass(HALF))).toThrow(/RMS level of the first pass/);
  });

  it("is inconclusive when the two passes played different material", () => {
    const dry = (curve: number[]) => ({ dry: signal(curve) });
    expect(compare(pass(HUMP, dry(ON_TARGET)), pass(HALF, dry(HUMP))).verdict).toBe("inconclusive");
    expect(compare(pass(HUMP, dry(ON_TARGET)), pass(HALF, dry(ON_TARGET))).verdict).toBe("improved");
    expect(compare(pass(HUMP, dry(ON_TARGET)), pass(HALF)).verdict).toBe("improved");
  });

  it("is inconclusive for a role without a target", () => {
    const r = compare(pass(HUMP), pass(HALF), { target: eqTargetForRole("kick") });
    expect(r).toMatchObject({ verdict: "inconclusive", targetErrorBeforeDb: 0, targetErrorAfterDb: 0 });
  });

  it("throws an actionable error for passes that cannot be compared", () => {
    expect(() => compare(pass(HUMP), pass(HALF, { channel: 2 }))).toThrow(/same channel/);
    expect(() => compare(pass(HUMP), pass(HALF, { freqs: GRID_FREQS.map((f) => f * 2) }))).toThrow(/same frequency grid/);
    expect(() => compare(pass(HUMP), pass(HALF, { freqs: [20] }))).toThrow(/same frequency grid/);
    expect(() => compare(pass(HUMP), pass([1]))).toThrow(/one value per grid point/);
    expect(() => compare(pass(HUMP, { noiseCurveDb: [1] }), pass(HALF))).toThrow(/one value per grid point/);
    expect(() => compare(pass(HUMP), pass(HALF, { dry: signal([1]) }))).toThrow(/one value per grid point/);
    expect(() => compare(pass(HUMP), pass(HALF), { predictedDeltaDb: [1] })).toThrow(/one value per grid point/);
  });

  it("property: swapping the passes mirrors the verdict and negates every delta", () => {
    const MIRROR = { improved: "worse", worse: "improved", unchanged: "unchanged", inconclusive: "inconclusive" } as const;
    let s = 42;
    const rnd = () => (s = (s * 48271) % 2147483647) / 2147483647;
    const seen = new Set<string>();
    for (let n = 0; n < 300; n++) {
      const curve = () => plus(ON_TARGET, bell(200 * Math.pow(40, rnd()), (rnd() - 0.5) * 10));
      const b = curve();
      const a = n % 5 === 0 ? b.map((v) => v + 0.1) : curve();
      const predicted = n % 2 ? null : a.map((v, i) => v - b[i] + (rnd() - 0.5) * 12);
      const before = pass(b, { durationSec: 4 + rnd() * 20 });
      const after = pass(a, { durationSec: 4 + rnd() * 20 });
      const forward = compare(before, after, { predictedDeltaDb: predicted });
      const back = compare(after, before, { predictedDeltaDb: predicted && predicted.map((v) => -v) });
      seen.add(forward.verdict);
      expect(back.verdict).toBe(MIRROR[forward.verdict]);
      expect(back.targetErrorBeforeDb).toBe(forward.targetErrorAfterDb);
      back.curveDeltaDb.forEach((d, i) => expect(d).toBeCloseTo(-forward.curveDeltaDb[i], 9));
    }
    expect(seen.size).toBe(4);
  });
});
