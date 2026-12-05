// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// When the body.not-pro gate engages (#1899). The gate hides every Pro
// surface, and those surfaces hold the only Stop controls for a recording or
// for audio going out to the speakers. The main process checks entitlement
// only when a session starts, so a session started under Pro keeps running
// when the trial or license lapses midway. Hiding its Stop at that moment
// left a take recording, or playback running through the PA, with no way to
// end it short of quitting. So the gate waits until no such session is in
// flight: the user stops it as normal, and then Pro locks. New sessions stay
// refused by the main-process start gates throughout. A monitor-only Live
// session (meters, nothing written or played) does not hold the gate.

import type { RecordTakePhase, TakePlaybackPhase } from './record-take';
import type { AnalyzeRecordPhase } from './stores/analyzeRecordStore';
import type { LiveCaptureState } from './stores/liveCaptureStore';

export interface SessionSignals {
  /** liveCaptureStore.isCapturing */
  liveCapturing: boolean;
  /** liveCaptureStore.stopping (isCapturing clears before stop-live resolves) */
  liveStopping: boolean;
  liveMode: LiveCaptureState['liveMode'];
  recordTakePhase: RecordTakePhase;
  analyzeRecordPhase: AnalyzeRecordPhase;
  takePlayback: TakePlaybackPhase;
  /** recordTakeStore.hear: armed inputs sent to the speakers */
  hear: boolean;
  armedInputs: number;
  /** soundcheckStore.playing */
  soundcheckPlaying: boolean;
}

export const IDLE_SESSION_SIGNALS: SessionSignals = {
  liveCapturing: false,
  liveStopping: false,
  liveMode: 'monitor',
  recordTakePhase: 'idle',
  analyzeRecordPhase: 'idle',
  takePlayback: 'stopped',
  hear: false,
  armedInputs: 0,
  soundcheckPlaying: false,
};

/** True while a recording or speaker playback started under Pro is still running, starting, or stopping. */
export function audioSessionInFlight(s: SessionSignals): boolean {
  if (s.liveMode === 'record' && (s.liveCapturing || s.liveStopping)) return true;
  if (s.recordTakePhase !== 'idle' || s.analyzeRecordPhase !== 'idle') return true;
  if (s.takePlayback !== 'stopped') return true;
  if (s.hear && s.armedInputs > 0) return true;
  return s.soundcheckPlaying;
}

/** Whether body.not-pro should be on: not Pro, and no session left to stop. */
export function proUiGated(pro: boolean, sessionInFlight: boolean): boolean {
  return !pro && !sessionInFlight;
}
