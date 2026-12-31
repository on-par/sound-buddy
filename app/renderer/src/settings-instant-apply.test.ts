// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect } from 'vitest';
import {
  instantSettingValues,
  commitInstantSetting,
  commitFeatureFlagOverride,
  WEEKLY_REMINDER_DEFAULT_DAY,
  type InstantSettingKey,
  type InstantSettingValues,
} from './settings-instant-apply';
import { createSettingsStore } from './stores/settingsStore';
import { createMockSoundBuddy } from './mock-sound-buddy';
import type { AppSettings } from '../../electron/ipc/api';

const FULL_SETTINGS: AppSettings = {
  idealProfile: '',
  customIdealProfiles: [],
  storageDir: '',
  rigs: [],
  activeRigId: null,
  usageSignalEnabled: true,
  channelLabels: {},
  channelGroups: {},
  inputInstrumentProfiles: {},
  crashReportingEnabled: true,
  liveAdjustmentsEnabled: true,
  vocalAutoEqEnabled: true,
  vocalAutoEqConsoleWriteEnabled: true,
  virtualSoundcheckApplyEnabled: true,
  vocalProfiles: [],
  advancedFeaturesEnabled: true,
  lineCheckCalibrationEnabled: false,
  shareChurchName: '',
  weeklyReminderEnabled: true,
  weeklyReminderServiceDay: 3,
  liveEqPaneWidth: 360,
  measurementDeviceName: '',
  gradingProfile: 'broadcast',
  gradingRubric: {},
  consoleNetworkConsentGranted: false,
  soundcheckBuses: [],
  splCalibrationOffsetDb: null, mixerAttentionCap: 3, mixerCloudAssistEnabled: false, mixerLocalAssistEnabled: false, mixerCloudAssistBinaryPath: '', mixerLocalAssistEndpoint: '', mixerLocalAssistModel: '', lastAppMode: '',
  mixerTabEnabled: false,
  multitrackRecordEnabled: false,
  featureFlagOverrides: {},
  recordRigs: [],
  recordTracks: { tracks: [], rigId: null },
};

describe('instantSettingValues', () => {
  it('returns the documented defaults when settings is null', () => {
    expect(instantSettingValues(null)).toEqual({
      advancedFeaturesEnabled: true,
      gradingProfile: 'casual',
      weeklyReminderEnabled: false,
      weeklyReminderServiceDay: 0,
      usageSignalEnabled: false,
      crashReportingEnabled: false,
      liveAdjustmentsEnabled: false,
      lineCheckCalibrationEnabled: false,
      mixerTabEnabled: true,
      multitrackRecordEnabled: false,
      vocalAutoEqEnabled: false,
      vocalAutoEqConsoleWriteEnabled: false,
      virtualSoundcheckApplyEnabled: false,
    });
  });

  it('mirrors a fully-populated AppSettings field by field', () => {
    expect(instantSettingValues(FULL_SETTINGS)).toEqual({
      advancedFeaturesEnabled: true,
      gradingProfile: 'broadcast',
      weeklyReminderEnabled: true,
      weeklyReminderServiceDay: 3,
      usageSignalEnabled: true,
      crashReportingEnabled: true,
      liveAdjustmentsEnabled: true,
      lineCheckCalibrationEnabled: false,
      mixerTabEnabled: false,
      multitrackRecordEnabled: false,
      vocalAutoEqEnabled: true,
      vocalAutoEqConsoleWriteEnabled: true,
      virtualSoundcheckApplyEnabled: true,
    });
  });

  it('defaults mixerTabEnabled to true when the key is missing (#1843)', () => {
    const withoutKey: Partial<AppSettings> = { ...FULL_SETTINGS };
    delete withoutKey.mixerTabEnabled;
    expect(instantSettingValues(withoutKey as AppSettings).mixerTabEnabled).toBe(true);
    expect(instantSettingValues({ ...FULL_SETTINGS, mixerTabEnabled: true }).mixerTabEnabled).toBe(true);
  });

  it('falls back to casual for an unrecognized gradingProfile value', () => {
    const settings = { ...FULL_SETTINGS, gradingProfile: 'strict' } as unknown as AppSettings;
    expect(instantSettingValues(settings).gradingProfile).toBe('casual');
  });

  it('falls back to the default service day when weeklyReminderServiceDay is missing', () => {
    const settings = { ...FULL_SETTINGS, weeklyReminderServiceDay: undefined } as unknown as AppSettings;
    expect(instantSettingValues(settings).weeklyReminderServiceDay).toBe(WEEKLY_REMINDER_DEFAULT_DAY);
  });

  it('coerces a truthy-but-not-boolean flag to true', () => {
    const settings = { ...FULL_SETTINGS, usageSignalEnabled: 1 } as unknown as AppSettings;
    expect(instantSettingValues(settings).usageSignalEnabled).toBe(true);
  });

  it('treats advancedFeaturesEnabled as an instant boolean setting', () => {
    expect(instantSettingValues({ ...FULL_SETTINGS, advancedFeaturesEnabled: false }).advancedFeaturesEnabled).toBe(false);
    expect(instantSettingValues({ ...FULL_SETTINGS, advancedFeaturesEnabled: true }).advancedFeaturesEnabled).toBe(true);
  });

  it('defaults lineCheckCalibrationEnabled to false when settings is absent', () => {
    expect(instantSettingValues(null).lineCheckCalibrationEnabled).toBe(false);
  });

  it('treats only an explicit true as vocalAutoEqEnabled (#1938)', () => {
    expect(instantSettingValues({ ...FULL_SETTINGS, vocalAutoEqEnabled: false }).vocalAutoEqEnabled).toBe(false);
    const truthy = { ...FULL_SETTINGS, vocalAutoEqEnabled: 'yes' } as unknown as AppSettings;
    expect(instantSettingValues(truthy).vocalAutoEqEnabled).toBe(false);
  });

  it('treats only an explicit true as vocalAutoEqConsoleWriteEnabled (#1940)', () => {
    expect(instantSettingValues({ ...FULL_SETTINGS, vocalAutoEqConsoleWriteEnabled: false }).vocalAutoEqConsoleWriteEnabled).toBe(false);
    const truthy = { ...FULL_SETTINGS, vocalAutoEqConsoleWriteEnabled: 1 } as unknown as AppSettings;
    expect(instantSettingValues(truthy).vocalAutoEqConsoleWriteEnabled).toBe(false);
  });

  it('treats only an explicit true as virtualSoundcheckApplyEnabled (ADR-0176)', () => {
    expect(instantSettingValues(null).virtualSoundcheckApplyEnabled).toBe(false);
    expect(instantSettingValues({ ...FULL_SETTINGS, virtualSoundcheckApplyEnabled: true }).virtualSoundcheckApplyEnabled).toBe(true);
    const truthy = { ...FULL_SETTINGS, virtualSoundcheckApplyEnabled: 1 } as unknown as AppSettings;
    expect(instantSettingValues(truthy).virtualSoundcheckApplyEnabled).toBe(false);
  });

  it('mirrors lineCheckCalibrationEnabled true and false', () => {
    expect(instantSettingValues({ ...FULL_SETTINGS, lineCheckCalibrationEnabled: true }).lineCheckCalibrationEnabled).toBe(true);
    expect(instantSettingValues({ ...FULL_SETTINGS, lineCheckCalibrationEnabled: false }).lineCheckCalibrationEnabled).toBe(false);
  });
});

describe('commitInstantSetting', () => {
  const CASES: { key: InstantSettingKey; value: InstantSettingValues[InstantSettingKey] }[] = [
    { key: 'gradingProfile', value: 'broadcast' },
    { key: 'advancedFeaturesEnabled', value: false },
    { key: 'weeklyReminderEnabled', value: true },
    { key: 'weeklyReminderServiceDay', value: 5 },
    { key: 'usageSignalEnabled', value: true },
    { key: 'crashReportingEnabled', value: true },
    { key: 'liveAdjustmentsEnabled', value: true },
    { key: 'lineCheckCalibrationEnabled', value: true },
    { key: 'mixerTabEnabled', value: false },
    { key: 'vocalAutoEqEnabled', value: true },
    { key: 'vocalAutoEqConsoleWriteEnabled', value: true },
    { key: 'virtualSoundcheckApplyEnabled', value: true },
  ];

  for (const { key, value } of CASES) {
    it(`sends a patch with only the ${key} key`, async () => {
      const mock = createMockSoundBuddy({
        updateSettings: async (patch) => {
          mock.calls.push({ method: 'updateSettings', args: [patch] });
          return { ...FULL_SETTINGS, [key]: value };
        },
      });
      const store = createSettingsStore(() => mock.api);

      await commitInstantSetting(store, key, value);

      const call = mock.calls.find((c) => c.method === 'updateSettings');
      expect(call).toEqual({ method: 'updateSettings', args: [{ [key]: value }] });
      expect(Object.keys(call!.args[0] as object)).toHaveLength(1);
    });
  }

  it('writes the returned settings through to the store', async () => {
    const mock = createMockSoundBuddy({
      updateSettings: async () => FULL_SETTINGS,
    });
    const store = createSettingsStore(() => mock.api);

    await commitInstantSetting(store, 'crashReportingEnabled', true);

    expect(store.getState().settings).toBe(FULL_SETTINGS);
  });
});

describe('commitFeatureFlagOverride (Settings ▸ Labs ▸ Feature flags)', () => {
  function storeWith(overrides: AppSettings['featureFlagOverrides']) {
    const patches: unknown[] = [];
    const mock = createMockSoundBuddy({
      updateSettings: async (patch) => {
        patches.push(patch);
        return { ...FULL_SETTINGS, ...patch } as AppSettings;
      },
    });
    const store = createSettingsStore(() => mock.api);
    store.setState({ settings: { ...FULL_SETTINGS, featureFlagOverrides: overrides } });
    return { store, patches };
  }

  it('merges one flag into the persisted overrides, keeping the others', async () => {
    const { store, patches } = storeWith({ console: true });
    await commitFeatureFlagOverride(store, 'mixer', false);
    expect(patches).toEqual([{ featureFlagOverrides: { console: true, mixer: false } }]);
    expect(store.getState().settings?.featureFlagOverrides).toEqual({ console: true, mixer: false });
  });

  it('replaces an existing choice for the same flag', async () => {
    const { store, patches } = storeWith({ mixer: false });
    await commitFeatureFlagOverride(store, 'mixer', true);
    expect(patches).toEqual([{ featureFlagOverrides: { mixer: true } }]);
  });

  it('starts from {} before settings load', async () => {
    const { store, patches } = storeWith({});
    store.setState({ settings: null });
    await commitFeatureFlagOverride(store, 'ringOut', true);
    expect(patches).toEqual([{ featureFlagOverrides: { ringOut: true } }]);
  });
});
