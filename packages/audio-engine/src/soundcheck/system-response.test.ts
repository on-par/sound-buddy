import { describe, it, expect } from "vitest";
import { GRID_FREQS } from "../profiles/index.js";
import { eqCurveDb, type ChannelEq } from "../vocal-eq/peq.js";
import { MIN_SYSTEM_RESPONSE_CHANNELS, estimateSystemResponse, type SystemResponseChannel } from "./system-response.js";

const FLAT: ChannelEq = { hpf: null, bands: [] };
const DRY = GRID_FREQS.map((f) => -20 - 3 * Math.log2(f / 1000));
const PA = GRID_FREQS.map((f) => (f < 200 ? 6 : 0) - (f > 5000 ? 4 : 0));

function channel(n: number, extraDb: number, over: Partial<SystemResponseChannel> = {}): SystemResponseChannel {
  const currentEq = over.currentEq ?? FLAT;
  const eq = eqCurveDb(currentEq, GRID_FREQS);
  return {
    channel: n,
    dryCurveDb: DRY,
    roomCurveDb: DRY.map((v, i) => v + PA[i] + eq[i] + extraDb),
    currentEq,
    ...over,
  };
}

const run = (channels: SystemResponseChannel[]) => estimateSystemResponse({ freqs: GRID_FREQS, channels });

function expectCurve(actual: readonly number[], expected: readonly number[]): void {
  expect(actual).toHaveLength(expected.length);
  actual.forEach((v, i) => expect(v).toBeCloseTo(expected[i], 9));
}

describe("estimateSystemResponse", () => {
  it("needs at least three channels", () => {
    expect(MIN_SYSTEM_RESPONSE_CHANNELS).toBe(3);
    expect(run([])).toBeNull();
    expect(run([channel(1, 0), channel(2, 0)])).toBeNull();
  });

  it("takes the per-point median of room minus dry minus the current EQ", () => {
    const boosted: ChannelEq = { hpf: { freqHz: 100, slope: 18 }, bands: [{ type: "peq", freqHz: 2000, gainDb: 9, q: 1 }] };
    const r = run([channel(1, 1), channel(2, 2, { currentEq: boosted }), channel(3, 30)])!;
    expect(r.channelCount).toBe(3);
    expect(r.freqs).toEqual(GRID_FREQS);
    expectCurve(r.magnitudeDb, PA.map((v) => v + 2));
  });

  it("averages the middle two of an even count", () => {
    const r = run([channel(1, 0), channel(2, 1), channel(3, 3), channel(4, 50)])!;
    expect(r.channelCount).toBe(4);
    expectCurve(r.magnitudeDb, PA.map((v) => v + 2));
  });

  it("has no value at points fewer than three channels cover", () => {
    const pointWeights = GRID_FREQS.map((f) => (f < 200 ? 0.49 : 0.5));
    const r = run([channel(1, 0), channel(2, 0), channel(3, 0, { pointWeights })])!;
    const covered = GRID_FREQS.filter((f) => f >= 200);
    expect(r.freqs).toEqual(covered);
    expectCurve(r.magnitudeDb, PA.slice(GRID_FREQS.length - covered.length));
  });

  it("treats silent points as uncovered", () => {
    const silentTop = (c: SystemResponseChannel) => ({ ...c, dryCurveDb: DRY.map((v, i) => (i > 40 ? -Infinity : v)) });
    expect(run([channel(1, 0), channel(2, 0), silentTop(channel(3, 0))])!.freqs).toEqual(GRID_FREQS.slice(0, 41));
  });

  it("does not count a channel that covers no reported point", () => {
    const pointWeights = GRID_FREQS.map(() => 0);
    const dead = channel(9, 40, { pointWeights });
    expect(run([channel(1, 0), channel(2, 0), dead])).toBeNull();
    expect(run([channel(1, 0), channel(2, 0), channel(3, 0), dead])!.channelCount).toBe(3);
  });

  it("does not depend on channel order", () => {
    const a = [channel(1, 5), channel(2, -3), channel(3, 1), channel(4, 9)];
    expect(run([...a].reverse())).toEqual(run(a));
  });

  it("throws an actionable error for a curve that does not fit the grid", () => {
    const others = [channel(1, 0), channel(2, 0)];
    expect(() => run([...others, channel(7, 0, { roomCurveDb: [1] })])).toThrow(/channel 7.*one value per grid point/);
    expect(() => run([...others, channel(7, 0, { dryCurveDb: [1] })])).toThrow(/channel 7.*one value per grid point/);
    expect(() => run([...others, channel(7, 0, { pointWeights: [1] })])).toThrow(/channel 7.*one value per grid point/);
  });
});
