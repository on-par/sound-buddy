// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Single source of truth for the Live-capture center pane (TD-001 slice 5,
// #423): devices, capture state, channel config/groups, the selected-channel
// and measurement-source EQ-pane slots (#668), and the rolling live-window
// buffer that feeds the report card. Follows the factory pattern used
// throughout these stores — an injected API so side effects stay testable —
// and reads the pure helper modules (arm-state.js, group-state.js,
// rig-kind.js) off `window` via typed accessors (ReportCardIsland.tsx's
// pattern) rather than importing them: they're classic scripts loaded once by
// App.tsx's boot sequence, and a second ES import would risk a second,
// divergent copy of their (stateless, but singleton-loaded) module.
//
// The state, types, helpers and actions live in one file per bounded context
// under ./liveCapture/ (docs/domain/context-map.md, Phase 2 slice 9). This
// module composes them into the one store and re-exports the public API, so
// importers keep using this path.

import { create } from 'zustand';
import { getSoundBuddy } from '../useElectron';
import { deviceNameFor } from '../live-capture-panel';
import type { StartCaptureOpts } from '../measurement-device-state';
import type { LiveCaptureApi, LiveCaptureState } from './liveCapture/types';
import { createDevicesSlice } from './liveCapture/devices';
import { createStripsSlice } from './liveCapture/strips';
import { createCaptureSlice } from './liveCapture/capture';
import { createAppModeSlice } from './liveCapture/appMode';
import { createRingoutSlice } from './liveCapture/ringout';
import { createEqPaneSlotsSlice } from './liveCapture/eqPaneSlots';
import { createMonitorFlagsSlice } from './liveCapture/monitorFlags';
import { createSessionChromeSlice } from './liveCapture/sessionChrome';
import { createCoachingSlice } from './liveCapture/coaching';
import { createMeasurementInputSlice } from './liveCapture/measurementInput';

export type { StartCaptureOpts };
// deviceNameFor lives in live-capture-panel.ts (TD-001 slice 6h, #711) so the
// still-classic inline-app.js reaches it through window.liveCapturePanel, but
// it stays exported here for the store/React consumers that imported it from
// this module before the move (rigStore.ts, PreflightSettings.tsx).
export { deviceNameFor };

export type { LiveCaptureApi, LiveCaptureState } from './liveCapture/types';
export type { LapAction } from './liveCapture/coaching';
export { LIVE_WINDOWS_CAP, type StartCaptureResult, type StopCaptureResult } from './liveCapture/capture';
export { MAX_LABEL_LEN, persistGroups } from './liveCapture/strips';
export type { RingoutCut, RingoutState } from './liveCapture/ringout';
export type { SessionOffers } from './liveCapture/sessionChrome';

export function createLiveCaptureStore(getApi: () => LiveCaptureApi) {
  return create<LiveCaptureState>()((set, get) => ({
    ...createDevicesSlice(set, get, getApi),
    ...createStripsSlice(set, get),
    ...createCaptureSlice(set, get, getApi),
    ...createAppModeSlice(set),
    ...createRingoutSlice(set),
    ...createEqPaneSlotsSlice(set),
    ...createMonitorFlagsSlice(set),
    ...createSessionChromeSlice(set),
    ...createCoachingSlice(set, get, getApi),
    ...createMeasurementInputSlice(set, get, getApi),
  }));
}

export const useLiveCaptureStore = createLiveCaptureStore(getSoundBuddy);
