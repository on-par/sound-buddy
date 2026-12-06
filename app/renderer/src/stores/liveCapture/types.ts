// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// The composed liveCaptureStore contract (Phase 2 slice 9 of
// docs/domain/context-map.md): the injected API, the full store state built
// from the per-context slices in this folder, and the set/get handles each
// slice creator receives from liveCaptureStore.ts.

import type { StoreApi } from 'zustand';
import type { LiveApi, DialogApi, UsageSignalsApi } from '../../../../electron/ipc/api';
import type { DevicesSlice } from './devices';
import type { StripsSlice } from './strips';
import type { CaptureSlice } from './capture';
import type { AppModeSlice } from './appMode';
import type { RingoutSlice } from './ringout';
import type { EqPaneSlotsSlice } from './eqPaneSlots';
import type { MonitorFlagsSlice } from './monitorFlags';
import type { SessionChromeSlice } from './sessionChrome';
import type { CoachingSlice } from './coaching';
import type { MeasurementInputSlice } from './measurementInput';

export type LiveCaptureApi = Pick<
  LiveApi,
  | 'listDevices'
  | 'startLive'
  | 'stopLive'
  | 'onLiveEvent'
  | 'startMeasurement'
  | 'stopMeasurement'
  | 'onMeasurementEvent'
> &
  Pick<DialogApi, 'openDirDialog'> &
  Pick<UsageSignalsApi, 'recordUsageSignal'>;

export interface LiveCaptureState
  extends DevicesSlice,
    StripsSlice,
    CaptureSlice,
    AppModeSlice,
    RingoutSlice,
    EqPaneSlotsSlice,
    MonitorFlagsSlice,
    SessionChromeSlice,
    CoachingSlice,
    MeasurementInputSlice {}

export type LiveCaptureSet = StoreApi<LiveCaptureState>['setState'];
export type LiveCaptureGet = StoreApi<LiveCaptureState>['getState'];
