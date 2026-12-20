import { describe, it, expect } from "vitest";
import { GRID_FREQS } from "../profiles/index.js";
import { eqCurveDb } from "./peq.js";
import {
  buildFingerprint,
  fingerprintTarget,
  fingerprintDrift,
  isVocalFingerprint,
  FINGERPRINT_VERSION,
  DRIFT_CHANGED_DB,
  MAX_FINGERPRINT_NAME_LENGTH,
} from "./fingerprint.js";

const flat = (level = -30) => GRID_FREQS.map(() => level);
const approvedEq = { hpf: null, bands: [{ type: "peq" as const, freqHz: 3000, gainDb: -4, q: 2 }] };

function fp(rawDb = flat()) {
  return buildFingerprint({
    id: "p1",
    name: "  Sarah  ",
    mic: " SM58 ",
    createdAt: "2026-12-20T10:00:00.000Z",
    freqs: GRID_FREQS,
    rawDb,
    approvedEq,
    lowFundamentalHz: 180,
    persistentPeaks: [{ freqHz: 3000, prominenceDb: 5, persistence: 0.8 }],
  });
}

describe("buildFingerprint", () => {
  it("normalizes level and trims the labels", () => {
    const f = fp(flat(-12));
    expect(f.version).toBe(FINGERPRINT_VERSION);
    expect(f.name).toBe("Sarah");
    expect(f.mic).toBe("SM58");
    const mean = f.rawDb.reduce((a, b) => a + b, 0) / f.rawDb.length;
    expect(Math.abs(mean)).toBeLessThan(1e-9);
  });

  it("caps an over-long name", () => {
    const f = buildFingerprint({ ...fp(), name: "x".repeat(500), freqs: GRID_FREQS, rawDb: flat(), approvedEq: null, lowFundamentalHz: 100, persistentPeaks: [] });
    expect(f.name).toHaveLength(MAX_FINGERPRINT_NAME_LENGTH);
  });

  it("rejects a spectrum that does not match its grid", () => {
    expect(() => buildFingerprint({ ...fp(), freqs: GRID_FREQS, rawDb: [1], approvedEq: null, lowFundamentalHz: 100, persistentPeaks: [] })).toThrow(/same length/);
  });

  it("names a fallback when the singer name is blank", () => {
    const f = buildFingerprint({ ...fp(), name: "   ", freqs: GRID_FREQS, rawDb: flat(), approvedEq: null, lowFundamentalHz: 100, persistentPeaks: [] });
    expect(f.name).toBe("Vocalist");
  });
});

describe("fingerprintTarget", () => {
  it("is the saved raw sound with the approved EQ applied", () => {
    const f = fp();
    const t = fingerprintTarget(f);
    const eq = eqCurveDb(approvedEq, GRID_FREQS);
    t.dbOffsets.forEach((v, i) => expect(Math.abs(v - (f.rawDb[i] + eq[i]))).toBeLessThan(1e-9));
  });

  it("leaves the approved high-pass out (the solver places its own HPF)", () => {
    const f = { ...fp(), approvedEq: { ...approvedEq, hpf: { freqHz: 145, slope: 18 as const } } };
    const eq = eqCurveDb(approvedEq, GRID_FREQS);
    fingerprintTarget(f).dbOffsets.forEach((v, i) => expect(Math.abs(v - (f.rawDb[i] + eq[i]))).toBeLessThan(1e-9));
  });

  it("is the saved raw sound when no EQ was approved", () => {
    const f = { ...fp(), approvedEq: null };
    expect(fingerprintTarget(f).dbOffsets).toEqual(f.rawDb);
  });
});

describe("fingerprintDrift", () => {
  it("reports no change for the same sound at a different level", () => {
    const d = fingerprintDrift(fp(), GRID_FREQS, flat(-5));
    expect(d.rmsDb).toBeLessThan(1e-9);
    expect(d.changed).toBe(false);
  });

  it("flags a large change and names where it is biggest", () => {
    const today = GRID_FREQS.map((f) => (f > 2000 && f < 5000 ? -18 : -30));
    const d = fingerprintDrift(fp(), GRID_FREQS, today);
    expect(d.rmsDb).toBeGreaterThan(DRIFT_CHANGED_DB);
    expect(d.changed).toBe(true);
    expect(d.biggest!.freqHz).toBeGreaterThan(2000);
    expect(d.biggest!.freqHz).toBeLessThan(5000);
    expect(d.biggest!.deltaDb).toBeGreaterThan(0);
  });

  it("ignores changes outside the vocal fit range (rumble and air)", () => {
    const today = GRID_FREQS.map((f) => (f < 60 || f > 15000 ? -5 : -30));
    const d = fingerprintDrift(fp(), GRID_FREQS, today);
    expect(d.rmsDb).toBeLessThan(1e-9);
    expect(d.changed).toBe(false);
  });

  it("returns no drift for a grid with no points in the fit range", () => {
    expect(fingerprintDrift(fp(), [20, 30], [-30, -30])).toEqual({ rmsDb: 0, changed: false, biggest: null });
  });

  it("compares across grids by interpolation", () => {
    const freqs = [100, 1000, 10000];
    const d = fingerprintDrift(fp(), freqs, [-30, -30, -30]);
    expect(d.rmsDb).toBeLessThan(1e-9);
  });
});

describe("isVocalFingerprint", () => {
  it("accepts a built fingerprint and rejects malformed data", () => {
    expect(isVocalFingerprint(fp())).toBe(true);
    expect(isVocalFingerprint(null)).toBe(false);
    expect(isVocalFingerprint({ ...fp(), version: 99 })).toBe(false);
    expect(isVocalFingerprint({ ...fp(), rawDb: [1] })).toBe(false);
    expect(isVocalFingerprint({ ...fp(), name: 3 })).toBe(false);
    expect(isVocalFingerprint({ ...fp(), rawDb: fp().rawDb.map(() => Number.NaN) })).toBe(false);
    expect(isVocalFingerprint({ ...fp(), approvedEq: { hpf: null, bands: "x" } })).toBe(false);
    expect(isVocalFingerprint({ ...fp(), lowFundamentalHz: "x" })).toBe(false);
    expect(isVocalFingerprint({ ...fp(), approvedEq: undefined })).toBe(false);
    expect(isVocalFingerprint({ ...fp(), approvedEq: null })).toBe(true);
    const band = { type: "peq", freqHz: 1000, gainDb: -3, q: 2 };
    const withBand = (b: Record<string, unknown>) => ({ ...fp(), approvedEq: { hpf: null, bands: [b] } });
    expect(isVocalFingerprint(withBand(band))).toBe(true);
    expect(isVocalFingerprint(withBand({ ...band, type: "notch" }))).toBe(false);
    expect(isVocalFingerprint(withBand({ ...band, q: 0 }))).toBe(false);
    expect(isVocalFingerprint(withBand({ ...band, freqHz: 30000 }))).toBe(false);
    expect(isVocalFingerprint(withBand({ ...band, gainDb: "x" }))).toBe(false);
    expect(isVocalFingerprint(withBand(null as unknown as Record<string, unknown>))).toBe(false);
  });
});
