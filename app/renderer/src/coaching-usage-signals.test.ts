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

/** Visible coaching with the last-emitted id taken from the previous state's active card. */
function signalsFor(prev: unknown, next: unknown, now: number) {
  const prevId = (prev as CoachingSnapshot | null)?.active?.id;
  return coachingAdvanceSignals(prev, next, now, MIN_CHANGE_DB, {
    visible: true,
    lastShownId: typeof prevId === 'string' ? prevId : null,
  }).signals;
}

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
    expect(signalsFor(state(), next, 0)).toEqual([
      { name: 'coaching_shown', props: { category: 'tonal', band: 'bass' } },
    ]);
  });

  it('emits coaching_shown with band broadband for a clipping card', () => {
    const next = state({ active: active('clip-risk', 'broadband', 'clipping') });
    expect(signalsFor(null, next, 0)).toEqual([
      { name: 'coaching_shown', props: { category: 'clipping', band: 'broadband' } },
    ]);
  });

  it('does not re-emit while the same card stays shown', () => {
    const s = state({ active: active('low-end', 'bass') });
    expect(signalsFor(s, { ...s }, 0)).toEqual([]);
  });

  it('emits again when a different card replaces the shown one', () => {
    const prev = state({ active: active('low-end', 'bass') });
    const next = state({ active: active('harshness', 'presence') });
    expect(signalsFor(prev, next, 0)).toEqual([
      { name: 'coaching_shown', props: { category: 'tonal', band: 'presence' } },
    ]);
  });

  it('does not emit for an ordinary card hidden by a snooze', () => {
    const next = state({ active: active('low-end', 'bass'), snoozeUntil: 10_000 });
    expect(signalsFor(state(), next, 5_000)).toEqual([]);
  });

  it('still emits for a clipping card while snoozed (clipping bypasses the snooze)', () => {
    const next = state({ active: active('clip-risk', 'broadband', 'clipping'), snoozeUntil: 10_000 });
    expect(signalsFor(state(), next, 5_000)).toHaveLength(1);
  });

  it('skips a card with no usable band', () => {
    const next = state({ active: { id: 'x', category: 'tonal' } });
    expect(signalsFor(state(), next, 0)).toEqual([]);
  });

  it('emits eq_moved_toward_target=true once when a tonal outcome lands closer to target', () => {
    const prev = state({ active: active('low-end', 'bass') });
    const next = { ...prev, outcome: outcome() };
    expect(signalsFor(prev, next, 0)).toEqual([
      { name: 'eq_moved_toward_target', props: { band: 'bass', value: true } },
    ]);
    expect(signalsFor(next, { ...next }, 0)).toEqual([]);
  });

  it('emits eq_moved_toward_target=false when the reading did not move closer', () => {
    const prev = state({ active: active('low-end', 'bass') });
    const next = { ...prev, outcome: outcome({ status: 'worsened', beforeDb: 3, afterDb: 5 }) };
    expect(signalsFor(prev, next, 0)).toEqual([
      { name: 'eq_moved_toward_target', props: { band: 'bass', value: false } },
    ]);
  });

  it('emits nothing for an inconclusive outcome (no usable before/after)', () => {
    const prev = state({ active: active('low-end', 'bass') });
    const next = { ...prev, outcome: outcome({ status: 'inconclusive', afterDb: null }) };
    expect(signalsFor(prev, next, 0)).toEqual([]);
  });

  it('emits nothing for a clipping outcome (not an EQ move)', () => {
    const prev = state({ active: active('clip-risk', 'broadband', 'clipping') });
    const next = { ...prev, outcome: outcome({ id: 'clip-risk', band: 'broadband', category: 'clipping' }) };
    expect(signalsFor(prev, next, 0)).toEqual([]);
  });

  it('never emits coaching_shown while coaching is not visible (Labs toggle off), and reports no shown id', () => {
    const next = state({ active: active('low-end', 'bass') });
    expect(coachingAdvanceSignals(state(), next, 0, MIN_CHANGE_DB, { visible: false, lastShownId: null })).toEqual({
      signals: [],
      shownId: null,
    });
  });

  it('emits once when an already-active card becomes visible, then not again for the same card', () => {
    const s = state({ active: active('low-end', 'bass') });
    const first = coachingAdvanceSignals(s, s, 0, MIN_CHANGE_DB, { visible: true, lastShownId: null });
    expect(first.signals).toHaveLength(1);
    expect(first.shownId).toBe('low-end');
    const again = coachingAdvanceSignals(s, s, 0, MIN_CHANGE_DB, { visible: true, lastShownId: first.shownId });
    expect(again.signals).toEqual([]);
  });

  it('still reports an outcome while coaching is not visible (the engineer asked for it)', () => {
    const prev = state({ active: active('low-end', 'bass') });
    const next = { ...prev, outcome: outcome() };
    expect(coachingAdvanceSignals(prev, next, 0, MIN_CHANGE_DB, { visible: false, lastShownId: null }).signals).toEqual([
      { name: 'eq_moved_toward_target', props: { band: 'bass', value: true } },
    ]);
  });

  it('treats a null or garbage next state as nothing to report', () => {
    expect(signalsFor(state(), null, 0)).toEqual([]);
    expect(signalsFor(state(), 'x', 0)).toEqual([]);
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
