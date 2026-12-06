// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Pure fold for Analyze's live-listening room-mic EQ view (#1469, lc-06):
// resolves {listening, analyzeStage, appMode, secondary, override} into what
// AnalyzeLiveEqPanel.tsx renders. `listening` (analyzeEntryStore) is the
// explicit gate for the room curve itself — never inferred from
// secondary.status === 'active', which is also true for a Settings-started
// room mic during a Session capture (measurement-device-state.ts). A 'room'
// view is reachable ONLY from status 'active', so a DISCONNECTED (or
// blocked/starting/off) secondary source always falls through to 'notice'
// instead of rendering the last override it ever had — AC3 (no frozen curve
// once disconnected) is structural, not conventional.
//
// #1487 widens visibility (not the room curve itself) to `analyzeStage` —
// the Analyze stage stays open after a file-derived result replaces a
// stopped listen, so AnalyzeResultsPanel keeps rendering instead of the
// whole stage vanishing. `analyzeStage` can never reach the 'room' branch on
// its own (that still requires `listening`), so File mode is what a
// stage-only visit gets (#1522 — a File-mode dropzone, replacing the old
// idle notice).
//
// #1604: visibility is gated positively on `appMode === 'analyze'` — the
// Analyze stage itself — rather than an `appMode !== 'live'` blacklist. The
// island is visible only on the Analyze stage; Session ('live') and every
// other workspace hide it, even while `listening` survives a tab switch.

import { secondaryStatusHTML, type SecondaryMeasurementState, type SecondaryMeasurementStatus } from './measurement-device-state';
import type { EqPaneRoomOverride } from './live-capture-panel';

export interface AnalyzeLiveEqInput {
  listening: boolean;
  analyzeStage: boolean;
  appMode: string;
  secondary: SecondaryMeasurementState;
  override: EqPaneRoomOverride | null;
}

export type AnalyzeLiveEqView =
  | { kind: 'hidden' }
  | { kind: 'notice'; text: string }
  | { kind: 'room'; override: EqPaneRoomOverride }
  | { kind: 'file' };

// #1604: 'analyze' is a named constant, not a magic string — this island
// belongs to the Analyze stage.
const ANALYZE_APP_MODE = 'analyze';

// #1604: visibility is keyed positively on appMode === 'analyze' — the
// Analyze stage — rather than an appMode !== 'live' blacklist. Session
// ('live') and every other workspace (console, reportcard, ...) hide the
// island, even if `listening` survives a tab switch (exitAnalyze never
// touches it — see analyzeEntryStore.ts). This also keeps this island and
// LiveEqPane's docked Session pane never both visible at once (AC2).
export function analyzeLiveEqView(input: AnalyzeLiveEqInput): AnalyzeLiveEqView {
  if (input.appMode !== ANALYZE_APP_MODE || (!input.listening && !input.analyzeStage)) return { kind: 'hidden' };
  if (!input.listening) return { kind: 'file' };
  if (input.secondary.status === 'active' && input.override) {
    return { kind: 'room', override: input.override };
  }
  return { kind: 'notice', text: secondaryStatusHTML(input.secondary) };
}

// The Input level control (InputLevelControl.tsx) shows while Analyze listens
// live and the room stream is running, including before its first reading, so
// a remembered trim reaches the stream as soon as listening starts.
export function analyzeInputLevelVisible(view: AnalyzeLiveEqView, secondaryStatus: SecondaryMeasurementStatus): boolean {
  return (view.kind === 'room' || view.kind === 'notice') && secondaryStatus === 'active';
}
