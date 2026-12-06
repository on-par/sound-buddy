// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// App shell: the active mode-tab (liveCaptureStore slice). The context map
// section 4.3, item 3 plans a later move of this into a shell store; it
// stays in liveCaptureStore's state shape for now.

import type { LiveCaptureSet } from './types';

export interface AppModeSlice {
  // The active mode-tab, dual-written by the still-inline tab handler; read
  // by LiveCaptureIsland instead of importing currentMode.
  appMode: string;

  setAppMode(mode: string): void;
}

export function createAppModeSlice(set: LiveCaptureSet): AppModeSlice {
  return {
    // #1510: the Analyze stage is the default landing screen — mode-switch.ts's
    // applyInitialMode() is what actually paints it on App.tsx's boot call.
    appMode: 'analyze',

    setAppMode(mode) {
      set({ appMode: mode });
    },
  };
}
