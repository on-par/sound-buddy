// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Thin registration point for every main-process IPC handler. The handlers
// themselves live under ipc/, grouped by domain (#225 — this file used to be
// a single ~1200-line module covering file analysis, live capture, playback,
// licensing, settings, and the AI narrative all at once):
//   ipc/analysis.ts      — analyze-file; wraps @sound-buddy/audio-engine's
//                          sox/ffprobe/spectrum/ebur128 parsers (#151)
//   ipc/live-capture.ts  — device enumeration, mic permission, start/stop-live
//   ipc/playback.ts      — virtual-soundcheck playback (start/stop-playback)
//   ipc/licensing.ts     — license get/activate/remove
//   ipc/settings.ts      — app settings, capture rigs, native dialogs
//   ipc/console.ts        — console scan + identity reads (#884)
//   ipc/mix-engine.ts     — native mix helper: AU list + offline render (#1936)
//   ipc/console-eq-write-ipc.ts — vocal EQ apply/undo console write (#1940)
//   ipc/virtual-soundcheck-ipc.ts — Virtual Soundcheck session, armed apply, revert (ADR-0176)
//
// Re-exports below preserve the surface other modules import from './ipc':
// main.ts (registerIpcHandlers), the parser drift-guard test (runSox/
// runFfprobe/runSpectrum/runEbur128, #150), and devices.test.ts
// (enumerateDevices).

import { registerAnalysisHandlers } from './ipc/analysis';
import { registerLiveCaptureHandlers } from './ipc/live-capture';
import { registerMeasurementSourceHandlers } from './ipc/measurement-source';
import { registerInputLevelHandlers } from './ipc/input-level';
import { registerRecordTakeHandlers } from './ipc/record-take';
import { registerRecordMonitorHandlers } from './ipc/record-monitor';
import { registerPlaybackHandlers } from './ipc/playback';
import { registerLicensingHandlers } from './ipc/licensing';
import { registerSettingsHandlers } from './ipc/settings';
import { registerConsoleHandlers } from './ipc/console';
import { registerConsoleEqWriteHandlers } from './ipc/console-eq-write-ipc';
import { registerMixerAssistHandlers } from './ipc/mixer-assist';
import { registerMixEngineHandlers } from './ipc/mix-engine';
import { registerRecordPrintHandlers } from './ipc/record-print';
import { registerVirtualSoundcheckHandlers } from './ipc/virtual-soundcheck-ipc';

export { runSox, runFfprobe, runSpectrum, runEbur128 } from './ipc/analysis';
export { enumerateDevices, type DeviceListResult } from './ipc/live-capture';

export function registerIpcHandlers(): void {
  registerAnalysisHandlers();
  registerLiveCaptureHandlers();
  registerMeasurementSourceHandlers();
  registerInputLevelHandlers();
  registerRecordTakeHandlers();
  registerRecordMonitorHandlers();
  registerPlaybackHandlers();
  registerLicensingHandlers();
  registerSettingsHandlers();
  registerConsoleHandlers();
  registerConsoleEqWriteHandlers();
  registerMixerAssistHandlers();
  registerMixEngineHandlers();
  registerRecordPrintHandlers();
  registerVirtualSoundcheckHandlers();
}
