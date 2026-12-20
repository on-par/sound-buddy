// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Board measurement channel and selected channel: the two strip-index EQ-pane
// slots (#456, #668) (liveCaptureStore slice).

import type { LiveCaptureSet } from './types';

export interface EqPaneSlotsSlice {
  // Strip index into channelConfig used to judge the room (#456); null = first
  // track (default), today's channels[0] behavior.
  measurementSource: number | null;

  // Strip index an engineer last clicked to inspect in the "Selected" EQ pane
  // slot (#668); null = nothing selected yet (the pane shows its empty-state
  // hint). Independent of measurementSource — a strip can be selected without
  // becoming the room's measurement source.
  selectedChannel: number | null;

  setMeasurementSource(source: number | null): void;
  setSelectedChannel(source: number | null): void;
}

export function createEqPaneSlotsSlice(set: LiveCaptureSet): EqPaneSlotsSlice {
  return {
    measurementSource: null,
    selectedChannel: null,

    // Stores the value as given — normalization happens at call boundaries
    // with an explicit strip count, because during the TD-001 migration the
    // runtime's real strip list is inline-app.js's own channelConfig, not this
    // store's (normalizing against the store's possibly-empty config would
    // wrongly clamp runtime selections to null).
    setMeasurementSource(source) {
      set({ measurementSource: source });
    },

    // Stores the value as given — normalization happens at call boundaries
    // with an explicit strip count, same rationale as setMeasurementSource
    // above (the runtime's real strip list is inline-app.js's own
    // channelConfig during the TD-001 migration, not necessarily this store's).
    setSelectedChannel(source) {
      set({ selectedChannel: source });
    },
  };
}
