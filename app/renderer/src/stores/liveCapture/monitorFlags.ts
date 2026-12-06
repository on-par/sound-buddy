// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Monitor mute and solo (#1054) (liveCaptureStore slice).

import type { ChannelFlagMap } from '../../live-capture-panel';
import type { LiveCaptureSet } from './types';

export interface MonitorFlagsSlice {
  // Monitor mute/solo, keyed by channelConfig strip index (#1054). Ephemeral,
  // per-session, never persisted — like focusedInputIndex. A key is present only
  // while the flag is set (toggling off deletes it), so an active solo is simply
  // a non-empty soloedChannels. Mute and solo are independent maps; nothing here
  // sends anything to console hardware.
  mutedChannels: ChannelFlagMap;
  soloedChannels: ChannelFlagMap;

  /** Flips channel `idx`'s monitor mute (#1054) — sets the key when muting,
   *  deletes it when unmuting. Stored as given, like setSelectedChannel: index
   *  validation happens at call boundaries, not here. */
  toggleChannelMute(idx: number): void;
  /** Flips channel `idx`'s monitor solo (#1054) — same set/delete contract as
   *  toggleChannelMute; solo does not imply mute at this layer. */
  toggleChannelSolo(idx: number): void;
  /** Clears every solo, leaving mute untouched (#1054). */
  clearChannelSolo(): void;
}

// Sets `idx` when absent, deletes it when present — the ChannelFlagMap
// "present iff set" invariant, shared by the mute and solo toggles (#1054).
function toggledFlags(flags: ChannelFlagMap, idx: number): ChannelFlagMap {
  const next = { ...flags };
  if (next[idx]) delete next[idx];
  else next[idx] = true;
  return next;
}

export function createMonitorFlagsSlice(set: LiveCaptureSet): MonitorFlagsSlice {
  return {
    mutedChannels: {},
    soloedChannels: {},

    toggleChannelMute(idx) {
      set((state) => ({ mutedChannels: toggledFlags(state.mutedChannels, idx) }));
    },

    toggleChannelSolo(idx) {
      set((state) => ({ soloedChannels: toggledFlags(state.soloedChannels, idx) }));
    },

    clearChannelSolo() {
      set({ soloedChannels: {} });
    },
  };
}
