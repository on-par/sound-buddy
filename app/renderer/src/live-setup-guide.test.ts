// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect } from 'vitest';
import {
  FIRST_LIVE_SETUP_STEP,
  LIVE_SETUP_STEPS,
  USABLE_SIGNAL_FLOOR_DBFS,
  liveSetupStepView,
  nextLiveSetupStep,
  prevLiveSetupStep,
  showsLiveSetupGuide,
} from './live-setup-guide';
import type { AnalyzeResultsView } from './analyze-results';
import type { ReportCardSource } from './report-card';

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
    const view = liveSetupStepView(FIRST_LIVE_SETUP_STEP);
    expect(view.step).toBe(LIVE_SETUP_STEPS[0]);
    expect(view.position).toBe(1);
    expect(view.total).toBe(LIVE_SETUP_STEPS.length);
    expect(view.canBack).toBe(false);
    expect(view.canNext).toBe(true);
  });

  it('middle step: can go both ways', () => {
    const view = liveSetupStepView(1);
    expect(view.step).toBe(LIVE_SETUP_STEPS[1]);
    expect(view.position).toBe(2);
    expect(view.canBack).toBe(true);
    expect(view.canNext).toBe(true);
  });

  it('last step: can go back but not forward', () => {
    const last = LIVE_SETUP_STEPS.length - 1;
    const view = liveSetupStepView(last);
    expect(view.step).toBe(LIVE_SETUP_STEPS[last]);
    expect(view.position).toBe(LIVE_SETUP_STEPS.length);
    expect(view.canBack).toBe(true);
    expect(view.canNext).toBe(false);
  });

  it('clamps an out of range index onto the nearest real step', () => {
    expect(liveSetupStepView(-3).step).toBe(LIVE_SETUP_STEPS[0]);
    expect(liveSetupStepView(99).step).toBe(LIVE_SETUP_STEPS[LIVE_SETUP_STEPS.length - 1]);
  });
});

function liveResult(rms: number): AnalyzeResultsView {
  const source: ReportCardSource = {
    filename: 'live', rms, peak: rms + 12, dynamicRange: null, clipping: false, centroid: 1000,
    bands: { subBass: -40, bass: -34, lowMid: -28, mid: -24, highMid: -32, presence: -44, brilliance: -60 },
  };
  return {
    kind: 'result',
    source,
    grade: { letter: 'B', score: 82, recType: { type: 'full-mix', label: 'x', note: 'x', tone: 'info' }, recommendations: [], gradingProfileLabel: 'x' },
  };
}

const ABOVE_FLOOR_DB = 20;

describe('showsLiveSetupGuide (#1898)', () => {
  it('shows while listening live with no grade yet (the live empty state)', () => {
    expect(showsLiveSetupGuide({ kind: 'empty', state: 'listening' }, 'live')).toBe(true);
  });

  it('stays hidden on the idle File empty state', () => {
    expect(showsLiveSetupGuide({ kind: 'empty', state: 'idle' }, 'file')).toBe(false);
  });

  it('yields once a live grade arrives from a usable signal', () => {
    expect(showsLiveSetupGuide(liveResult(USABLE_SIGNAL_FLOOR_DBFS + ABOVE_FLOOR_DB), 'live')).toBe(false);
  });

  it('treats a level exactly at the floor as usable', () => {
    expect(showsLiveSetupGuide(liveResult(USABLE_SIGNAL_FLOOR_DBFS), 'live')).toBe(false);
  });

  it('keeps showing while the live grade comes from a signal below the floor (near silence is not usable)', () => {
    expect(showsLiveSetupGuide(liveResult(USABLE_SIGNAL_FLOOR_DBFS - ABOVE_FLOOR_DB), 'live')).toBe(true);
  });

  it('keeps showing when the live level is not a finite reading', () => {
    expect(showsLiveSetupGuide(liveResult(Number.NEGATIVE_INFINITY), 'live')).toBe(true);
    expect(showsLiveSetupGuide(liveResult(Number.NaN), 'live')).toBe(true);
  });

  it('keeps showing over the live No signal view, and never in File mode', () => {
    expect(showsLiveSetupGuide({ kind: 'noSignal' }, 'live')).toBe(true);
    expect(showsLiveSetupGuide({ kind: 'noSignal' }, 'file')).toBe(false);
  });

  it('never shows in File mode, even over a quiet result', () => {
    expect(showsLiveSetupGuide(liveResult(USABLE_SIGNAL_FLOOR_DBFS - ABOVE_FLOOR_DB), 'file')).toBe(false);
  });

  it('stays hidden behind a stored History summary', () => {
    const view: AnalyzeResultsView = {
      kind: 'history',
      summary: { date: '2026-08-01T12:00:00Z', sourceFilename: 'a.wav', gradeLetter: 'A', score: 96, recordingType: 'Full Mix', topFixes: [], note: '', gradingProfileLabel: 'x' },
    };
    expect(showsLiveSetupGuide(view, 'file')).toBe(false);
    expect(showsLiveSetupGuide(view, 'live')).toBe(false);
  });
});
