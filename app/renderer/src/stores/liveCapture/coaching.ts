// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Coaching: the focused input and the live-adjustments coaching state
// machine, plus its usage signals (liveCaptureStore slice).

import { useSettingsStore } from '../settingsStore';
import type { AppSettings } from '../../../../electron/ipc/api';
import { coachingAdvanceSignals, coachingTriedSignal, type UsageSignal } from '../../coaching-usage-signals';
import type { LiveEvent } from '../../live-capture-panel';
import {
  lapFocusView,
  lapObservationContext,
  liveWorkspaceViewState,
  type LiveWorkspaceViewState,
} from '../../live-workspace-view';
import type { LiveCaptureApi, LiveCaptureGet, LiveCaptureSet, LiveCaptureState } from './types';

// The engineer's disposition over the live-adjustments coaching card (#613,
// #614) — routed through window.liveAdjustmentsState's reducers by
// lapDispose (TD-001 slice 6g, #710).
export type LapAction = 'acknowledge' | 'tried' | 'snooze' | 'dismiss' | 'resume' | 'outcome-ack';

// The live-adjustments classic script (#522) — the coaching state machine and
// the panel/observation-context builders, read via a typed accessor the same
// way as the other pure helper scripts. lapDispose/advanceLapCoaching route
// every coaching write through this so the store stays the single owner of
// lapCoaching (TD-001 slice 6g, #710).
interface LiveAdjustmentsApi {
  createCoachingState(): unknown;
  acknowledgeCoaching(state: unknown): unknown;
  markTriedCoaching(state: unknown, now: number, context: unknown): unknown;
  snoozeCoaching(state: unknown, now: number): unknown;
  dismissCoaching(state: unknown, now: number): unknown;
  resumeCoaching(state: unknown): unknown;
  acknowledgeOutcome(state: unknown, now: number): unknown;
  advanceCoaching(prev: unknown, candidates: unknown[], now: number, context: unknown): unknown;
  allCoachingCandidates(windows: LiveEvent[], measurementSource: number | null, focusView: unknown): unknown[];
  /** The before/after step an "I tried this" outcome must clear to count as a move (dB). */
  MEANINGFUL_CHANGE_DB: number;
  /** Whether live coaching is surfaced at all (the Labs live-adjustments toggle). */
  isEnabled(settings: unknown): boolean;
}
function getLiveAdjustmentsState(): LiveAdjustmentsApi {
  return (window as unknown as { liveAdjustmentsState: LiveAdjustmentsApi }).liveAdjustmentsState;
}

export interface CoachingSlice {
  // Focused input for the per-input instrument-aware adjustment candidates
  // (#525) — ephemeral, per-session only, never persisted. Store-owned so the
  // React live-adjustments panel renders reactively from it (TD-001 slice 6g,
  // #710).
  focusedInputIndex: number | null;
  // Coaching stability state (#612) — advanced once per analysis window, never
  // per render. Store-owned so the React adjustments panel re-renders on
  // disposition clicks and window-tick advances instead of a bridged
  // syncLiveAdjustmentsPanel() call. Seeded as null; the boot script
  // (inline-app.js) calls resetLapCoaching() to establish the canonical fresh
  // state, mirroring the old module-var seed.
  lapCoaching: unknown;

  setFocusedInputIndex(idx: number | null): void;
  /** Applies one coaching disposition (acknowledge/tried/snooze/dismiss/
   *  resume/outcome-ack) through window.liveAdjustmentsState's reducers and
   *  writes the result to lapCoaching (#613, #614). markTriedCoaching receives
   *  lapObservationContext computed from current store state. */
  lapDispose(action: LapAction, now?: number): void;
  /** A fresh coaching state — the capture-start and report-card Clear reset
   *  (replaces window.liveCoaching.reset). */
  resetLapCoaching(): void;
  /** Advance the coaching state machine once for the current window tick —
   *  the window-tick branch of inline-app.js's onLiveEvent calls this instead
   *  of computing the advance itself (the candidate/context derivations now
   *  live in the pure live-workspace-view module). */
  advanceLapCoaching(): void;
}

// Builds the LiveWorkspaceViewState snapshot the pure live-workspace-view
// derivations take — routed through the one shared builder (#710
// shotgun-surgery fix) so this store's field list can't drift from
// LiveWorkspace.tsx/LiveCapturePanel.tsx/LiveEqPane.tsx's.
function liveCaptureViewSnapshot(state: LiveCaptureState): LiveWorkspaceViewState {
  return liveWorkspaceViewState(state, (useSettingsStore.getState().settings as AppSettings | null) ?? null);
}

// Maps a LapAction onto window.liveAdjustmentsState's reducers, feeding
// markTriedCoaching the observation context derived from the snapshot. Pure
// switch over the action — extracted so lapDispose itself stays a thin write.
function lapDisposeReducer(
  lap: LiveAdjustmentsApi,
  action: LapAction,
  lapCoaching: unknown,
  now: number,
  snapshot: LiveWorkspaceViewState,
): unknown {
  if (action === 'acknowledge') return lap.acknowledgeCoaching(lapCoaching);
  if (action === 'tried') return lap.markTriedCoaching(lapCoaching, now, lapObservationContext(snapshot));
  if (action === 'snooze') return lap.snoozeCoaching(lapCoaching, now);
  if (action === 'dismiss') return lap.dismissCoaching(lapCoaching, now);
  if (action === 'resume') return lap.resumeCoaching(lapCoaching);
  return lap.acknowledgeOutcome(lapCoaching, now);
}

// Fire-and-forget usage signals (v0.9.18). Main revalidates each one and
// applies the usageSignalEnabled opt-out; a bridge failure must never break
// live coaching, so rejections are swallowed here.
function recordUsageSignals(api: LiveCaptureApi, signals: UsageSignal[]): void {
  for (const signal of signals) {
    void api.recordUsageSignal(signal.name, signal.props).catch(() => {});
  }
}

export function createCoachingSlice(
  set: LiveCaptureSet,
  get: LiveCaptureGet,
  getApi: () => LiveCaptureApi,
): CoachingSlice {
  // The coaching card the last coaching_shown usage signal named (v0.9.18) —
  // closure state so a card is reported once per appearance, not per window.
  let lastCoachingShownId: string | null = null;
  return {
    focusedInputIndex: null,
    lapCoaching: null,

    // Focused-input selection (#525) — runtime, ephemeral; stored as given
    // like setMeasurementSource/setSelectedChannel (reindexing happens in
    // removeStrip).
    setFocusedInputIndex(idx) {
      set({ focusedInputIndex: idx });
    },

    lapDispose(action, now = Date.now()) {
      const s = get();
      const lap = getLiveAdjustmentsState();
      const next = lapDisposeReducer(lap, action, s.lapCoaching, now, liveCaptureViewSnapshot(s));
      set({ lapCoaching: next });
      const tried = action === 'tried' ? coachingTriedSignal(s.lapCoaching) : null;
      if (tried) recordUsageSignals(getApi(), [tried]);
    },

    resetLapCoaching() {
      lastCoachingShownId = null;
      set({ lapCoaching: getLiveAdjustmentsState().createCoachingState() });
    },

    advanceLapCoaching() {
      const s = get();
      const lap = getLiveAdjustmentsState();
      const snapshot = liveCaptureViewSnapshot(s);
      const now = Date.now();
      const next = lap.advanceCoaching(
        s.lapCoaching,
        lap.allCoachingCandidates(s.liveWindows, s.measurementSource, lapFocusView(snapshot)),
        now,
        lapObservationContext(snapshot),
      );
      set({ lapCoaching: next });
      const { signals, shownId } = coachingAdvanceSignals(s.lapCoaching, next, now, lap.MEANINGFUL_CHANGE_DB, {
        visible: lap.isEnabled(useSettingsStore.getState().settings),
        lastShownId: lastCoachingShownId,
      });
      lastCoachingShownId = shownId;
      recordUsageSignals(getApi(), signals);
    },
  };
}
