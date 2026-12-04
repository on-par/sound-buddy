import { describe, it, expect } from "vitest";
import {
  PROFILES,
  GRID_FREQS,
  GRID_POINTS,
  getProfile,
  bandTargetsFromProfile,
  BYRNE_1994_LTASS_THIRD_OCTAVE_DB,
  LTASS_DENSITY_OFFSETS,
  PINK_DENSITY_OFFSETS,
  densityOffsetsFromThirdOctave,
} from "./index.js";

const ROUNDING_TOLERANCE_DB = 0.011;
const LTASS_OVERALL_DB = 70;
const LTASS_OVERALL_TOLERANCE_DB = 0.1;
const LOWEST_CENTER_HZ = 63;
const HIGHEST_CENTER_HZ = 16000;

const PLANNED_LTASS: Array<[number, number]> = [
  [63, 38.6], [80, 43.5], [100, 54.4], [125, 57.7], [160, 56.8], [200, 60.2], [250, 60.3], [315, 59.0],
  [400, 62.1], [500, 62.1], [630, 60.5], [800, 56.8], [1000, 53.7], [1250, 53.0], [1600, 52.0], [2000, 48.7],
  [2500, 48.1], [3150, 46.8], [4000, 45.6], [5000, 44.5], [6300, 44.3], [8000, 43.7], [10000, 43.4],
  [12500, 41.3], [16000, 40.7],
];

const MUSIC_FULLRANGE_SHAPING_BEFORE_1869 = [
  3, 3, 3, 3, 3, 3, 2.97, 2.85, 2.68, 2.45, 2.17, 1.88, 1.56, 1.24, 0.94, 0.65, 0.41, 0.21, 0.07, 0.01, 0.01,
  0.02, 0.04, 0.07, 0.12, 0.18, 0.28, 0.41, 0.58, 0.8, 1.05, 1.32, 1.61, 1.9, 2.15, 2.35, 2.47, 2.5, 2.44,
  2.25, 1.94, 1.53, 1.07, 0.59, 0.12, -0.31, -0.68, -0.99,
];

const WORSHIP_SERVICE_OFFSETS = [
  3.0, 3.0, 3.0, 15.0, 15.0, 18, 18, 18, 18, 18, 16.0, 13.5, 11.0, 11.5, 12.5, 10.5, 8.0, 8.5, 9.0, 8.0, 5.5,
  4.0, 2.5, 7.0, 6.5, 5.5, 6.0, 2.0, 2.0, 1.0, -1.5, -3.0, -6.0, -8.0, -10.0, -13.5, -15.5, -14.0, -14.0,
  -14.5, -17.0, -17.0, -17.0, -18, -18, -18, -18, -18,
];

const WORSHIP_ROOM_OFFSETS = [
  -8.0, -7.5, -6.0, -3.5, -1.0, 1.5, 4.0, 6.5, 9.0, 11.0, 12.0, 12.0, 10.5, 8.5, 6.5, 5.5, 4.5, 4.0, 4.0, 4.5,
  4.5, 4.5, 4.5, 4.5, 3.5, 2.5, 1.0, -0.5, -2.0, -3.5, -5.5, -7.5, -11.0, -13.5, -16.5, -19.0, -21.0, -22.5,
  -23.5, -24.5, -26.0, -27.0, -28.5, -30.0, -31.5, -33.0, -34.5, -35.0,
];

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const indexNearest = (hz: number) =>
  GRID_FREQS.reduce((best, f, i) => (Math.abs(Math.log2(f / hz)) < Math.abs(Math.log2(GRID_FREQS[best] / hz)) ? i : best), 0);
const diff = (a: number[], b: number[]) => a.map((v, i) => v - b[i]);

function expectRoundedToHundredths(xs: number[]) {
  for (const x of xs) expect(Math.abs(x * 100 - Math.round(x * 100))).toBeLessThan(1e-6);
}

function referenceDensity(table: Array<[number, number]>, hz: number): number {
  const pts = table.map(([f, l]) => [Math.log2(f), l - 10 * Math.log10(f)] as const);
  const x = Math.log2(hz);
  if (x <= pts[0][0]) return pts[0][1];
  if (x >= pts[pts.length - 1][0]) return pts[pts.length - 1][1];
  let i = 1;
  while (pts[i][0] < x) i += 1;
  const t = (x - pts[i - 1][0]) / (pts[i][0] - pts[i - 1][0]);
  return pts[i - 1][1] + t * (pts[i][1] - pts[i - 1][1]);
}

describe("Byrne et al. 1994 LTASS table (#1869)", () => {
  it("holds the 25 third octave centers from 63 Hz to 16 kHz with the planned levels", () => {
    expect(BYRNE_1994_LTASS_THIRD_OCTAVE_DB.map(([f, l]) => [f, l])).toEqual(PLANNED_LTASS);
  });

  it("sums to the 70 dB SPL overall level the combined spectrum is published at", () => {
    const overall = 10 * Math.log10(BYRNE_1994_LTASS_THIRD_OCTAVE_DB.reduce((acc, [, l]) => acc + Math.pow(10, l / 10), 0));
    expect(Math.abs(overall - LTASS_OVERALL_DB)).toBeLessThan(LTASS_OVERALL_TOLERANCE_DB);
  });
});

describe("densityOffsetsFromThirdOctave (#1869)", () => {
  it("turns third octave levels into per Hz density on the grid, mean removed, rounded to 0.01", () => {
    const offsets = densityOffsetsFromThirdOctave(PLANNED_LTASS);
    expect(offsets).toHaveLength(GRID_POINTS);
    expectRoundedToHundredths(offsets);
    expect(Math.abs(mean(offsets))).toBeLessThan(ROUNDING_TOLERANCE_DB);
    const raw = GRID_FREQS.map((f) => referenceDensity(PLANNED_LTASS, f));
    const rawMean = mean(raw);
    offsets.forEach((v, i) => expect(Math.abs(v - (raw[i] - rawMean))).toBeLessThan(ROUNDING_TOLERANCE_DB));
  });

  it("holds the end values outside the published 63 Hz to 16 kHz range", () => {
    const offsets = densityOffsetsFromThirdOctave(PLANNED_LTASS);
    const below = GRID_FREQS.map((f, i) => [f, offsets[i]] as const).filter(([f]) => f <= LOWEST_CENTER_HZ);
    const above = GRID_FREQS.map((f, i) => [f, offsets[i]] as const).filter(([f]) => f >= HIGHEST_CENTER_HZ);
    expect(below.length).toBeGreaterThan(1);
    expect(above.length).toBeGreaterThan(1);
    for (const [, v] of below) expect(v).toBe(below[0][1]);
    for (const [, v] of above) expect(v).toBe(above[0][1]);
  });

  it("reads a flat third octave table as a falling 3 dB per octave density", () => {
    const flatThirdOctave = PLANNED_LTASS.map(([f]) => [f, 50] as [number, number]);
    const offsets = densityOffsetsFromThirdOctave(flatThirdOctave);
    const at1k = offsets[indexNearest(1000)];
    const at4k = offsets[indexNearest(4000)];
    const octaves = Math.log2(GRID_FREQS[indexNearest(4000)] / GRID_FREQS[indexNearest(1000)]);
    expect(at1k - at4k).toBeCloseTo(10 * Math.log10(2) * octaves, 1);
  });

  it("is LTASS_DENSITY_OFFSETS for the Byrne table", () => {
    expect(LTASS_DENSITY_OFFSETS).toEqual(densityOffsetsFromThirdOctave(BYRNE_1994_LTASS_THIRD_OCTAVE_DB));
  });
});

describe("pink density base (#1869)", () => {
  it("is minus 10 log10 f on the grid with its mean removed, rounded to 0.01", () => {
    expect(PINK_DENSITY_OFFSETS).toHaveLength(GRID_POINTS);
    expectRoundedToHundredths(PINK_DENSITY_OFFSETS);
    const raw = GRID_FREQS.map((f) => -10 * Math.log10(f));
    const rawMean = mean(raw);
    PINK_DENSITY_OFFSETS.forEach((v, i) => expect(Math.abs(v - (raw[i] - rawMean))).toBeLessThan(ROUNDING_TOLERANCE_DB));
  });
});

describe("speech targets are offsets from the LTASS density (#1869)", () => {
  it("speech-podcast is the LTASS base plus a 3 dB low shelf at 100 Hz and a 2 dB bell at 3 kHz", () => {
    const shaping = diff(getProfile("speech-podcast")!.dbOffsets, LTASS_DENSITY_OFFSETS);
    expect(shaping[0]).toBeCloseTo(-3, 1);
    expect(shaping[indexNearest(3000)]).toBeCloseTo(2, 1);
    expect(Math.abs(shaping[indexNearest(500)])).toBeLessThan(0.3);
    expect(Math.abs(shaping[GRID_POINTS - 1])).toBeLessThan(0.2);
  });

  it("broadcast is the LTASS base plus a 5 dB low shelf at 120 Hz, a 1.5 dB bell at 2.5 kHz and a 1.5 dB high shelf cut at 10 kHz", () => {
    const shaping = diff(getProfile("broadcast")!.dbOffsets, LTASS_DENSITY_OFFSETS);
    expect(shaping[0]).toBeCloseTo(-5, 1);
    expect(shaping[indexNearest(2500)]).toBeCloseTo(1.5, 1);
    expect(Math.abs(shaping[GRID_POINTS - 1] + 1.5)).toBeLessThan(0.1);
    expect(Math.abs(shaping[indexNearest(500)])).toBeLessThan(0.3);
  });

  it("puts most speech energy between 100 and 800 Hz and falls steeply above it", () => {
    for (const id of ["speech-podcast", "broadcast"]) {
      const t = bandTargetsFromProfile(getProfile(id));
      expect(t.bass).toBeGreaterThan(t.mid);
      expect(t.lowMid).toBeGreaterThan(t.mid);
      expect(t.mid).toBeGreaterThan(t.highMid);
      expect(t.highMid).toBeGreaterThan(t.brilliance);
      expect(t.presence).toBeGreaterThan(t.brilliance);
      expect(t.lowMid - t.brilliance).toBeGreaterThan(25);
    }
  });
});

describe("balanced music target is a pink slope plus its shaping (#1869)", () => {
  it("music-fullrange minus the pink base is the pre #1869 shaping, term for term", () => {
    const shaping = diff(getProfile("music-fullrange")!.dbOffsets, PINK_DENSITY_OFFSETS);
    shaping.forEach((v, i) => expect(Math.abs(v - MUSIC_FULLRANGE_SHAPING_BEFORE_1869[i])).toBeLessThan(2 * ROUNDING_TOLERANCE_DB));
  });

  it("falls from sub bass to brilliance like a real mix", () => {
    const t = bandTargetsFromProfile(getProfile("music-fullrange"));
    expect(t.subBass).toBeGreaterThan(t.bass);
    expect(t.bass).toBeGreaterThan(t.lowMid);
    expect(t.lowMid).toBeGreaterThan(t.mid);
    expect(t.subBass - t.brilliance).toBeGreaterThan(20);
  });
});

describe("unchanged targets (#1869)", () => {
  it("worship-service, worship-room and flat keep their exact offsets", () => {
    expect(getProfile("worship-service")!.dbOffsets).toEqual(WORSHIP_SERVICE_OFFSETS);
    expect(getProfile("worship-room")!.dbOffsets).toEqual(WORSHIP_ROOM_OFFSETS);
    expect(getProfile("flat")!.dbOffsets).toEqual(GRID_FREQS.map(() => 0));
  });

  it("every built in stays rounded to 0.01 on the 48 point grid", () => {
    for (const p of PROFILES) {
      expect(p.dbOffsets).toHaveLength(GRID_POINTS);
      expectRoundedToHundredths(p.dbOffsets);
    }
  });
});
