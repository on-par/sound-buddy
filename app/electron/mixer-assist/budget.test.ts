// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect } from 'vitest';
import {
  ANOMALY_COOLDOWN_MS,
  ANOMALY_WINDOW_MS,
  CHECK_RESERVED_CALLS,
  MAX_ANOMALY_CALLS_PER_WINDOW,
  EMPTY_BUDGET,
  anomalyKey,
  beginCall,
  decideCall,
  endCall,
  refundCall,
  type BudgetRequest,
} from './budget';
import { MIXER_ASSIST_CHECK_KINDS, type MixerAssistIssueContext } from '../ipc/api';

const MIN = 60_000;
const T0 = 1_000_000;

function anomaly(channel: number | null, over: Partial<Extract<BudgetRequest, { trigger: 'anomaly' }>> = {}): BudgetRequest {
  return { trigger: 'anomaly', kind: 'clipping', channel, severity: 'issue', sermonQuiet: false, ...over };
}

const QUESTION: BudgetRequest = { trigger: 'question' };

describe('budget', () => {
  it('pins the limits: 10-minute cooldown, 6 per rolling hour', () => {
    expect([ANOMALY_COOLDOWN_MS, ANOMALY_WINDOW_MS, MAX_ANOMALY_CALLS_PER_WINDOW]).toEqual([10 * MIN, 60 * MIN, 6]);
  });

  it('runs a newly visible Issue card when idle', () => {
    expect(decideCall(EMPTY_BUDGET, anomaly(2), T0)).toEqual({ run: true, preempt: null });
  });

  it('never runs an anomaly call for a Check or Info card', () => {
    expect(decideCall(EMPTY_BUDGET, anomaly(2, { severity: 'check' }), T0)).toEqual({ run: false, reason: 'not-issue' });
    expect(decideCall(EMPTY_BUDGET, anomaly(2, { severity: 'info' }), T0)).toEqual({ run: false, reason: 'not-issue' });
  });

  it('during Sermon Quiet only feedback-risk may trigger an anomaly call', () => {
    expect(decideCall(EMPTY_BUDGET, anomaly(2, { sermonQuiet: true }), T0)).toEqual({ run: false, reason: 'sermon-quiet' });
    expect(decideCall(EMPTY_BUDGET, anomaly(null, { sermonQuiet: true, kind: 'feedback-risk' }), T0)).toEqual({ run: true, preempt: null });
  });

  it('holds a 10-minute cooldown per (channel, kind), independent of other channels and kinds', () => {
    const s = endCall(beginCall(EMPTY_BUDGET, anomaly(2), 1, T0), 1);
    expect(decideCall(s, anomaly(2), T0 + 10 * MIN - 1)).toEqual({ run: false, reason: 'cooldown' });
    expect(decideCall(s, anomaly(2), T0 + 10 * MIN)).toEqual({ run: true, preempt: null });
    expect(decideCall(s, anomaly(3), T0 + 1)).toEqual({ run: true, preempt: null });
    expect(decideCall(s, anomaly(2, { kind: 'over-compression' }), T0 + 1)).toEqual({ run: true, preempt: null });
  });

  it('allows at most 6 anomaly calls in any rolling hour', () => {
    let s = EMPTY_BUDGET;
    for (let i = 0; i < MAX_ANOMALY_CALLS_PER_WINDOW; i++) s = endCall(beginCall(s, anomaly(i + 1), i + 1, T0 + i * MIN), i + 1);
    expect(decideCall(s, anomaly(20), T0 + 30 * MIN)).toEqual({ run: false, reason: 'hourly-cap' });
    expect(decideCall(s, anomaly(20), T0 + 60 * MIN)).toEqual({ run: true, preempt: null });
    expect(beginCall(s, anomaly(20), 99, T0 + 61 * MIN).anomalyStarts).toHaveLength(MAX_ANOMALY_CALLS_PER_WINDOW - 1);
  });

  it('questions are never budgeted by cooldown or the hourly cap', () => {
    let s = EMPTY_BUDGET;
    for (let i = 0; i < MAX_ANOMALY_CALLS_PER_WINDOW; i++) s = endCall(beginCall(s, anomaly(i + 1), i + 1, T0), i + 1);
    expect(decideCall(s, QUESTION, T0 + 1)).toEqual({ run: true, preempt: null });
  });

  it('one call in flight: a question cancels an in-flight anomaly call, a second question is busy, an anomaly behind anything is busy', () => {
    const anomalyInFlight = beginCall(EMPTY_BUDGET, anomaly(2), 7, T0);
    expect(decideCall(anomalyInFlight, QUESTION, T0)).toEqual({ run: true, preempt: 7 });
    expect(decideCall(anomalyInFlight, anomaly(3), T0)).toEqual({ run: false, reason: 'busy' });
    const questionInFlight = beginCall(EMPTY_BUDGET, QUESTION, 8, T0);
    expect(decideCall(questionInFlight, QUESTION, T0)).toEqual({ run: false, reason: 'busy' });
    expect(decideCall(questionInFlight, anomaly(3), T0)).toEqual({ run: false, reason: 'busy' });
  });

  it('endCall clears only the matching call, so a preempted call ending late does not clear its successor', () => {
    const s = beginCall(beginCall(EMPTY_BUDGET, anomaly(2), 1, T0), QUESTION, 2, T0);
    expect(endCall(s, 1).inFlight).toEqual({ id: 2, trigger: 'question' });
    expect(endCall(s, 2).inFlight).toBeNull();
  });

  it('a question does not start a cooldown', () => {
    expect(beginCall(EMPTY_BUDGET, QUESTION, 1, T0).lastAnomalyAt).toEqual({});
  });

  it('keys cooldowns by kind and channel, with room-level issues under "room"', () => {
    expect(anomalyKey('clipping', 2)).toBe('clipping:2');
    expect(anomalyKey('feedback-risk', null)).toBe('feedback-risk:room');
  });
});

describe('refundCall', () => {
  it('gives back an anomaly spend: the cooldown key returns to its prior value and the hourly slot is freed', () => {
    const first = beginCall(EMPTY_BUDGET, anomaly(4), 1, T0);
    const settled = endCall(first, 1);
    const later = T0 + ANOMALY_COOLDOWN_MS;
    const spent = beginCall(settled, anomaly(4), 2, later);
    const refunded = refundCall(spent, settled, anomaly(4));
    expect(refunded.lastAnomalyAt).toEqual({ [anomalyKey('clipping', 4)]: T0 });
    expect(refunded.anomalyStarts).toEqual([T0]);
    expect(refunded.inFlight).toEqual({ id: 2, trigger: 'anomaly' });
  });

  it('drops a cooldown key that did not exist before the spend', () => {
    const spent = beginCall(EMPTY_BUDGET, anomaly(null), 1, T0);
    const refunded = refundCall(spent, EMPTY_BUDGET, anomaly(null));
    expect(refunded.lastAnomalyAt).toEqual({});
    expect(refunded.anomalyStarts).toEqual([]);
    expect(decideCall(endCall(refunded, 1), anomaly(null), T0 + 1)).toEqual({ run: true, preempt: null });
  });

  it('leaves a question untouched, since questions never spend', () => {
    const spent = beginCall(EMPTY_BUDGET, QUESTION, 1, T0);
    expect(refundCall(spent, EMPTY_BUDGET, QUESTION)).toBe(spent);
  });

  it('six refunded anomaly calls in an hour leave the hourly cap unspent', () => {
    let state = EMPTY_BUDGET;
    for (let i = 0; i < MAX_ANOMALY_CALLS_PER_WINDOW; i += 1) {
      const prior = state;
      state = endCall(refundCall(beginCall(prior, anomaly(i + 1), i + 1, T0 + i), prior, anomaly(i + 1)), i + 1);
    }
    expect(state).toEqual(EMPTY_BUDGET);
    expect(decideCall(state, anomaly(99), T0 + MAX_ANOMALY_CALLS_PER_WINDOW)).toEqual({ run: true, preempt: null });
  });
});

describe('budget with flag mixerAssistFeatures', () => {
  const KINDS: Array<MixerAssistIssueContext['kind']> = ['clipping', 'over-compression', 'feedback-risk', 'harsh'];
  const SEVERITIES: Array<MixerAssistIssueContext['severity']> = ['issue', 'check', 'info'];
  const check = (channel: number | null, kind: MixerAssistIssueContext['kind'] = 'over-compression', over: Partial<Extract<BudgetRequest, { trigger: 'anomaly' }>> = {}) =>
    anomaly(channel, { kind, severity: 'check', ...over });

  function spend(requests: BudgetRequest[], start = T0): ReturnType<typeof beginCall> {
    let s = EMPTY_BUDGET;
    requests.forEach((r, i) => (s = endCall(beginCall(s, r, i + 1, start + i * MIN), i + 1)));
    return s;
  }

  it('pins the shared Check allow-list and the reserve: only over-compression and harsh, 2 of 6 slots kept for Issues', () => {
    expect(MIXER_ASSIST_CHECK_KINDS).toEqual(['over-compression', 'harsh']);
    expect(CHECK_RESERVED_CALLS).toBe(2);
    expect(MAX_ANOMALY_CALLS_PER_WINDOW - CHECK_RESERVED_CALLS).toBe(4);
  });

  it('flag off: every decision is exactly what it was, and a Check is never narrated', () => {
    const states = [EMPTY_BUDGET, spend([anomaly(1), anomaly(2), anomaly(3), anomaly(4)]), spend([anomaly(9)])];
    for (const s of states) {
      for (const kind of KINDS) {
        for (const severity of SEVERITIES) {
          for (const sermonQuiet of [false, true]) {
            const r = anomaly(9, { kind, severity, sermonQuiet });
            expect(decideCall(s, r, T0 + 5 * MIN, false)).toEqual(decideCall(s, r, T0 + 5 * MIN));
          }
        }
      }
    }
    expect(decideCall(EMPTY_BUDGET, check(2), T0)).toEqual({ run: false, reason: 'not-issue' });
    expect(decideCall(EMPTY_BUDGET, check(2, 'harsh'), T0, false)).toEqual({ run: false, reason: 'not-issue' });
  });

  it('flag on: a Check card runs only for over-compression and harsh', () => {
    expect(decideCall(EMPTY_BUDGET, check(2), T0, true)).toEqual({ run: true, preempt: null });
    expect(decideCall(EMPTY_BUDGET, check(3, 'harsh'), T0, true)).toEqual({ run: true, preempt: null });
    expect(decideCall(EMPTY_BUDGET, check(null, 'harsh'), T0, true)).toEqual({ run: true, preempt: null });
  });

  it('flag on: Info never runs, and a clipping or feedback-risk Check never runs', () => {
    for (const kind of KINDS) expect(decideCall(EMPTY_BUDGET, anomaly(2, { kind, severity: 'info' }), T0, true)).toEqual({ run: false, reason: 'not-issue' });
    expect(decideCall(EMPTY_BUDGET, check(2, 'clipping'), T0, true)).toEqual({ run: false, reason: 'not-issue' });
    expect(decideCall(EMPTY_BUDGET, check(null, 'feedback-risk'), T0, true)).toEqual({ run: false, reason: 'not-issue' });
  });

  it('flag on: a narrated Check holds the same 10-minute cooldown per kind and channel', () => {
    const s = spend([check(2)]);
    expect(decideCall(s, check(2), T0 + 10 * MIN - 1, true)).toEqual({ run: false, reason: 'cooldown' });
    expect(decideCall(s, check(2), T0 + 10 * MIN, true)).toEqual({ run: true, preempt: null });
    expect(decideCall(s, check(2, 'harsh'), T0 + 1, true)).toEqual({ run: true, preempt: null });
    expect(decideCall(s, check(3), T0 + 1, true)).toEqual({ run: true, preempt: null });
  });

  it('flag on: Sermon Quiet holds a Check back, since neither kind is feedback-risk', () => {
    expect(decideCall(EMPTY_BUDGET, check(2, 'over-compression', { sermonQuiet: true }), T0, true)).toEqual({ run: false, reason: 'sermon-quiet' });
    expect(decideCall(EMPTY_BUDGET, check(null, 'harsh', { sermonQuiet: true }), T0, true)).toEqual({ run: false, reason: 'sermon-quiet' });
    expect(decideCall(EMPTY_BUDGET, anomaly(null, { kind: 'feedback-risk', sermonQuiet: true }), T0, true)).toEqual({ run: true, preempt: null });
  });

  it('flag on: a Check behind an in-flight call is busy, like any anomaly', () => {
    expect(decideCall(beginCall(EMPTY_BUDGET, QUESTION, 1, T0), check(2), T0, true)).toEqual({ run: false, reason: 'busy' });
  });

  it('flag on: Checks may not take the last 2 hourly slots, so an Issue still runs after 4 starts', () => {
    const fourChecks = spend([check(1), check(2), check(3), check(4)]);
    const at = T0 + 30 * MIN;
    expect(decideCall(fourChecks, check(5), at, true)).toEqual({ run: false, reason: 'hourly-cap' });
    expect(decideCall(fourChecks, check(5, 'harsh'), at, true)).toEqual({ run: false, reason: 'hourly-cap' });
    expect(decideCall(fourChecks, anomaly(5), at, true)).toEqual({ run: true, preempt: null });
    const fiveStarts = spend([check(1), check(2), check(3), check(4), anomaly(5)]);
    expect(decideCall(fiveStarts, anomaly(6), at, true)).toEqual({ run: true, preempt: null });
    const sixStarts = spend([check(1), check(2), check(3), check(4), anomaly(5), anomaly(6)]);
    expect(decideCall(sixStarts, anomaly(7), at, true)).toEqual({ run: false, reason: 'hourly-cap' });
  });

  it('flag on: three Issue starts leave room for exactly one more Check, and the window still caps Issues at 6', () => {
    const threeIssues = spend([anomaly(1), anomaly(2), anomaly(3)]);
    expect(decideCall(threeIssues, check(4), T0 + 10 * MIN, true)).toEqual({ run: true, preempt: null });
    const plusCheck = spend([anomaly(1), anomaly(2), anomaly(3), check(4)]);
    expect(decideCall(plusCheck, check(5), T0 + 10 * MIN, true)).toEqual({ run: false, reason: 'hourly-cap' });
  });

  it('flag on: starts older than the rolling hour free the reserve again for Checks', () => {
    const fourChecks = spend([check(1), check(2), check(3), check(4)]);
    expect(decideCall(fourChecks, check(5), T0 + 60 * MIN - 1, true)).toEqual({ run: false, reason: 'hourly-cap' });
    expect(decideCall(fourChecks, check(5), T0 + 60 * MIN, true)).toEqual({ run: true, preempt: null });
  });
});
