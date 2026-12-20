// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Capture and devices: the device list, the selected device, and the
// device-default channel seed (liveCaptureStore slice).

import { useSettingsStore } from '../settingsStore';
import {
  deviceListView,
  deviceChannelCount,
  deviceNameFor,
  type LiveDevice,
  type DeviceHint,
  type StripConfig,
  type ChannelGroup,
  type ListDevicesResult,
} from '../../live-capture-panel';
import { getArmState, getChannelLabels } from './windowHelpers';
import type { LiveCaptureApi, LiveCaptureGet, LiveCaptureSet } from './types';

// First <= 2 device channels as mono strips — the device-default seed used by
// both loadDevices() (devices just arrived) and selectDevice() (device
// switched), mirroring inline-app.js's resetChannelConfig().
function defaultChannelConfig(deviceChannels: number): StripConfig[] {
  const cfg: StripConfig[] = [];
  for (let i = 0; i < Math.min(2, deviceChannels); i++) {
    cfg.push({ kind: 'mono', a: i, b: (i + 1) % Math.max(deviceChannels, 1), armed: true });
  }
  return cfg;
}

// Overlay persisted channel labels (#482) for `deviceName` onto a freshly
// seeded channel config — shared by loadDevices()/selectDevice().
function withSavedLabels(cfg: StripConfig[], deviceName: string): StripConfig[] {
  const channelLabels = (useSettingsStore.getState().settings || {}).channelLabels || {};
  const tokens = getArmState().allTokens(cfg);
  return getChannelLabels().applyLabels(cfg, tokens, channelLabels[deviceName] || {});
}

// The persisted channel groups (#483) saved for `deviceName`, mapped to fresh
// group objects — shared by loadDevices()/selectDevice(), mirroring
// withSavedLabels above (#482).
function savedGroupsFor(deviceName: string): ChannelGroup[] {
  const channelGroups = (useSettingsStore.getState().settings || {}).channelGroups || {};
  return (channelGroups[deviceName] || []).map((g) => ({ name: g.name, members: (g.members || []).slice(), collapsed: g.collapsed }));
}

export interface DevicesSlice {
  devices: LiveDevice[];
  deviceHint: DeviceHint | null;
  // The notice rig-panel.ts's applyRigPatch returns when hydrating the active
  // rig (device not found, or channels clamped) — null when the rig applied
  // cleanly. Historically this only ever reached setLiveStatusText's DOM
  // text; stored here too so anything (like the #728 auto-start gate) can
  // check "did the rig I just landed on need a fallback" without re-deriving
  // the reconciliation. Set by rigStore.applyRigById every time it runs.
  rigApplyNotice: string | null;
  selectedDevice: string;

  loadDevices(): Promise<void>;
  selectDevice(value: string): void;
}

export function createDevicesSlice(
  set: LiveCaptureSet,
  get: LiveCaptureGet,
  getApi: () => LiveCaptureApi,
): DevicesSlice {
  return {
    devices: [],
    deviceHint: null,
    rigApplyNotice: null,
    selectedDevice: '',

    async loadDevices() {
      const result = (await getApi().listDevices()) as ListDevicesResult;
      const view = deviceListView(result);
      set({ devices: view.devices, deviceHint: view.hint });
      if (view.devices.length) {
        const selected = get().selectedDevice;
        const n = deviceChannelCount(selected, view.devices);
        const deviceName = deviceNameFor(selected, view.devices);
        set({
          channelConfig: withSavedLabels(defaultChannelConfig(n), deviceName),
          channelGroups: savedGroupsFor(deviceName),
          measurementSource: null,
          selectedChannel: null,
          // The re-seeded config invalidates index-keyed monitor flags (#1054).
          mutedChannels: {},
          soloedChannels: {},
          // TD-001 slice 6h (#711): the deleted inline resetChannelConfig()
          // wrapper cleared the focused input + last tick snapshot alongside
          // loadDevices' re-seed — absorbed here so the wrappers are fully
          // replaced.
          focusedInputIndex: null,
          lastLiveChannels: null,
        });
      }
    },

    selectDevice(value) {
      set({ selectedDevice: value });
      const devices = get().devices;
      const n = deviceChannelCount(value, devices);
      const deviceName = deviceNameFor(value, devices);
      set({
        channelConfig: withSavedLabels(defaultChannelConfig(n), deviceName),
        channelGroups: savedGroupsFor(deviceName),
        measurementSource: null,
        selectedChannel: null,
        // The re-seeded config invalidates index-keyed monitor flags (#1054).
        mutedChannels: {},
        soloedChannels: {},
        // TD-001 slice 6h (#711): the deleted resetChannelConfig() /
        // window.liveCaptureRuntime.selectDevice wrappers cleared these — see
        // loadDevices above.
        focusedInputIndex: null,
        lastLiveChannels: null,
      });
    },
  };
}
