// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect } from 'vitest';
import {
  LIVE_SETUP_STEPS,
  liveSetupStepView,
  nextLiveSetupStep,
  prevLiveSetupStep,
  showsLiveSetupGuide,
} from './live-setup-guide';

describe('LIVE_SETUP_STEPS (#1898)', () => {
  it('covers a room mic, the laptop mic, a board connection, then the live grades, in that order', () => {
    expect(LIVE_SETUP_STEPS.map((s) => s.id)).toEqual(['room-mic', 'laptop-mic', 'board', 'grades']);
  });

  it('gives every step a title and a body', () => {
    for (const step of LIVE_SETUP_STEPS) {
      expect(step.title.trim().length).toBeGreaterThan(0);
      expect(step.body.trim().length).toBeGreaterThan(0);
    }
  });

  it('keeps every user facing string free of dashes and the word agent', () => {
    for (const step of LIVE_SETUP_STEPS) {
      for (const text of [step.title, step.body]) {
        expect(text).not.toMatch(/[‒-―-]/);
        expect(text).not.toMatch(/\bagent\b/i);
      }
    }
  });
});

describe('nextLiveSetupStep / prevLiveSetupStep (#1898)', () => {
  const last = LIVE_SETUP_STEPS.length - 1;

  it('moves forward one step at a time and stops on the last step', () => {
    expect(nextLiveSetupStep(0)).toBe(1);
    expect(nextLiveSetupStep(last - 1)).toBe(last);
    expect(nextLiveSetupStep(last)).toBe(last);
  });

  it('moves back one step at a time and stops on the first step', () => {
    expect(prevLiveSetupStep(last)).toBe(last - 1);
    expect(prevLiveSetupStep(1)).toBe(0);
    expect(prevLiveSetupStep(0)).toBe(0);
  });
});

describe('liveSetupStepView (#1898)', () => {
  it('first step: shows step 1 of the total, can go forward but not back', () => {
    const view = liveSetupStepView(0);
    expect(view.step).toBe(LIVE_SETUP_STEPS[0]);
    expect(view.number).toBe(1);
    expect(view.total).toBe(LIVE_SETUP_STEPS.length);
    expect(view.canBack).toBe(false);
    expect(view.canNext).toBe(true);
  });

  it('middle step: can go both ways', () => {
    const view = liveSetupStepView(1);
    expect(view.step).toBe(LIVE_SETUP_STEPS[1]);
    expect(view.number).toBe(2);
    expect(view.canBack).toBe(true);
    expect(view.canNext).toBe(true);
  });

  it('last step: can go back but not forward', () => {
    const last = LIVE_SETUP_STEPS.length - 1;
    const view = liveSetupStepView(last);
    expect(view.step).toBe(LIVE_SETUP_STEPS[last]);
    expect(view.number).toBe(LIVE_SETUP_STEPS.length);
    expect(view.canBack).toBe(true);
    expect(view.canNext).toBe(false);
  });

  it('clamps an out of range index onto the nearest real step', () => {
    expect(liveSetupStepView(-3).step).toBe(LIVE_SETUP_STEPS[0]);
    expect(liveSetupStepView(99).step).toBe(LIVE_SETUP_STEPS[LIVE_SETUP_STEPS.length - 1]);
  });
});

describe('showsLiveSetupGuide (#1898)', () => {
  it('shows while listening live with no grade yet (the live empty state)', () => {
    expect(showsLiveSetupGuide({ kind: 'empty', state: 'listening' })).toBe(true);
  });

  it('stays hidden on the idle File empty state', () => {
    expect(showsLiveSetupGuide({ kind: 'empty', state: 'idle' })).toBe(false);
  });

  it('yields once a live grade arrives', () => {
    expect(showsLiveSetupGuide({ kind: 'result' })).toBe(false);
  });

  it('stays hidden behind a stored History summary', () => {
    expect(showsLiveSetupGuide({ kind: 'history' })).toBe(false);
  });
});
