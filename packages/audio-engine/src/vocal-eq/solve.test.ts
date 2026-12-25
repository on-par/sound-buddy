import { describe, it, expect } from "vitest";
import { GRID_FREQS, getProfile } from "../profiles/index.js";
import { bandResponseDb, eqCurveDb, type ChannelEq } from "./peq.js";
import { solveVocalEq, vocalLowEnd, DEFAULT_VOCAL_LIMITS, vocalTarget, DEFAULT_VOCAL_TARGET_ID, roundSuggestion } from "./solve.js";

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

describe("pointWeights", () => {
  const colored = shaped((f) => bell(300, 8, 0.3)(f) + bell(3000, 6)(f) + bell(6000, -5, 0.4)(f));
  const base = { freqs: GRID_FREQS, ltasDb: colored, target };
  const currentEq: ChannelEq = {
    hpf: { freqHz: 100, slope: 12 },
    bands: [
      { type: "peq", freqHz: 1000, gainDb: 5, q: 2 },
      { type: "highShelf", freqHz: 8000, gainDb: -3, q: 1 },
    ],
  };
  const absolute = { ...base, currentEq, captureIsPostEq: true };
  const relative = {
    ...base,
    captureIsPostEq: true,
    lowFundamentalHz: 181,
    limits: { maxBands: 2 },
    seedBands: [{ type: "peq" as const, freqHz: 500, gainDb: -2, q: 1 }],
  };
  const every8th = (values: number[]) => values.filter((_, i) => i % 8 === 0);

  // Outputs recorded from the solver as it was before pointWeights existed.
  // 9 decimals, because libm differs in the last bits between platforms.
  it.each([
    {
      name: "pre-EQ",
      input: base,
      hpfHz: 80.58378128842037,
      bands: [
        [281.81633710234627, -6, 1.4],
        [2959.6663964750596, -6, 4],
        [6171.513705432104, 3, 1],
      ],
      errors: [2.755989705154062, 0.9150791000973824],
      deviation: [-0.48465976979118963, -0.48465976977822933, 1.355897280869339, -0.48125517063360235, -0.41640266923572966, -4.580140556543679],
      predicted: [-35.84943338070844, -6.421714812815758, -1.2055955121503144, -0.21832351609609602, -0.02173344747080199, -1.0107773446819635],
    },
    {
      name: "current EQ backed out",
      input: absolute,
      hpfHz: 60,
      bands: [
        [281.81633710234627, -6, 1.4],
        [2959.6663964750596, -6, 4],
        [100.72972661052545, -2.8384694335900584, 0.7],
        [11109.91782636767, -4.527665674579307, 2.8],
      ],
      errors: [3.035423666384995, 1.5062205779808004],
      deviation: [27.75858564950415, 8.026690521903586, 1.7877152285452276, -1.6637759110612294, -0.6139174212079439, -3.564756214337681],
      predicted: [1.1972996077765927, 6.023935383703359, -0.6677708453172866, -0.21113311967924653, 0.7134012102158334, -1.7192515874387424],
    },
    {
      name: "relative with a seed band",
      input: relative,
      hpfHz: 144.8,
      bands: [
        [500, -2, 1],
        [281.81633710234627, -6, 2],
      ],
      errors: [2.9371046171009683, 1.993084419916361],
      deviation: [-0.5363147933387644, -0.5363147933258041, 1.3042422573217642, -0.5329101941811771, -0.46805769278330445, -4.631795580091254],
      predicted: [-50.73019443543425, -20.24338134220971, -0.6454969863962641, -0.9395242875269133, 0.8004758742765109, -3.2397672987421013],
    },
  ])("leaves the output unchanged when absent: $name", ({ input, hpfHz, bands, errors, deviation, predicted }) => {
    const s = solveVocalEq(input);
    const actual = [
      s.hpf.freqHz,
      ...s.bands.flatMap((b) => [b.freqHz, b.gainDb, b.q]),
      s.errorBeforeDb,
      s.errorAfterDb,
      ...every8th(s.deviationDb),
      ...every8th(s.predictedDeviationDb),
    ];
    const expected = [hpfHz, ...bands.flat(), ...errors, ...deviation, ...predicted];
    expect(actual).toHaveLength(expected.length);
    actual.forEach((v, i) => expect(v).toBeCloseTo(expected[i], 9));
  });

  it.each([
    ["pre-EQ", base],
    ["current EQ backed out", absolute],
    ["relative with a seed band", relative],
  ])("gives a bit-identical result for absent and all-one weights: %s", (_name, input) => {
    const absent = solveVocalEq(input);
    expect(solveVocalEq({ ...input, pointWeights: undefined })).toEqual(absent);
    expect(solveVocalEq({ ...input, pointWeights: GRID_FREQS.map(() => 1) })).toEqual(absent);
  });

  it("ignores a resonance at points that carry no weight", () => {
    const ltasDb = shaped(bell(3000, 9));
    const pointWeights = GRID_FREQS.map((f) => (octavesApart(f, 3000) < 0.7 ? 0 : 1));
    expect(solveVocalEq({ freqs: GRID_FREQS, ltasDb, target }).bands.length).toBeGreaterThan(0);
    const s = solveVocalEq({ freqs: GRID_FREQS, ltasDb, target, pointWeights });
    expect(s.bands).toEqual([]);
    expect(s.errorBeforeDb).toBeLessThan(0.01);
  });

  it("scales each point's share of the error", () => {
    const pointWeights = GRID_FREQS.map((f) => (octavesApart(f, 3000) < 0.7 ? 0.5 : 1));
    const input = { freqs: GRID_FREQS, ltasDb: shaped(bell(3000, 9)), target };
    const half = solveVocalEq({ ...input, pointWeights });
    expect(half.errorBeforeDb).toBeLessThan(solveVocalEq(input).errorBeforeDb);
    expect(half.errorBeforeDb).toBeGreaterThan(0.01);
  });

  it("does not let weights widen the fit range", () => {
    const pointWeights = GRID_FREQS.map(() => 1);
    const s = solveVocalEq({ freqs: GRID_FREQS, ltasDb: shaped((f) => (f > 14000 ? 20 : 0)), target, pointWeights });
    expect(s.bands).toEqual([]);
  });

  it("throws an actionable error for weights that do not fit the grid or are not usable numbers", () => {
    expect(() => solveVocalEq({ ...base, pointWeights: [1, 1] })).toThrow(/one weight per grid point/);
    for (const bad of [-1, Number.NaN, Infinity]) {
      expect(() => solveVocalEq({ ...base, pointWeights: GRID_FREQS.map(() => bad) })).toThrow(/finite and zero or more/);
    }
    expect(() => solveVocalEq({ ...base, pointWeights: GRID_FREQS.map(() => 0) })).toThrow(/raise at least one point weight/);
  });
});

describe("vocalLowEnd", () => {
  it("puts the high-pass under the lowest note and starts the bands half an octave above it", () => {
    const { hpfHz, fitLowHz } = vocalLowEnd(150);
    expect(hpfHz).toBeCloseTo(120, 9);
    expect(fitLowHz).toBeCloseTo(120 * Math.SQRT2, 9);
  });

  it("holds the corner inside the limits and never fits below fitLowHz", () => {
    expect(vocalLowEnd(300).hpfHz).toBe(150);
    expect(vocalLowEnd(70)).toEqual({ hpfHz: 60, fitLowHz: 100 });
    expect(vocalLowEnd(70, { hpfMinHz: 80 }).hpfHz).toBe(80);
  });
});
