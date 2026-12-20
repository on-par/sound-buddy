// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect } from 'vitest';
import {
  EMPTY_PEAK_AVG,
  PEAK_AVG_COLLECTING,
  PEAK_AVG_LABEL,
  PEAK_AVG_MIN_SPAN_MS,
  PEAK_AVG_NOTE,
  PEAK_AVG_WINDOW_MS,
  appendPeakAvgFrame,
  peakAvgFact,
  peakToAverageDb,
  type PeakAvgHistory,
} from './peak-average';
import { METERS_UNAVAILABLE_LABEL } from './rules';

const T0 = 80_000;
const STEP_MS = 250;
const SPAN_FRAMES = PEAK_AVG_MIN_SPAN_MS / STEP_MS;
const QUIET = 0.1;
const LOUD = 0.8;

function feed(levelsPerFrame: ReadonlyArray<readonly number[]>, start = T0): { history: PeakAvgHistory; last: number } {
  let history = EMPTY_PEAK_AVG;
  let last = start;
  levelsPerFrame.forEach((levels, i) => {
    last = start + i * STEP_MS;
    history = appendPeakAvgFrame(history, levels, last);
  });
  return { history, last };
}

function repeat(levels: readonly number[], frames: number): Array<readonly number[]> {
  return Array.from({ length: frames }, () => levels);
}

describe('meter peak-to-average window', () => {
  it('measures its window in milliseconds and needs part of it filled before reporting', () => {
    expect(PEAK_AVG_WINDOW_MS).toBe(3_000);
    expect(PEAK_AVG_MIN_SPAN_MS).toBeLessThan(PEAK_AVG_WINDOW_MS);
  });

  it('reports nothing for an empty window', () => {
    expect(peakToAverageDb(EMPTY_PEAK_AVG, 1, T0)).toBeNull();
  });

  it('reports nothing until the frames span the minimum part of the window', () => {
    const { history, last } = feed(repeat([QUIET], SPAN_FRAMES));
    expect(peakToAverageDb(history, 1, last)).toBeNull();
    const more = appendPeakAvgFrame(history, [QUIET], last + STEP_MS);
    expect(peakToAverageDb(more, 1, last + STEP_MS)).not.toBeNull();
  });

  it('reports nothing for silence, because the average is zero', () => {
    const { history, last } = feed(repeat([0], SPAN_FRAMES + 1));
    expect(peakToAverageDb(history, 1, last)).toBeNull();
  });

  it('reads a constant level as about 0 dB and never as a negative figure', () => {
    const { history, last } = feed(repeat([QUIET, 0.3], SPAN_FRAMES + 1));
    expect(peakToAverageDb(history, 1, last)).toBeCloseTo(0, 9);
    expect(peakToAverageDb(history, 2, last)).toBeGreaterThanOrEqual(0);
  });

  it('reads a peaky channel well above a smooth one', () => {
    const frames = Array.from({ length: SPAN_FRAMES + 3 }, (_, i) => [i % 4 === 0 ? LOUD : QUIET, 0.4 + (i % 2) * 0.02]);
    const { history, last } = feed(frames);
    const peaky = peakToAverageDb(history, 1, last) as number;
    const smooth = peakToAverageDb(history, 2, last) as number;
    const levels = frames.map((f) => f[0]);
    const avg = levels.reduce((a, b) => a + b, 0) / levels.length;
    expect(peaky).toBeCloseTo(20 * Math.log10(LOUD / avg), 9);
    expect(smooth).toBeLessThan(1);
    expect(peaky - smooth).toBeGreaterThan(6);
  });

  it('drops frames older than the window so an old peak stops counting', () => {
    const peakThenQuiet = [[LOUD], ...repeat([QUIET], PEAK_AVG_WINDOW_MS / STEP_MS + 2)];
    const { history, last } = feed(peakThenQuiet);
    expect(history.every((f) => last - f.t < PEAK_AVG_WINDOW_MS)).toBe(true);
    expect(peakToAverageDb(history, 1, last)).toBeCloseTo(0, 9);
  });

  it('reports nothing once the newest frame is older than the window, so stale meters are not shown', () => {
    const { history, last } = feed(repeat([QUIET], SPAN_FRAMES + 1));
    expect(peakToAverageDb(history, 1, last + PEAK_AVG_WINDOW_MS)).toBeNull();
  });

  it('reports nothing for a channel the frames do not carry, and skips unreadable values', () => {
    const { history, last } = feed(repeat([QUIET], SPAN_FRAMES + 1));
    expect(peakToAverageDb(history, 2, last)).toBeNull();
    const broken = feed(repeat([Number.NaN], SPAN_FRAMES + 1));
    expect(peakToAverageDb(broken.history, 1, broken.last)).toBeNull();
    const negative = feed(repeat([-1], SPAN_FRAMES + 1));
    expect(peakToAverageDb(negative.history, 1, negative.last)).toBeNull();
  });
});

describe('peakAvgFact', () => {
  it('labels the figure as a peak-to-average of input meter frames, not gain reduction', () => {
    expect(peakAvgFact(9.4, true)).toEqual({ label: PEAK_AVG_LABEL, value: '9 dB within a 3 s window', note: PEAK_AVG_NOTE });
    expect(PEAK_AVG_LABEL).toBe('Input meter peak-to-average');
    expect(PEAK_AVG_NOTE).toBe('Peak over average of input meter frames. Not gain reduction.');
    expect(`${PEAK_AVG_LABEL} ${PEAK_AVG_NOTE}`.toLowerCase()).not.toContain('crest');
  });

  it('shows an honest unavailable value while collecting history or while meters are degraded', () => {
    expect(peakAvgFact(null, true).value).toBe(PEAK_AVG_COLLECTING);
    expect(PEAK_AVG_COLLECTING).toBe('Unavailable · collecting meter history');
    expect(peakAvgFact(9.4, false).value).toBe(METERS_UNAVAILABLE_LABEL);
  });
});
