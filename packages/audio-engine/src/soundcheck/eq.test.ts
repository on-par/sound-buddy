import { describe, it, expect } from "vitest";
import { GRID_FREQS } from "../profiles/index.js";
import { eqCurveDb, type ChannelEq, type EqBand } from "../vocal-eq/peq.js";
import { eqTargetForRole } from "./eq-targets.js";
import { recommendEq, type RecommendEqInput } from "./eq.js";
import type { SystemResponse } from "./system-response.js";
import { SOUNDCHECK_ROLES } from "./types.js";

// ADR-0176 §3, restated here so a change to the module's constants fails.
const GAIN_STEP = 3;
const EPS = 1e-9;

const target = eqTargetForRole("lead-vocal");
const ONES = GRID_FREQS.map(() => 1);
const peq = (freqHz: number, gainDb: number, q = 1): EqBand => ({ type: "peq", freqHz, gainDb, q });
const bell = (hz: number, db: number, widthOct = 0.3) => (f: number) =>
  db * Math.exp(-0.5 * Math.pow(Math.log2(f / hz) / widthOct, 2));
const FLAT_FOUR: ChannelEq = { hpf: { freqHz: 80, slope: 18 }, bands: [peq(125, 0), peq(500, 0), peq(2000, 0), peq(8000, 0)] };

/** A channel whose source is the target plus `extra`, heard through its current EQ. */
function input(extra: (f: number) => number, currentEq: ChannelEq = FLAT_FOUR, over: Partial<RecommendEqInput> = {}): RecommendEqInput {
  const eq = eqCurveDb(currentEq, GRID_FREQS);
  return {
    channel: 3,
    freqs: GRID_FREQS,
    roomCurveDb: GRID_FREQS.map((f, i) => -40 + target.dbOffsets[i] + extra(f) + eq[i]),
    systemResponse: null,
    currentEq,
    role: "lead-vocal",
    pointWeights: ONES,
    ...over,
  };
}

const octaves = (a: number, b: number) => Math.abs(Math.log2(a / b));

/** Deterministic pseudo-random numbers for the property tests (mulberry32). */
function seeded(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("recommendEq", () => {
  it("cuts a resonance by one step and predicts the change", () => {
    const i = input(bell(2000, 8));
    const r = recommendEq(i)!;
    expect(r).toMatchObject({ kind: "eq", basis: "measured", channel: 3 });
    expect(r.bands).toHaveLength(4);
    const band = r.bands[2];
    expect(band.type).toBe("peq");
    expect(octaves(band.freqHz, 2000)).toBeLessThan(1 / 3);
    expect(band.gainDb).toBe(-GAIN_STEP);
    expect(r.errorAfterDb).toBeLessThan(r.errorBeforeDb);
    const before = eqCurveDb(i.currentEq, GRID_FREQS);
    const after = eqCurveDb({ hpf: r.hpf ?? i.currentEq.hpf, bands: r.bands }, GRID_FREQS);
    r.predictedDeltaDb.forEach((d, k) => expect(d).toBeCloseTo(after[k] - before[k], 9));
  });

  it("reaches a full cut over repeated steps and then stops", () => {
    let eq = FLAT_FOUR;
    let steps = 0;
    for (let r = recommendEq(input(bell(2000, 8), eq)); r; r = recommendEq(input(bell(2000, 8), eq))) {
      eq = { hpf: r.hpf ?? eq.hpf, bands: r.bands };
      steps++;
      expect(steps).toBeLessThan(10);
    }
    expect(steps).toBeGreaterThan(1);
    expect(Math.min(...eq.bands.map((b) => b.gainDb))).toBeLessThanOrEqual(-5);
  });

  it("returns null when the channel already matches its target", () => {
    const settled: ChannelEq = { ...FLAT_FOUR, hpf: { freqHz: 80.6, slope: 18 } };
    expect(recommendEq(input(() => 0, settled))).toBeNull();
  });

  it("returns null for every role that has no target", () => {
    for (const role of SOUNDCHECK_ROLES.filter((r) => eqTargetForRole(r).freqs.length === 0)) {
      expect(recommendEq(input(bell(2000, 8), FLAT_FOUR, { role })), role).toBeNull();
    }
  });

  it("returns null when too little of the spectrum is above the noise", () => {
    expect(recommendEq(input(bell(2000, 8), FLAT_FOUR, { pointWeights: GRID_FREQS.map(() => 0) }))).toBeNull();
    expect(recommendEq(input(bell(2000, 8), FLAT_FOUR, { pointWeights: GRID_FREQS.map((f) => (f > 4000 ? 1 : 0)) }))).toBeNull();
    expect(recommendEq(input(bell(2000, 8), FLAT_FOUR, { roomCurveDb: GRID_FREQS.map(() => -Infinity) }))).toBeNull();
  });

  it("ignores silent points in an otherwise usable curve", () => {
    const i = input(bell(2000, 8));
    const silentTop = (f: number) => f > 9000;
    const roomCurveDb = i.roomCurveDb.map((v, k) => (silentTop(GRID_FREQS[k]) ? -Infinity : v));
    const pointWeights = GRID_FREQS.map((f) => (silentTop(f) ? 0 : 1));
    expect(recommendEq({ ...i, roomCurveDb })).toEqual(recommendEq({ ...i, pointWeights }));
  });

  it("rejects a room value that is not a number", () => {
    const roomCurveDb = input(() => 0).roomCurveDb.map((v, k) => (k === 20 ? NaN : v));
    expect(() => recommendEq(input(() => 0, FLAT_FOUR, { roomCurveDb }))).toThrow(/not a number.*measure the channel again/);
  });

  it("leaves the bands alone when the improvement is too small to hear", () => {
    // Taking back 0.4 dB lowers the error, but by less than the 0.15 dB minimum.
    const eq: ChannelEq = { hpf: { freqHz: 80.6, slope: 18 }, bands: [peq(125, 0), peq(500, 0), peq(2000, 0.4), peq(8000, 0)] };
    expect(recommendEq(input(() => 0, eq))).toBeNull();
  });

  it("takes back an engineer's band the target does not ask for, one step at a time", () => {
    const eq: ChannelEq = { ...FLAT_FOUR, bands: [peq(125, 0), peq(500, 0), peq(2000, 5), peq(8000, 0)] };
    const r = recommendEq(input(() => 0, eq))!;
    expect(r.bands[2].gainDb).toBe(2);
    expect([r.bands[0], r.bands[1], r.bands[3]]).toEqual([eq.bands[0], eq.bands[1], eq.bands[3]]);
  });

  it("fits around a cut or shelf band that is in use and never changes it", () => {
    const cut: EqBand = { type: "highCut", freqHz: 9000, gainDb: 0, q: 0.7 };
    const shelf: EqBand = { type: "lowShelf", freqHz: 150, gainDb: 4, q: 1 };
    const r = recommendEq(input(bell(2000, 8), { hpf: null, bands: [shelf, peq(500, 0), peq(2000, 0), cut] }))!;
    expect(r.bands[0]).toEqual(shelf);
    expect(r.bands[3]).toEqual(cut);
    expect(r.bands[2].gainDb).toBeLessThan(0);
  });

  it("reuses a flat shelf as a bell", () => {
    const shelf: EqBand = { type: "highShelf", freqHz: 2000, gainDb: 0, q: 1 };
    const r = recommendEq(input(bell(2000, 8), { hpf: null, bands: [peq(125, 0), peq(500, 0), shelf] }))!;
    expect(r.bands[2]).toMatchObject({ type: "peq", gainDb: -GAIN_STEP });
  });

  it("leaves a band alone when one step cannot bring it inside the gain limits", () => {
    const deep = peq(2000, -12, 2);
    const r = recommendEq(input((f) => bell(2000, 4)(f) + bell(400, 8)(f), { hpf: null, bands: [peq(125, 0), peq(500, 0), deep, peq(8000, 0)] }))!;
    expect(r.bands[2]).toEqual(deep);
  });

  it("keeps a Q that one step cannot bring inside the Q limits", () => {
    const r = recommendEq(input(bell(2000, 8), { hpf: null, bands: [peq(125, 0), peq(500, 0), peq(2000, 0, 10), peq(8000, 0)] }))!;
    expect(r.bands[2]).toMatchObject({ gainDb: -GAIN_STEP, q: 10 });
  });

  it("fills unused band slots in order when the console reports no bands", () => {
    const r = recommendEq(input(bell(2000, 8), { hpf: null, bands: [] }))!;
    expect(r.bands.length).toBeGreaterThan(0);
    for (const b of r.bands) {
      expect(b.type).toBe("peq");
      expect(Math.abs(b.gainDb)).toBeLessThanOrEqual(GAIN_STEP);
    }
  });

  it("measures the step from the console's own value even when a band is almost flat", () => {
    const eq: ChannelEq = { hpf: null, bands: [peq(125, 0), peq(500, 0), peq(2000, 0.04), peq(8000, 0)] };
    expect(recommendEq(input(bell(2000, 8), eq))!.bands[2].gainDb).toBe(-2.5);
  });

  it("keeps a high-pass corner that half an octave cannot bring inside its limits", () => {
    const r = recommendEq(input(bell(2000, 8), { ...FLAT_FOUR, hpf: { freqHz: 600, slope: 18 } }))!;
    expect(r.hpf).toBeNull();
  });

  it("rejects more bands than the console has", () => {
    const bands = [1, 2, 3, 4, 5].map((n) => peq(n * 200, 0));
    expect(() => recommendEq(input(() => 0, { hpf: null, bands }))).toThrow(/at most 4 EQ bands/);
  });

  it("rejects a curve or weights that do not fit the grid", () => {
    expect(() => recommendEq(input(() => 0, FLAT_FOUR, { roomCurveDb: [1] }))).toThrow(/one value per grid point/);
    expect(() => recommendEq(input(() => 0, FLAT_FOUR, { pointWeights: [1] }))).toThrow(/one value per grid point/);
  });

  describe("high-pass", () => {
    it("moves at most half an octave from the current corner and keeps the slope", () => {
      const r = recommendEq(input(() => 0, { ...FLAT_FOUR, hpf: { freqHz: 300, slope: 12 } }))!;
      expect(r.hpf!.slope).toBe(12);
      expect(r.hpf!.freqHz).toBeGreaterThanOrEqual(300 / Math.SQRT2);
      expect(r.hpf!.freqHz).toBeLessThan(214);
      expect(r.bands).toEqual(FLAT_FOUR.bands);
    });

    it("can be switched on at the wanted corner", () => {
      const r = recommendEq(input(() => 0, { ...FLAT_FOUR, hpf: null }))!;
      expect(r.hpf!.freqHz).toBeGreaterThanOrEqual(60);
      expect(r.hpf!.freqHz).toBeLessThanOrEqual(150);
    });

    it("is left alone when the change is too small to matter", () => {
      expect(recommendEq(input(bell(2000, 8), { ...FLAT_FOUR, hpf: { freqHz: 82, slope: 18 } }))!.hpf).toBeNull();
    });

    it("is not pulled down by room rumble at points below the noise", () => {
      const rumble = (f: number) => (f < 90 ? 40 : f < 180 ? -30 : 0);
      const pointWeights = GRID_FREQS.map((f) => (f < 90 ? 0 : 1));
      const r = recommendEq(input(rumble, { ...FLAT_FOUR, hpf: null }, { pointWeights }))!;
      expect(r.hpf!.freqHz).toBeGreaterThan(130);
    });
  });

  describe("system response", () => {
    const hump = bell(2000, 8);
    const system = (from: number, level = 0): SystemResponse => {
      const freqs = GRID_FREQS.filter((f) => f >= from);
      return { freqs, magnitudeDb: freqs.map((f) => hump(f) + level), channelCount: 3 };
    };

    it("leaves a PA and room hump to the engineer", () => {
      const settled: ChannelEq = { ...FLAT_FOUR, hpf: { freqHz: 80.6, slope: 18 } };
      expect(recommendEq(input(hump, settled))).not.toBeNull();
      expect(recommendEq(input(hump, settled, { systemResponse: system(0) }))).toBeNull();
    });

    it("does not turn the system's level into a step where its coverage ends", () => {
      const settled: ChannelEq = { ...FLAT_FOUR, hpf: { freqHz: 80.6, slope: 18 } };
      const freqs = GRID_FREQS.filter((f) => f >= 400);
      const systemResponse = { freqs, magnitudeDb: freqs.map(() => -25), channelCount: 3 };
      expect(recommendEq(input(() => 0, settled, { systemResponse }))).toBeNull();
    });

    it("does not turn a tilted system into a boost where its coverage ends", () => {
      const settled: ChannelEq = { ...FLAT_FOUR, hpf: { freqHz: 80.6, slope: 18 } };
      const tilt = (f: number) => -4 * Math.log2(f / 1000);
      const freqs = GRID_FREQS.filter((f) => f >= 300);
      const systemResponse = { freqs, magnitudeDb: freqs.map(tilt), channelCount: 3 };
      const bands = recommendEq(input(tilt, settled, { systemResponse }))?.bands ?? [];
      expect(bands.filter((b) => b.gainDb > 0)).toEqual([]);
    });

    it("treats an estimate with no points as no estimate", () => {
      const empty: SystemResponse = { freqs: [], magnitudeDb: [], channelCount: 0 };
      expect(recommendEq(input(hump, FLAT_FOUR, { systemResponse: empty }))).toEqual(recommendEq(input(hump)));
    });

    it("rejects an estimate whose values do not match its frequencies", () => {
      const systemResponse: SystemResponse = { freqs: GRID_FREQS, magnitudeDb: [0], channelCount: 3 };
      expect(() => recommendEq(input(hump, FLAT_FOUR, { systemResponse }))).toThrow(/system response has 1 values/);
    });

    it("gives points without an estimate half the weight", () => {
      const i = input(bell(400, 6), FLAT_FOUR);
      const freqs = GRID_FREQS.filter((f) => f >= 1000);
      const partial: SystemResponse = { freqs, magnitudeDb: freqs.map(() => 0), channelCount: 3 };
      const halved = GRID_FREQS.map((f) => (f >= 1000 ? 1 : 0.5));
      expect(recommendEq({ ...i, systemResponse: partial })).toEqual(recommendEq({ ...i, pointWeights: halved }));
    });
  });

  it("gives the same output for the same input and changes none of it", () => {
    const i = input((f) => bell(300, 6)(f) + bell(3000, -5)(f));
    const copy = structuredClone(i);
    expect(recommendEq(i)).toEqual(recommendEq(copy));
    expect(i).toEqual(copy);
  });

  it("property: every changed value stays inside its step clamp and fixed limit", () => {
    const rnd = seeded(176);
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)];
    const between = (lo: number, hi: number) => lo + rnd() * (hi - lo);
    let recommended = 0;
    for (let n = 0; n < 60; n++) {
      const bands = Array.from({ length: Math.floor(rnd() * 5) }, (): EqBand => ({
        type: pick(["peq", "peq", "veq", "lowShelf", "highShelf", "lowCut", "highCut"] as const),
        freqHz: 20 * Math.pow(1000, rnd()),
        gainDb: rnd() < 0.3 ? 0 : between(-15, 15),
        q: 0.3 * Math.pow(33, rnd()),
      }));
      const hpf = rnd() < 0.3 ? null : { freqHz: between(20, 400), slope: pick([12, 18, 24] as const) };
      const [a, b, c] = [between(120, 600), between(600, 3000), between(3000, 12000)];
      const [ga, gb, gc] = [between(-12, 12), between(-12, 12), between(-12, 12)];
      const i = input((f) => bell(a, ga)(f) + bell(b, gb)(f) + bell(c, gc)(f), { hpf, bands }, {
        role: pick(["lead-vocal", "backing-vocal", "speech"] as const),
        pointWeights: GRID_FREQS.map(() => between(0.3, 1)),
      });
      const r = recommendEq(i);
      if (!r) continue;
      recommended++;
      expect(r.bands.length).toBeGreaterThanOrEqual(bands.length);
      expect(r.bands.length).toBeLessThanOrEqual(4);
      r.bands.forEach((next, k) => {
        const now = bands[k];
        if (now && ["lowCut", "highCut"].includes(now.type)) return expect(next).toEqual(now);
        if (!now || next.gainDb !== now.gainDb) {
          expect(next.gainDb).toBeGreaterThanOrEqual(-6);
          expect(next.gainDb).toBeLessThanOrEqual(3);
          expect(Math.abs(next.gainDb - (now?.gainDb ?? 0))).toBeLessThanOrEqual(GAIN_STEP + EPS);
        }
        if (!now || next.q !== now.q) {
          expect(next.q).toBeGreaterThanOrEqual(0.7);
          expect(next.q).toBeLessThanOrEqual(4);
          if (now) expect(octaves(next.q, now.q)).toBeLessThanOrEqual(1 + EPS);
        }
        if (now) expect(octaves(next.freqHz, now.freqHz)).toBeLessThanOrEqual(1 + EPS);
        expect(next.freqHz).toBeGreaterThanOrEqual(20);
        expect(next.freqHz).toBeLessThanOrEqual(20000);
      });
      if (r.hpf) {
        expect(r.hpf.freqHz).toBeGreaterThanOrEqual(20);
        expect(r.hpf.freqHz).toBeLessThanOrEqual(400);
        if (hpf) expect(octaves(r.hpf.freqHz, hpf.freqHz)).toBeLessThanOrEqual(0.5 + EPS);
      }
      expect(r.errorAfterDb).toBeLessThanOrEqual(r.errorBeforeDb + EPS);
      expect(r.predictedDeltaDb.every(Number.isFinite)).toBe(true);
    }
    expect(recommended).toBeGreaterThan(30);
  });
});
