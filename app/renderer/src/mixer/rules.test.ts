// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect } from 'vitest';
import {
  EMPTY_RULE_HISTORY,
  CLIP_HOLD_MS,
  OVER_COMP_GR_DB_THRESHOLD,
  OVER_COMP_SUSTAIN_MS,
  GR_DIRECTION_ESTABLISHED,
  GR_DIRECTION_HYPOTHESES,
  decodeGrDb,
  ingestMeterFrame,
  ruleIssues,
  trackActive,
  grDbFromMeters,
  inferGrDirection,
  type GrObservation,
  linearToDbfs,
  formatDbfs,
} from './rules';

const T0 = 50_000;

function frame(levels: Record<number, number>, count = 4): number[] {
  return Array.from({ length: count }, (_, i) => levels[i + 1] ?? 0.1);
}

describe('dBFS helpers', () => {
  it('reads 1.0 as 0 dBFS and headroom above it as positive', () => {
    expect(linearToDbfs(1)).toBe(0);
    expect(linearToDbfs(2)).toBeCloseTo(6.02, 2);
    expect(linearToDbfs(0)).toBe(-Infinity);
    expect(formatDbfs(2)).toBe('+6.0 dBFS');
    expect(formatDbfs(0.5)).toBe('-6.0 dBFS');
    expect(formatDbfs(0)).toBe('-∞ dBFS');
  });
});

describe('GR scale direction', () => {
  it('is not established, so every GR reading converts to null rather than a guessed dB figure', () => {
    expect(GR_DIRECTION_ESTABLISHED).toBe(false);
    expect(grDbFromMeters([0, 0.5, 1])).toEqual([null, null, null]);
    expect(grDbFromMeters([0, 0.5, 1]).every((v) => v === null)).toBe(true);
  });

  it('names exactly two unproven direction hypotheses and picks neither in production', () => {
    expect(GR_DIRECTION_HYPOTHESES).toEqual(['zero-is-full-reduction', 'one-is-full-reduction']);
    expect(grDbFromMeters([0, 0.25, 0.75, 1, Number.NaN])).toEqual([null, null, null, null, null]);
  });

  it('keeps the over-compression rule off on real frames because no GR dB value exists', () => {
    let h = EMPTY_RULE_HISTORY;
    for (let t = 0; t <= OVER_COMP_SUSTAIN_MS * 2; t += 1000) {
      h = ingestMeterFrame(h, frame({}), grDbFromMeters([1, 1, 1, 1]), T0 + t);
    }
    expect(ruleIssues(h, T0 + OVER_COMP_SUSTAIN_MS * 2).filter((i) => i.kind === 'over-compression')).toEqual([]);
  });
});

describe('decodeGrDb under an explicit, unproven direction', () => {
  it('zero-is-full-reduction: reads the band as remaining gain, so 1 is no reduction', () => {
    expect(decodeGrDb(1, 'zero-is-full-reduction')).toBe(0);
    expect(decodeGrDb(0.5, 'zero-is-full-reduction')).toBeCloseTo(6.02, 2);
    expect(decodeGrDb(0.1, 'zero-is-full-reduction')).toBeCloseTo(20, 9);
  });

  it('one-is-full-reduction: reads the band as reduction taken, so 0 is no reduction', () => {
    expect(decodeGrDb(0, 'one-is-full-reduction')).toBe(0);
    expect(decodeGrDb(0.5, 'one-is-full-reduction')).toBeCloseTo(6.02, 2);
    expect(decodeGrDb(0.9, 'one-is-full-reduction')).toBeCloseTo(20, 9);
  });

  it('gives no figure for full reduction or an unreadable value instead of an infinite or guessed one', () => {
    expect(decodeGrDb(0, 'zero-is-full-reduction')).toBeNull();
    expect(decodeGrDb(1, 'one-is-full-reduction')).toBeNull();
    for (const hypothesis of GR_DIRECTION_HYPOTHESES) {
      expect(decodeGrDb(Number.NaN, hypothesis)).toBeNull();
      expect(decodeGrDb(Number.POSITIVE_INFINITY, hypothesis)).toBeNull();
    }
  });

  it('gives no figure for a reading outside the 0..1 band rather than guessing what it means', () => {
    for (const hypothesis of GR_DIRECTION_HYPOTHESES) {
      expect(decodeGrDb(1.4, hypothesis)).toBeNull();
      expect(decodeGrDb(-0.2, hypothesis)).toBeNull();
    }
  });

  it('reads the same raw value very differently under the two hypotheses, which is why production picks neither', () => {
    const raw = 0.25;
    expect(decodeGrDb(raw, 'zero-is-full-reduction')).toBeCloseTo(12.04, 2);
    expect(decodeGrDb(raw, 'one-is-full-reduction')).toBeCloseTo(2.5, 2);
  });
});

describe('grDbFromMeters with a direction argument', () => {
  it.each(GR_DIRECTION_HYPOTHESES)('decodes every reading under %s', (hypothesis) => {
    const raw = [0, 0.25, 1, Number.NaN];
    expect(grDbFromMeters(raw, hypothesis)).toEqual(raw.map((v) => decodeGrDb(v, hypothesis)));
    expect(grDbFromMeters([0.25], hypothesis)[0]).not.toBeNull();
  });

  it('gives nulls for a direction that could not be inferred', () => {
    expect(grDbFromMeters([0, 0.5, 1], inferGrDirection([]))).toEqual([null, null, null]);
  });
});

describe('inferGrDirection', () => {
  const observe = (idle: number[], compressing: number[]): GrObservation[] => [
    ...idle.map((raw) => ({ raw, compressing: false })),
    ...compressing.map((raw) => ({ raw, compressing: true })),
  ];

  it('reads idle near 1 with drops under compression as remaining gain', () => {
    expect(inferGrDirection(observe([1, 0.99, 1], [0.5, 0.7, 0.6]))).toBe('zero-is-full-reduction');
  });

  it('reads idle near 0 with rises under compression as reduction taken', () => {
    expect(inferGrDirection(observe([0, 0.01, 0], [0.5, 0.3, 0.4]))).toBe('one-is-full-reduction');
  });

  it('accepts a move of exactly the minimum, despite float noise', () => {
    expect(inferGrDirection(observe([0.95, 0.95, 0.95], [0.9, 0.9, 0.9]))).toBe('zero-is-full-reduction');
    expect(inferGrDirection(observe([0.1, 0.1, 0.1], [0.15, 0.2, 0.3]))).toBe('one-is-full-reduction');
  });

  it.each([
    ['too few idle readings', observe([1, 1], [0.5, 0.5, 0.5])],
    ['too few compressing readings', observe([1, 1, 1], [0.5, 0.5])],
    ['a dead feed of zeros', observe([0, 0, 0], [0, 0, 0])],
    ['a dead feed of ones', observe([1, 1, 1], [1, 1, 1])],
    ['one compressing reading that did not move', observe([1, 1, 1], [0.5, 0.5, 1])],
    ['idle readings that disagree', observe([0, 1, 1], [0.5, 0.5, 0.5])],
    ['idle readings in mid scale', observe([0.6, 0.6, 0.6], [0.2, 0.2, 0.2])],
    ['an unreadable reading', observe([Number.NaN, 1, 1], [0.5, 0.5, 0.5])],
    ['a reading above the scale', observe([1, 1, 1.4], [0.5, 0.5, 0.5])],
    ['a reading below the scale', observe([0, 0, -0.1], [0.5, 0.5, 0.5])],
  ])('picks neither direction for %s', (_label, observations) => {
    expect(inferGrDirection(observations)).toBeNull();
  });
});

describe('clipping rule (1.0 = digital full scale)', () => {
  it('raises an Issue card for a channel at or above full scale, with its peak', () => {
    const h = ingestMeterFrame(EMPTY_RULE_HISTORY, frame({ 2: 1.4 }), [], T0);
    const issues = ruleIssues(h, T0);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ key: 'clipping:2', kind: 'clipping', channel: 2, severity: 'issue' });
    expect(issues[0].magnitude).toBeCloseTo(2.92, 2);
    expect(issues[0].diagnosis).toBe('Input is hitting digital full scale (peak +2.9 dBFS)');
  });

  it('ignores a channel just under full scale', () => {
    expect(ruleIssues(ingestMeterFrame(EMPTY_RULE_HISTORY, frame({ 1: 0.999 }), [], T0), T0)).toEqual([]);
  });

  it('holds the card and its highest peak for the hold window after the level drops', () => {
    let h = ingestMeterFrame(EMPTY_RULE_HISTORY, frame({ 1: 1.2 }), [], T0);
    h = ingestMeterFrame(h, frame({ 1: 1.6 }), [], T0 + 200);
    h = ingestMeterFrame(h, frame({ 1: 1.1 }), [], T0 + 400);
    h = ingestMeterFrame(h, frame({ 1: 0.2 }), [], T0 + 400 + CLIP_HOLD_MS);
    const issues = ruleIssues(h, T0 + 400 + CLIP_HOLD_MS);
    expect(issues).toHaveLength(1);
    expect(issues[0].magnitude).toBeCloseTo(linearToDbfs(1.6), 5);
  });

  it('clears after the hold window', () => {
    let h = ingestMeterFrame(EMPTY_RULE_HISTORY, frame({ 1: 1.2 }), [], T0);
    h = ingestMeterFrame(h, frame({}), [], T0 + CLIP_HOLD_MS + 1);
    expect(h.clipPeak).toEqual({});
    expect(ruleIssues(h, T0 + CLIP_HOLD_MS + 1)).toEqual([]);
  });

  it('expires a held clip even when no further frames arrive', () => {
    const h = ingestMeterFrame(EMPTY_RULE_HISTORY, frame({ 3: 1.2 }), [], T0);
    expect(ruleIssues(h, T0 + CLIP_HOLD_MS + 1)).toEqual([]);
  });

  it('starts a fresh peak when a new clip begins after the hold window', () => {
    let h = ingestMeterFrame(EMPTY_RULE_HISTORY, frame({ 1: 3 }), [], T0);
    h = ingestMeterFrame(h, frame({ 1: 1.1 }), [], T0 + CLIP_HOLD_MS + 1);
    expect(h.clipPeak[1]).toBe(1.1);
  });
});

describe('over-compression rule on synthetic GR dB frames', () => {
  const heavy = (db: number) => [null, db, null, null];

  it('raises a Check card only after GR stays over the threshold for the sustain window', () => {
    let h = ingestMeterFrame(EMPTY_RULE_HISTORY, frame({}), heavy(OVER_COMP_GR_DB_THRESHOLD + 2), T0);
    expect(ruleIssues(h, T0)).toEqual([]);
    h = ingestMeterFrame(h, frame({}), heavy(OVER_COMP_GR_DB_THRESHOLD + 4), T0 + OVER_COMP_SUSTAIN_MS);
    const issues = ruleIssues(h, T0 + OVER_COMP_SUSTAIN_MS);
    expect(issues).toEqual([
      {
        key: 'over-compression:2',
        kind: 'over-compression',
        channel: 2,
        severity: 'check',
        magnitude: OVER_COMP_GR_DB_THRESHOLD + 4,
        diagnosis: 'Compressor is holding heavy gain reduction',
      },
    ]);
  });

  it('resets the sustain clock when GR dips under the threshold', () => {
    let h = ingestMeterFrame(EMPTY_RULE_HISTORY, frame({}), heavy(20), T0);
    h = ingestMeterFrame(h, frame({}), heavy(2), T0 + 1000);
    h = ingestMeterFrame(h, frame({}), heavy(20), T0 + 2000);
    expect(h.overCompSince[2]).toBe(T0 + 2000);
    expect(ruleIssues(h, T0 + OVER_COMP_SUSTAIN_MS + 1000)).toEqual([]);
  });
});

describe('over-compression replay on synthetic meter frames (not a desk capture)', () => {
  const REPLAY_CHANNEL = 2;
  const REPLAY_STEP_MS = 250;
  const HEAVY_GR_DB = OVER_COMP_GR_DB_THRESHOLD + 2;
  const LIGHT_GR_DB = OVER_COMP_GR_DB_THRESHOLD - 2;
  const REPLAY_MS = OVER_COMP_SUSTAIN_MS * 2;
  const DB_PER_AMPLITUDE_DECADE = 20;

  function rawForGrDb(db: number, hypothesis: (typeof GR_DIRECTION_HYPOTHESES)[number]): number {
    const gain = 10 ** (-db / DB_PER_AMPLITUDE_DECADE);
    return hypothesis === 'zero-is-full-reduction' ? gain : 1 - gain;
  }

  function syntheticGrFrames(db: number, hypothesis: (typeof GR_DIRECTION_HYPOTHESES)[number]): Array<{ t: number; band: number[] }> {
    const idle = rawForGrDb(0, hypothesis);
    return Array.from({ length: REPLAY_MS / REPLAY_STEP_MS + 1 }, (_, i) => ({
      t: T0 + i * REPLAY_STEP_MS,
      band: Array.from({ length: 4 }, (_, c) => (c + 1 === REPLAY_CHANNEL ? rawForGrDb(db, hypothesis) : idle)),
    }));
  }

  function overCompOverTime(
    frames: Array<{ t: number; band: number[] }>,
    decode: (band: number[]) => Array<number | null>
  ): Array<{ t: number; issues: ReturnType<typeof ruleIssues> }> {
    let h = EMPTY_RULE_HISTORY;
    return frames.map(({ t, band }) => {
      h = ingestMeterFrame(h, frame({}), decode(band), t);
      return { t, issues: ruleIssues(h, t).filter((i) => i.kind === 'over-compression') };
    });
  }

  it.each(GR_DIRECTION_HYPOTHESES)('under the test-supplied %s hypothesis, fires a Check only once GR has held at or over the threshold for the sustain window', (hypothesis) => {
    const timeline = overCompOverTime(syntheticGrFrames(HEAVY_GR_DB, hypothesis), (band) => band.map((v) => decodeGrDb(v, hypothesis)));
    const before = timeline.filter(({ t }) => t - T0 < OVER_COMP_SUSTAIN_MS);
    const after = timeline.filter(({ t }) => t - T0 >= OVER_COMP_SUSTAIN_MS);
    expect(before.length).toBeGreaterThan(0);
    expect(before.every(({ issues }) => issues.length === 0)).toBe(true);
    expect(after.length).toBeGreaterThan(0);
    for (const { issues } of after) {
      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({ key: `over-compression:${REPLAY_CHANNEL}`, channel: REPLAY_CHANNEL, severity: 'check' });
      expect(issues[0].magnitude).toBeCloseTo(HEAVY_GR_DB, 9);
    }
  });

  it.each(GR_DIRECTION_HYPOTHESES)('under the test-supplied %s hypothesis, stays quiet when GR holds under the threshold', (hypothesis) => {
    const timeline = overCompOverTime(syntheticGrFrames(LIGHT_GR_DB, hypothesis), (band) => band.map((v) => decodeGrDb(v, hypothesis)));
    expect(timeline.every(({ issues }) => issues.length === 0)).toBe(true);
  });

  it('decoded under the wrong hypothesis, the same heavy frames do not fire', () => {
    const timeline = overCompOverTime(syntheticGrFrames(HEAVY_GR_DB, 'zero-is-full-reduction'), (band) =>
      band.map((v) => decodeGrDb(v, 'one-is-full-reduction'))
    );
    expect(timeline.every(({ issues }) => issues.length === 0)).toBe(true);
  });

  it.each(GR_DIRECTION_HYPOTHESES)('through the production grDbFromMeters, the same %s frames never fire', (hypothesis) => {
    const timeline = overCompOverTime(syntheticGrFrames(HEAVY_GR_DB, hypothesis), grDbFromMeters);
    expect(timeline.every(({ issues }) => issues.length === 0)).toBe(true);
  });
});

describe('trackActive', () => {
  it('stamps first-seen time, keeps it while active, and forgets it once resolved', () => {
    const clip = ruleIssues(ingestMeterFrame(EMPTY_RULE_HISTORY, frame({ 1: 1.2 }), [], T0), T0);
    const first = trackActive(EMPTY_RULE_HISTORY, clip, T0);
    expect(first.issues[0].activeSince).toBe(T0);
    const second = trackActive(first.history, clip, T0 + 5000);
    expect(second.issues[0].activeSince).toBe(T0);
    const cleared = trackActive(second.history, [], T0 + 6000);
    expect(cleared.history.activeSince).toEqual({});
  });
});
