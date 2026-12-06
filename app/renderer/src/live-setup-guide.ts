// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// First-time live setup walkthrough (#1898). A volunteer who opens Analyze
// live and has no grade yet sees four short steps in the results rail's live
// empty state: a room mic (or a mic aimed at the speakers), the laptop mic as
// a fallback, a connection from the board, then what the live grades mean.
// The empty state itself is the "first time" moment, so there is no first-run
// flag. The walkthrough yields once a usable signal is present: a live grade
// whose level is at or above USABLE_SIGNAL_FLOOR_DBFS. Analyze auto-listens on
// launch and grades every analysis window, near silence included, so "a grade
// exists" alone would hide the walkthrough within one window of opening even
// when the mic hears nothing. Below the floor it stays under the grade.
//
// Pure step data and navigation only. LiveSetupGuide.tsx renders it and
// holds the current step in local state; AnalyzeResultsPanel.tsx decides
// where it shows via showsLiveSetupGuide. The device wording follows the
// Settings measurement-source hints (measurement-source-hints.ts): a board
// feed reflects the mix, a built in mic is good for rough trends.

import type { AnalyzeResultsView } from './analyze-results';
import type { AnalyzeMode } from './analyze-entry';

export type LiveSetupStepId = 'room-mic' | 'laptop-mic' | 'board' | 'grades';

export interface LiveSetupStep {
  id: LiveSetupStepId;
  title: string;
  body: string;
}

export const LIVE_SETUP_STEPS: readonly LiveSetupStep[] = [
  {
    id: 'room-mic',
    title: 'Use a room mic',
    body: 'Put a mic where the congregation sits, or aim one at the main speakers. Plug it into this computer and choose it as the Measurement Input in Settings ▸ Audio.',
  },
  {
    id: 'laptop-mic',
    title: 'No room mic? Use this laptop',
    body: 'Set the laptop out in the room or near the speakers. Its built in mic is fine for rough trends. When no other mic is chosen, Sound Buddy listens to this computer\u2019s default input, which is usually that mic.',
  },
  {
    id: 'board',
    title: 'Or connect from the board',
    body: 'Run a USB or audio cable from the board to this computer and choose it as the Measurement Input in Settings ▸ Audio. A board feed shows the mix you send out, not how the room sounds.',
  },
  {
    id: 'grades',
    title: 'What the live grades mean',
    body: 'A letter grade shows up here a few seconds after sound comes in. It checks level, peaks, and tonal balance against the Ideal curve picked at the top. A means on target and lower letters mean more to fix. It moves as the room changes, and the tips under it say what to try first.',
  },
];

export const FIRST_LIVE_SETUP_STEP = 0;
const LAST_STEP = LIVE_SETUP_STEPS.length - 1;

function clampStep(index: number): number {
  return Math.min(LAST_STEP, Math.max(FIRST_LIVE_SETUP_STEP, index));
}

export function nextLiveSetupStep(index: number): number {
  return clampStep(index + 1);
}

export function prevLiveSetupStep(index: number): number {
  return clampStep(index - 1);
}

export interface LiveSetupStepView {
  index: number;
  step: LiveSetupStep;
  /** 1-based position, for "step N of M" progress. */
  position: number;
  total: number;
  canBack: boolean;
  canNext: boolean;
}

export function liveSetupStepView(index: number): LiveSetupStepView {
  const i = clampStep(index);
  return {
    index: i,
    step: LIVE_SETUP_STEPS[i],
    position: i + 1,
    total: LIVE_SETUP_STEPS.length,
    canBack: i > FIRST_LIVE_SETUP_STEP,
    canNext: i < LAST_STEP,
  };
}

// A live window RMS (dBFS) below this reads as near silence: the mic is
// muted, unplugged, or hears nothing. A laptop mic in a quiet room sits well
// under it, and any real speech or music in the room clears it.
export const USABLE_SIGNAL_FLOOR_DBFS = -60;

// Live mode only. The live empty state (listening, no grade yet) always shows
// it; a live grade hides it once its level clears the floor. Idle File mode,
// any File result, and a stored History summary never show it.
export function showsLiveSetupGuide(view: AnalyzeResultsView, mode: AnalyzeMode): boolean {
  if (mode !== 'live') return false;
  if (view.kind === 'empty') return view.state === 'listening';
  if (view.kind === 'noSignal') return true;
  if (view.kind === 'result') return !(view.source.rms >= USABLE_SIGNAL_FLOOR_DBFS);
  return false;
}
