// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect } from 'vitest';
import {
  parseConsoleFreq,
  bandForFrequency,
  createManualEqTracker,
  advanceManualEqTracker,
  MANUAL_EQ_MIN_CHANGE_DB,
  MANUAL_EQ_BAND_COOLDOWN_MS,
} from './console-eq-signals';
import type { ConsoleStripDetailDto } from './api';

function strip(index: number, bands: Array<{ freq: string; gain: number }> | null): ConsoleStripDetailDto {
  return {
    index,
    preamp: null,
    gate: null,
    eq: bands === null
      ? null
      : { value: { on: true, bands: bands.map((b) => ({ type: 'PEQ', freq: b.freq, gain: b.gain, q: 2 })) }, readAt: 0 },
    sends: null,
  };
}

const FLAT = [
  { freq: '124', gain: 0 },
  { freq: '1k09', gain: 0 },
  { freq: '3k10', gain: 0 },
  { freq: '12k5', gain: 0 },
];

describe('parseConsoleFreq', () => {
  it.each([
    ['178', 178],
    ['84.2', 84.2],
    ['1k09', 1090],
    ['12k5', 12500],
    ['20k', 20000],
  ])('%s → %d Hz', (label, hz) => {
    expect(parseConsoleFreq(label)).toBeCloseTo(hz, 6);
  });

  it('returns null for a label it does not recognize', () => {
    expect(parseConsoleFreq('')).toBeNull();
    expect(parseConsoleFreq('1kHz')).toBeNull();
    expect(parseConsoleFreq('abc')).toBeNull();
  });
});

describe('bandForFrequency', () => {
  it.each([
    [30, 'sub_bass'],
    [60, 'bass'],
    [249, 'bass'],
    [250, 'low_mid'],
    [1090, 'mid'],
    [2000, 'high_mid'],
    [4500, 'presence'],
    [6000, 'brilliance'],
    [20000, 'brilliance'],
  ])('%d Hz → %s', (hz, band) => {
    expect(bandForFrequency(hz)).toBe(band);
  });

  it('returns null for zero, negative, or NaN', () => {
    expect(bandForFrequency(0)).toBeNull();
    expect(bandForFrequency(-10)).toBeNull();
    expect(bandForFrequency(Number.NaN)).toBeNull();
  });
});

describe('advanceManualEqTracker', () => {
  it("a strip's first reading only seeds the tracker", () => {
    const step = advanceManualEqTracker(createManualEqTracker(), [strip(1, FLAT)], 1000);
    expect(step.bands).toEqual([]);
    expect(step.state.lastEq.size).toBe(1);
  });

  it('a PEQ gain move on a band reports that band', () => {
    const seeded = advanceManualEqTracker(createManualEqTracker(), [strip(1, FLAT)], 1000).state;
    const moved = FLAT.map((b, i) => (i === 1 ? { ...b, gain: -3 } : b));

    const step = advanceManualEqTracker(seeded, [strip(1, moved)], 2000);

    expect(step.bands).toEqual(['mid']);
  });

  it('a move smaller than the threshold is ignored', () => {
    const seeded = advanceManualEqTracker(createManualEqTracker(), [strip(1, FLAT)], 1000).state;
    const nudged = FLAT.map((b, i) => (i === 0 ? { ...b, gain: MANUAL_EQ_MIN_CHANGE_DB / 2 } : b));

    expect(advanceManualEqTracker(seeded, [strip(1, nudged)], 2000).bands).toEqual([]);
  });

  it('the same band changing on two strips in one poll reports it once', () => {
    const seeded = advanceManualEqTracker(createManualEqTracker(), [strip(1, FLAT), strip(2, FLAT)], 1000).state;
    const moved = FLAT.map((b, i) => (i === 2 ? { ...b, gain: 4 } : b));

    const step = advanceManualEqTracker(seeded, [strip(1, moved), strip(2, moved)], 2000);

    expect(step.bands).toEqual(['high_mid']);
  });

  it('a band in cooldown is suppressed, then reports again once the cooldown passes', () => {
    let state = advanceManualEqTracker(createManualEqTracker(), [strip(1, FLAT)], 0).state;
    const cut = FLAT.map((b, i) => (i === 3 ? { ...b, gain: -2 } : b));
    const deeper = FLAT.map((b, i) => (i === 3 ? { ...b, gain: -5 } : b));
    const deepest = FLAT.map((b, i) => (i === 3 ? { ...b, gain: -8 } : b));

    let step = advanceManualEqTracker(state, [strip(1, cut)], 1000);
    expect(step.bands).toEqual(['brilliance']);
    state = step.state;

    step = advanceManualEqTracker(state, [strip(1, deeper)], 1000 + MANUAL_EQ_BAND_COOLDOWN_MS - 1);
    expect(step.bands).toEqual([]);
    state = step.state;

    step = advanceManualEqTracker(state, [strip(1, deepest)], 1000 + MANUAL_EQ_BAND_COOLDOWN_MS);
    expect(step.bands).toEqual(['brilliance']);
  });

  it('strips without a PEQ reading are skipped and keep any earlier reading', () => {
    const seeded = advanceManualEqTracker(createManualEqTracker(), [strip(1, FLAT)], 0).state;
    const step = advanceManualEqTracker(seeded, [strip(1, null)], 1000);
    expect(step.bands).toEqual([]);
    expect(step.state.lastEq.get(1)).toBe(seeded.lastEq.get(1));
  });

  it('a band with an unparseable frequency label is ignored', () => {
    const odd = [{ freq: '??', gain: 0 }];
    const seeded = advanceManualEqTracker(createManualEqTracker(), [strip(1, odd)], 0).state;
    expect(advanceManualEqTracker(seeded, [strip(1, [{ freq: '??', gain: 6 }])], 1000).bands).toEqual([]);
  });

  it('never mutates the input tracker', () => {
    const seeded = advanceManualEqTracker(createManualEqTracker(), [strip(1, FLAT)], 0).state;
    const before = new Map(seeded.lastEq);
    const moved = FLAT.map((b, i) => (i === 0 ? { ...b, gain: 6 } : b));
    advanceManualEqTracker(seeded, [strip(1, moved)], 1000);
    expect(seeded.lastEq).toEqual(before);
    expect(seeded.lastSignalAt.size).toBe(0);
  });
});
