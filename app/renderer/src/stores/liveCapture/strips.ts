// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Strips: channel config, labels, arming, and channel groups
// (liveCaptureStore slice).

import { useSettingsStore } from '../settingsStore';
import {
  deviceChannelCount,
  deviceNameFor,
  measurementSourceAfterRemove,
  channelFlagsAfterRemove,
  type StripConfig,
  type ChannelGroup,
} from '../../live-capture-panel';
import { getArmState, getChannelLabels, getGroupState, getRigKind, getTrackWorkspace } from './windowHelpers';
import type { LiveCaptureGet, LiveCaptureSet, LiveCaptureState } from './types';

// Shared label-entry cap (config row + inline live header), same as the
// inline MAX_LABEL_LEN.
export const MAX_LABEL_LEN = 40;

export interface StripsSlice {
  channelConfig: StripConfig[];
  channelGroups: ChannelGroup[];

  addStrip(): void;
  removeStrip(idx: number): void;
  setStripKind(idx: number, kind: string): void;
  setStripSource(idx: number, field: 'a' | 'b', channel: number): void;
  setStripLabel(idx: number, label: string): void;
  assignGroup(idx: number, group: number): void;
  addGroup(name: string): void;
  renameGroup(group: number, name: string): void;
  removeGroup(group: number): void;
  setGroupCollapsed(group: number, collapsed: boolean): void;
  toggleGroupCollapse(group: number): void;
  moveGroup(from: number, to: number): void;
  moveChannelInGroup(group: number, fromPos: number, toPos: number): void;
  toggleArm(idx: number): void;
  setAllArmed(armed: boolean): void;
}

// Persist channelGroups (#483) as a full-map replace keyed by device —
// mirrors setStripLabel's write path (#482) exactly. Called from every group
// mutator (create/rename/delete/assign/reorder/collapse) so the stored map
// always reflects the current in-memory group state. Exported (TD-001 slice
// 6d, #702) so rigStore.ts can reuse this exact settings-write shape when
// applying a rig's groups, instead of duplicating it.
export function persistGroups(state: LiveCaptureState) {
  const all = (useSettingsStore.getState().settings || {}).channelGroups || {};
  const deviceName = deviceNameFor(state.selectedDevice, state.devices);
  const next = {
    ...all,
    [deviceName]: state.channelGroups.map((g) => ({ name: g.name, members: g.members.slice(), collapsed: !!g.collapsed })),
  };
  void useSettingsStore.getState().updateSettings({ channelGroups: next });
}

export function createStripsSlice(set: LiveCaptureSet, get: LiveCaptureGet): StripsSlice {
  return {
    channelConfig: [],
    channelGroups: [],

    addStrip() {
      const state = get();
      const n = deviceChannelCount(state.selectedDevice, state.devices);
      const next = getTrackWorkspace().nextUnusedChannel(state.channelConfig, n);
      set({
        channelConfig: [
          ...state.channelConfig,
          { kind: 'mono', a: next, b: Math.min(next + 1, n - 1), armed: true },
        ],
      });
      void get().restartMonitorCapture();
    },

    removeStrip(idx) {
      const state = get();
      set({
        channelConfig: state.channelConfig.filter((_, i) => i !== idx),
        channelGroups: getGroupState().pruneStrip(state.channelGroups, idx),
        measurementSource: measurementSourceAfterRemove(state.measurementSource, idx),
        // Same reindex contract as measurementSource (#668): the removed
        // strip's own selection resets to null, strips above it shift down.
        selectedChannel: measurementSourceAfterRemove(state.selectedChannel, idx),
        // Same reindex contract for the focused input (#525) — it never dangles
        // across a strip removal (mirrors the old inline-app.js handling).
        focusedInputIndex: measurementSourceAfterRemove(state.focusedInputIndex, idx),
        // Same reindex contract for the monitor flags (#1054) — a mute or solo
        // never dangles onto the strip that shifted into the removed index.
        mutedChannels: channelFlagsAfterRemove(state.mutedChannels, idx),
        soloedChannels: channelFlagsAfterRemove(state.soloedChannels, idx),
      });
      persistGroups(get());
    },

    setStripKind(idx, kind) {
      const state = get();
      const strip = state.channelConfig[idx];
      if (!strip) return;
      const n = deviceChannelCount(state.selectedDevice, state.devices);
      const updated = getRigKind().switchKind(strip, kind, n);
      set({ channelConfig: state.channelConfig.map((s, i) => (i === idx ? updated : s)) });
      void get().restartMonitorCapture();
    },

    setStripSource(idx, field, channel) {
      const state = get();
      if (!state.channelConfig[idx]) return;
      set({
        channelConfig: state.channelConfig.map((s, i) => (i === idx ? { ...s, [field]: channel } : s)),
      });
      void get().restartMonitorCapture();
    },

    setStripLabel(idx, label) {
      const state = get();
      const strip = state.channelConfig[idx];
      if (!strip) return;
      const trimmed = label.trim().slice(0, MAX_LABEL_LEN);
      set({
        channelConfig: state.channelConfig.map((s, i) => (i === idx ? { ...s, label: trimmed } : s)),
      });
      // Persist the label (#482) so it survives across monitor/live sessions,
      // keyed by device + strip token (mono "0" / stereo "2-3").
      const all = (useSettingsStore.getState().settings || {}).channelLabels || {};
      const deviceName = deviceNameFor(state.selectedDevice, state.devices);
      const token = getArmState().stripToken(strip);
      const next = getChannelLabels().recordLabel(all, deviceName, token, trimmed);
      void useSettingsStore.getState().updateSettings({ channelLabels: next });
    },

    assignGroup(idx, group) {
      set((state) => ({ channelGroups: getGroupState().assign(state.channelGroups, idx, group) }));
      persistGroups(get());
    },

    addGroup(name) {
      set((state) => ({ channelGroups: getGroupState().addGroup(state.channelGroups, name) }));
      persistGroups(get());
    },

    renameGroup(group, name) {
      set((state) => ({ channelGroups: getGroupState().renameGroup(state.channelGroups, group, name) }));
      persistGroups(get());
    },

    removeGroup(group) {
      set((state) => ({ channelGroups: getGroupState().removeGroup(state.channelGroups, group) }));
      persistGroups(get());
    },

    // Group-level collapse (#483): writes the group's own `collapsed` flag
    // through group-state.js — it no longer folds every member's per-strip
    // `collapsed` set (that was #41's original behavior, replaced here).
    setGroupCollapsed(group, collapsedFlag) {
      set((state) => ({ channelGroups: getGroupState().setGroupCollapsed(state.channelGroups, group, collapsedFlag) }));
      persistGroups(get());
    },

    toggleGroupCollapse(group) {
      const state = get();
      const collapsed = getGroupState().isGroupCollapsed(state.channelGroups, group);
      set({ channelGroups: getGroupState().setGroupCollapsed(state.channelGroups, group, !collapsed) });
      persistGroups(get());
    },

    moveGroup(from, to) {
      set((state) => ({ channelGroups: getGroupState().moveGroup(state.channelGroups, from, to) }));
      persistGroups(get());
    },

    moveChannelInGroup(group, fromPos, toPos) {
      set((state) => ({ channelGroups: getGroupState().moveMember(state.channelGroups, group, fromPos, toPos) }));
      persistGroups(get());
    },

    toggleArm(idx) {
      const state = get();
      const strip = state.channelConfig[idx];
      if (!strip) return;
      const armed = !getArmState().isArmed(strip);
      set({ channelConfig: state.channelConfig.map((s, i) => (i === idx ? { ...s, armed } : s)) });
    },

    setAllArmed(armed) {
      set((state) => ({ channelConfig: getArmState().setAllArmed(state.channelConfig, armed) }));
    },
  };
}
