// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// When the body.not-pro gate engages (#1899). The gate hides every Pro
// surface, and those surfaces hold the only Stop controls for a recording.
// The main process checks entitlement only when a capture starts, so a
// recording started under Pro keeps running when the trial or license lapses
// mid-session. Hiding its Stop at that moment left the take running with no
// way to end it short of quitting. So the gate waits until no recording is in
// flight: the user stops the take as normal, it saves, and Pro locks. New
// captures stay refused by the main-process start gates throughout.

import type { RecordTakePhase } from './record-take';
import type { AnalyzeRecordPhase } from './stores/analyzeRecordStore';

export interface RecordingSignals {
  /** liveCaptureStore.isCapturing */
  liveCapturing: boolean;
  /** liveCaptureStore.liveMode ('record' while a Live record session runs) */
  liveMode: string;
  recordTakePhase: RecordTakePhase;
  analyzeRecordPhase: AnalyzeRecordPhase;
}

/** True while anything is writing a recording to disk (or starting/stopping one). */
export function recordingInFlight(s: RecordingSignals): boolean {
  if (s.liveCapturing && s.liveMode === 'record') return true;
  return s.recordTakePhase !== 'idle' || s.analyzeRecordPhase !== 'idle';
}

/** Whether body.not-pro should be on: not Pro, and no recording left to stop. */
export function proUiGated(pro: boolean, recording: boolean): boolean {
  return !pro && !recording;
}
