// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// First-time live setup walkthrough (#1898). A volunteer who opens Analyze
// live and has no grade yet sees four short steps in the results rail's live
// empty state: a room mic (or a mic aimed at the speakers), the laptop mic as
// a fallback, a connection from the board, then what the live grades mean.
// The empty state itself is the "first time" moment, so there is no first-run
// flag: the walkthrough yields as soon as a live grade replaces the empty
// state, and comes back whenever live listening has no grade again.
//
// Pure step data and navigation only. LiveSetupGuide.tsx renders it and
// holds the current step in local state; AnalyzeResultsPanel.tsx decides
// where it shows via showsLiveSetupGuide. The device wording follows the
// Settings measurement-source hints (measurement-source-hints.ts): a board
// feed reflects the mix, a built in mic is good for rough trends.

import type { AnalyzeResultsView } from './analyze-results';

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
    body: 'Put a mic where the congregation sits, or aim one at the main speakers. Plug it into this computer and pick it in Settings ▸ Audio.',
  },
  {
    id: 'laptop-mic',
    title: 'No room mic? Use this laptop',
    body: 'Set the laptop out in the room or near the speakers. Its built in mic is fine for rough trends, and Sound Buddy uses it when no other mic is picked.',
  },
  {
    id: 'board',
    title: 'Or connect from the board',
    body: 'Run a USB or audio cable from the board to this computer and pick it in Settings ▸ Audio. A board feed shows the mix you send out, not how the room sounds.',
  },
  {
    id: 'grades',
    title: 'What the live grades mean',
    body: 'A letter grade shows up here a few seconds after sound comes in. It compares what the mic hears to the Ideal curve picked at the top, so A is close and lower letters are further off. It moves as the room changes, and the tips under it say what to try first.',
  },
];

const FIRST_STEP = 0;
const LAST_STEP = LIVE_SETUP_STEPS.length - 1;

function clampStep(index: number): number {
  return Math.min(LAST_STEP, Math.max(FIRST_STEP, index));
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
  number: number;
  total: number;
  canBack: boolean;
  canNext: boolean;
}

export function liveSetupStepView(index: number): LiveSetupStepView {
  const i = clampStep(index);
  return {
    index: i,
    step: LIVE_SETUP_STEPS[i],
    number: i + 1,
    total: LIVE_SETUP_STEPS.length,
    canBack: i > FIRST_STEP,
    canNext: i < LAST_STEP,
  };
}

// Live listening with no grade yet is the live empty state. Idle File mode,
// a live or file grade, and a stored History summary never show it.
export function showsLiveSetupGuide(view: Pick<AnalyzeResultsView, 'kind'> & { state?: string }): boolean {
  return view.kind === 'empty' && view.state === 'listening';
}
