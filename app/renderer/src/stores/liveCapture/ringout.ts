// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Ring-out step state (liveCaptureStore slice). Context map 4.3.3 plans a
// later move of this into ringoutStore; it stays in liveCaptureStore's state
// shape for now.

import type { LiveCaptureSet } from './types';

export interface RingoutCut {
  freq: number;
  gainDb: number;
  q: number;
}

export interface RingoutState {
  stepIndex: number;
  cut: RingoutCut | null;
}

export interface RingoutSlice {
  ringout: RingoutState;

  setRingout(patch: Partial<RingoutState>): void;
}

export function createRingoutSlice(set: LiveCaptureSet): RingoutSlice {
  return {
    ringout: { stepIndex: 0, cut: null },

    setRingout(patch) {
      set((state) => ({ ringout: { ...state.ringout, ...patch } }));
    },
  };
}
