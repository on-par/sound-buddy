import { describe, it, expect } from "vitest";
import { bandResponseDb, eqCurveDb, hpfResponseDb, type EqBand } from "./peq.js";

const EPS = 0.05;

describe("bandResponseDb — peaking", () => {
  const band: EqBand = { type: "peq", freqHz: 1000, gainDb: 6, q: 1.4 };

  it("hits the set gain at the center frequency", () => {
    expect(Math.abs(bandResponseDb(band, 1000) - 6)).toBeLessThan(EPS);
  });

  it("is ~0 dB far from the center", () => {
    expect(Math.abs(bandResponseDb(band, 30))).toBeLessThan(0.1);
    expect(Math.abs(bandResponseDb(band, 15000))).toBeLessThan(0.2);
  });

  it("a cut mirrors a boost", () => {
    const cut = bandResponseDb({ ...band, gainDb: -6 }, 1000);
    expect(Math.abs(cut + 6)).toBeLessThan(EPS);
  });

  it("higher Q is narrower one octave away", () => {
    const wide = bandResponseDb({ ...band, q: 0.7 }, 2000);
    const narrow = bandResponseDb({ ...band, q: 4 }, 2000);
    expect(wide).toBeGreaterThan(narrow);
  });

  it("treats veq like peq", () => {
    expect(Math.abs(bandResponseDb({ ...band, type: "veq" }, 1000) - 6)).toBeLessThan(EPS);
  });
});

describe("bandResponseDb — shelves and cuts", () => {
  it("a low shelf boosts the lows and leaves the highs", () => {
    const shelf: EqBand = { type: "lowShelf", freqHz: 200, gainDb: 4, q: 0.7 };
    expect(Math.abs(bandResponseDb(shelf, 25) - 4)).toBeLessThan(0.2);
    expect(Math.abs(bandResponseDb(shelf, 10000))).toBeLessThan(0.1);
  });

  it("a high shelf boosts the highs and leaves the lows", () => {
    const shelf: EqBand = { type: "highShelf", freqHz: 5000, gainDb: -3, q: 0.7 };
    expect(Math.abs(bandResponseDb(shelf, 18000) + 3)).toBeLessThan(0.3);
    expect(Math.abs(bandResponseDb(shelf, 100))).toBeLessThan(0.1);
  });

  it("a low cut is -3 dB at its corner and steep below", () => {
    const cut: EqBand = { type: "lowCut", freqHz: 100, gainDb: 0, q: 0.7071 };
    expect(Math.abs(bandResponseDb(cut, 100) + 3)).toBeLessThan(0.1);
    expect(bandResponseDb(cut, 25)).toBeLessThan(-20);
    expect(Math.abs(bandResponseDb(cut, 2000))).toBeLessThan(0.1);
  });

  it("a high cut is -3 dB at its corner and steep above", () => {
    const cut: EqBand = { type: "highCut", freqHz: 8000, gainDb: 0, q: 0.7071 };
    expect(Math.abs(bandResponseDb(cut, 8000) + 3)).toBeLessThan(0.2);
    expect(bandResponseDb(cut, 20000)).toBeLessThan(-12);
    expect(Math.abs(bandResponseDb(cut, 200))).toBeLessThan(0.1);
  });
});

describe("hpfResponseDb", () => {
  it("is ~-3 dB at the corner for every slope", () => {
    for (const slope of [12, 18, 24] as const) {
      expect(Math.abs(hpfResponseDb(100, slope, 100) + 3)).toBeLessThan(0.2);
    }
  });

  it("steeper slopes attenuate more an octave below", () => {
    const s12 = hpfResponseDb(100, 12, 50);
    const s18 = hpfResponseDb(100, 18, 50);
    const s24 = hpfResponseDb(100, 24, 50);
    expect(s12).toBeGreaterThan(s18);
    expect(s18).toBeGreaterThan(s24);
  });

  it("passes the voice band", () => {
    expect(Math.abs(hpfResponseDb(100, 24, 1000))).toBeLessThan(0.05);
  });
});

describe("eqCurveDb", () => {
  it("sums the HPF and every band at each frequency", () => {
    const freqs = [50, 1000, 4000];
    const eq = {
      hpf: { freqHz: 80, slope: 12 as const },
      bands: [
        { type: "peq" as const, freqHz: 1000, gainDb: -4, q: 2 },
        { type: "peq" as const, freqHz: 4000, gainDb: 3, q: 2 },
      ],
    };
    const curve = eqCurveDb(eq, freqs);
    const expected = freqs.map(
      (f) => hpfResponseDb(80, 12, f) + bandResponseDb(eq.bands[0], f) + bandResponseDb(eq.bands[1], f),
    );
    curve.forEach((v, i) => expect(Math.abs(v - expected[i])).toBeLessThan(1e-9));
  });

  it("is flat for an empty EQ", () => {
    expect(eqCurveDb({ hpf: null, bands: [] }, [100, 1000])).toEqual([0, 0]);
  });
});
