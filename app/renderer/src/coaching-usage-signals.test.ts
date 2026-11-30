// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect } from 'vitest';
import {
  movedTowardTarget,
  coachingAdvanceSignals,
  coachingTriedSignal,
  type CoachingSnapshot,
} from './coaching-usage-signals';

const MIN_CHANGE_DB = 1;

function active(id: string, band: string, category = 'tonal') {
  return { id, band, category };
}

function state(overrides: Partial<CoachingSnapshot> = {}): CoachingSnapshot {
  return { active: null, outcome: null, snoozeUntil: null, ...overrides };
}

function outcome(overrides: Record<string, unknown> = {}) {
  return { id: 'low-end', band: 'bass', category: 'tonal', status: 'improved', beforeDb: 5, afterDb: 3, ...overrides };
}

describe('movedTowardTarget', () => {
  it('is true when the post-change error is at least the meaningful step below the pre-change error', () => {
    expect(movedTowardTarget(5, 3, MIN_CHANGE_DB)).toBe(true);
    expect(movedTowardTarget(5, 4, MIN_CHANGE_DB)).toBe(true);
  });

  it('is false when the error shrank by less than the meaningful step', () => {
    expect(movedTowardTarget(5, 4.5, MIN_CHANGE_DB)).toBe(false);
  });

  it('is false when the error grew', () => {
    expect(movedTowardTarget(3, 5, MIN_CHANGE_DB)).toBe(false);
  });

  it('tolerates float error right at the threshold', () => {
    // 0.7 - 0.4 === 0.29999999999999993 in binary floating point.
    expect(movedTowardTarget(0.7, 0.4, 0.3)).toBe(true);
  });

  it('is null when either reading is missing or not finite', () => {
    expect(movedTowardTarget(5, null, MIN_CHANGE_DB)).toBeNull();
    expect(movedTowardTarget(Number.NaN, 3, MIN_CHANGE_DB)).toBeNull();
    expect(movedTowardTarget(5, Number.POSITIVE_INFINITY, MIN_CHANGE_DB)).toBeNull();
  });
});

describe('coachingAdvanceSignals', () => {
  it('emits coaching_shown when a card becomes the shown suggestion', () => {
    const next = state({ active: active('low-end', 'bass') });
    expect(coachingAdvanceSignals(state(), next, 0, MIN_CHANGE_DB)).toEqual([
      { name: 'coaching_shown', props: { category: 'tonal', band: 'bass' } },
    ]);
  });

  it('emits coaching_shown with band broadband for a clipping card', () => {
    const next = state({ active: active('clip-risk', 'broadband', 'clipping') });
    expect(coachingAdvanceSignals(null, next, 0, MIN_CHANGE_DB)).toEqual([
      { name: 'coaching_shown', props: { category: 'clipping', band: 'broadband' } },
    ]);
  });

  it('does not re-emit while the same card stays shown', () => {
    const s = state({ active: active('low-end', 'bass') });
    expect(coachingAdvanceSignals(s, { ...s }, 0, MIN_CHANGE_DB)).toEqual([]);
  });

  it('emits again when a different card replaces the shown one', () => {
    const prev = state({ active: active('low-end', 'bass') });
    const next = state({ active: active('harshness', 'presence') });
    expect(coachingAdvanceSignals(prev, next, 0, MIN_CHANGE_DB)).toEqual([
      { name: 'coaching_shown', props: { category: 'tonal', band: 'presence' } },
    ]);
  });

  it('does not emit for an ordinary card hidden by a snooze', () => {
    const next = state({ active: active('low-end', 'bass'), snoozeUntil: 10_000 });
    expect(coachingAdvanceSignals(state(), next, 5_000, MIN_CHANGE_DB)).toEqual([]);
  });

  it('still emits for a clipping card while snoozed (clipping bypasses the snooze)', () => {
    const next = state({ active: active('clip-risk', 'broadband', 'clipping'), snoozeUntil: 10_000 });
    expect(coachingAdvanceSignals(state(), next, 5_000, MIN_CHANGE_DB)).toHaveLength(1);
  });

  it('skips a card with no usable band', () => {
    const next = state({ active: { id: 'x', category: 'tonal' } });
    expect(coachingAdvanceSignals(state(), next, 0, MIN_CHANGE_DB)).toEqual([]);
  });

  it('emits eq_moved_toward_target=true once when a tonal outcome lands closer to target', () => {
    const prev = state({ active: active('low-end', 'bass') });
    const next = { ...prev, outcome: outcome() };
    expect(coachingAdvanceSignals(prev, next, 0, MIN_CHANGE_DB)).toEqual([
      { name: 'eq_moved_toward_target', props: { band: 'bass', value: true } },
    ]);
    expect(coachingAdvanceSignals(next, { ...next }, 0, MIN_CHANGE_DB)).toEqual([]);
  });

  it('emits eq_moved_toward_target=false when the reading did not move closer', () => {
    const prev = state({ active: active('low-end', 'bass') });
    const next = { ...prev, outcome: outcome({ status: 'worsened', beforeDb: 3, afterDb: 5 }) };
    expect(coachingAdvanceSignals(prev, next, 0, MIN_CHANGE_DB)).toEqual([
      { name: 'eq_moved_toward_target', props: { band: 'bass', value: false } },
    ]);
  });

  it('emits nothing for an inconclusive outcome (no usable before/after)', () => {
    const prev = state({ active: active('low-end', 'bass') });
    const next = { ...prev, outcome: outcome({ status: 'inconclusive', afterDb: null }) };
    expect(coachingAdvanceSignals(prev, next, 0, MIN_CHANGE_DB)).toEqual([]);
  });

  it('emits nothing for a clipping outcome (not an EQ move)', () => {
    const prev = state({ active: active('clip-risk', 'broadband', 'clipping') });
    const next = { ...prev, outcome: outcome({ id: 'clip-risk', band: 'broadband', category: 'clipping' }) };
    expect(coachingAdvanceSignals(prev, next, 0, MIN_CHANGE_DB)).toEqual([]);
  });

  it('treats a null or garbage next state as nothing to report', () => {
    expect(coachingAdvanceSignals(state(), null, 0, MIN_CHANGE_DB)).toEqual([]);
    expect(coachingAdvanceSignals(state(), 'x', 0, MIN_CHANGE_DB)).toEqual([]);
  });
});

describe('coachingTriedSignal', () => {
  it('emits eq_change from coaching for the active tonal card', () => {
    expect(coachingTriedSignal(state({ active: active('harshness', 'high_mid') }))).toEqual({
      name: 'eq_change',
      props: { band: 'high_mid', source: 'coaching' },
    });
  });

  it('emits nothing for a clipping card (a gain move, not an EQ change)', () => {
    expect(coachingTriedSignal(state({ active: active('clip-risk', 'broadband', 'clipping') }))).toBeNull();
  });

  it('emits nothing with no active card, or one without an EQ band', () => {
    expect(coachingTriedSignal(state())).toBeNull();
    expect(coachingTriedSignal(null)).toBeNull();
    expect(coachingTriedSignal(state({ active: active('x', 'broadband') }))).toBeNull();
  });
});
