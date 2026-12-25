// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect } from 'vitest';
import { ALL_TAB_MODES, clampBootMode, isRecordTabAvailable, isRecordTabReachable, isSmartMixingEnabled, isMixerTabEnabled, isModeFlagEnabled, isSimpleMode, visibleTabModes } from './simple-mode';
import type { AppSettings } from '../../electron/ipc/api';
import { ALL_FEATURE_FLAGS_OFF, resolveFeatureFlags } from '../../electron/feature-flags';

const ALL_FEATURE_FLAGS_ON = resolveFeatureFlags({ SOUND_BUDDY_FEATURES: 'all' });

function settings(overrides: Partial<AppSettings> = {}): AppSettings {
  return {
    idealProfile: '', customIdealProfiles: [], storageDir: '', rigs: [], activeRigId: null,
    usageSignalEnabled: false, channelLabels: {}, channelGroups: {}, inputInstrumentProfiles: {},
    crashReportingEnabled: false, liveAdjustmentsEnabled: false, advancedFeaturesEnabled: true, shareChurchName: '',
    weeklyReminderEnabled: false, weeklyReminderServiceDay: 0, liveEqPaneWidth: 360,
    measurementDeviceName: '', gradingProfile: 'casual', gradingRubric: {}, consoleNetworkConsentGranted: false,
    soundcheckBuses: [], splCalibrationOffsetDb: null, lastAppMode: '',
    ...overrides,
  } as AppSettings;
}

describe('simple-mode', () => {
  it('treats null settings as Advanced while the store is still loading', () => {
    expect(isSimpleMode(null)).toBe(false);
    expect(visibleTabModes(null)).toEqual(['analyze', 'record', 'history', 'dir', 'live', 'console', 'mixer', 'soundcheck', 'recent', 'guide', 'ringout']);
  });

  it('is Simple mode only when advanced features are disabled', () => {
    expect(isSimpleMode(settings({ advancedFeaturesEnabled: false }))).toBe(true);
    expect(visibleTabModes(settings({ advancedFeaturesEnabled: false }))).toEqual(['analyze', 'record', 'history']);
  });

  it('keeps Report Card out of every mode-tab list', () => {
    expect(visibleTabModes(settings({ advancedFeaturesEnabled: false }))).not.toContain('reportcard');
    expect(visibleTabModes(settings({ advancedFeaturesEnabled: false }))).toContain('analyze');
    expect(visibleTabModes(settings())).not.toContain('reportcard');
    expect(visibleTabModes(settings())).toEqual(ALL_TAB_MODES);
  });

  it('clamps a hidden boot mode to analyze in Simple mode', () => {
    expect(clampBootMode('live', settings({ advancedFeaturesEnabled: false }))).toBe('analyze');
  });

  it('leaves visible modes unchanged and falls back to analyze for programmatic modes hidden in Simple mode', () => {
    const s = settings({ advancedFeaturesEnabled: false });
    expect(clampBootMode('analyze', s)).toBe('analyze');
    expect(clampBootMode('history', s)).toBe('history');
    expect(clampBootMode('reportcard', s)).toBe('analyze');
    expect(clampBootMode('guide', settings())).toBe('guide');
  });

  it('falls back to analyze for an unrecognized mode in Advanced mode too (#1510)', () => {
    expect(clampBootMode('retired-mode', settings())).toBe('analyze');
  });

  it('clamps reportcard to analyze in Advanced mode too (#1507)', () => {
    expect(clampBootMode('reportcard', settings())).toBe('analyze');
  });
});

describe('isModeFlagEnabled (#1520)', () => {
  const GATED_MODES = ['reportcard', 'dir', 'live', 'console', 'mixer', 'soundcheck', 'guide', 'ringout'];

  it.each(GATED_MODES)('%s is disabled with all flags off', (mode) => {
    expect(isModeFlagEnabled(mode, ALL_FEATURE_FLAGS_OFF)).toBe(false);
  });

  it.each(GATED_MODES)('%s is enabled with all flags on', (mode) => {
    expect(isModeFlagEnabled(mode, ALL_FEATURE_FLAGS_ON)).toBe(true);
  });

  it.each(['analyze', 'history', 'recent'])('%s is always enabled, even with all flags off', (mode) => {
    expect(isModeFlagEnabled(mode, ALL_FEATURE_FLAGS_OFF)).toBe(true);
  });

  it('gates only the named flag, leaving the rest off', () => {
    const flags = resolveFeatureFlags({ SOUND_BUDDY_FEATURES: 'console' });
    expect(isModeFlagEnabled('console', flags)).toBe(true);
    expect(isModeFlagEnabled('dir', flags)).toBe(false);
    // Session is default-on (ADR-0173); '-session' still turns it off.
    expect(isModeFlagEnabled('live', flags)).toBe(true);
    expect(isModeFlagEnabled('live', resolveFeatureFlags({ SOUND_BUDDY_FEATURES: 'console,-session' }))).toBe(false);
  });

  it.each(GATED_MODES.filter((m) => m !== 'live' && m !== 'mixer'))('mixerListen alone opens no tab (%s stays disabled)', (mode) => {
    expect(isModeFlagEnabled(mode, resolveFeatureFlags({ SOUND_BUDDY_FEATURES: 'mixerListen' }))).toBe(false);
  });

  it('soundcheck follows only the virtualSoundcheck flag, which is off by default', () => {
    expect(isModeFlagEnabled('soundcheck', resolveFeatureFlags({}))).toBe(false);
    expect(isModeFlagEnabled('soundcheck', resolveFeatureFlags({ SOUND_BUDDY_FEATURES: 'console,mixer,session' }))).toBe(false);
    expect(isModeFlagEnabled('soundcheck', resolveFeatureFlags({ SOUND_BUDDY_FEATURES: 'virtualSoundcheck' }))).toBe(true);
    expect(clampBootMode('soundcheck', settings())).toBe('soundcheck');
    expect(clampBootMode('soundcheck', settings({ advancedFeaturesEnabled: false }))).toBe('analyze');
  });

  it('mixer follows its own flag: on by default (v0.10.2), off with -mixer, even with console on', () => {
    expect(isModeFlagEnabled('mixer', ALL_FEATURE_FLAGS_OFF)).toBe(false);
    expect(isModeFlagEnabled('mixer', resolveFeatureFlags({}))).toBe(true);
    expect(isModeFlagEnabled('mixer', resolveFeatureFlags({ SOUND_BUDDY_FEATURES: 'console' }))).toBe(true);
    expect(isModeFlagEnabled('mixer', resolveFeatureFlags({ SOUND_BUDDY_FEATURES: '-mixer' }))).toBe(false);
    expect(isModeFlagEnabled('mixer', resolveFeatureFlags({ SOUND_BUDDY_FEATURES: 'console,-mixer' }))).toBe(false);
  });

  it('console still needs its own flag (#1843 keeps the Console tab flagged)', () => {
    expect(isModeFlagEnabled('console', ALL_FEATURE_FLAGS_OFF)).toBe(false);
    expect(isModeFlagEnabled('console', resolveFeatureFlags({ SOUND_BUDDY_FEATURES: 'mixer' }))).toBe(false);
  });

  it('clampBootMode keeps mixer in Advanced mode and folds it to analyze in Simple mode', () => {
    expect(clampBootMode('mixer', settings())).toBe('mixer');
    expect(clampBootMode('mixer', settings({ advancedFeaturesEnabled: false }))).toBe('analyze');
  });

  // Byte-stability regression (#1520): visibleTabModes/clampBootMode are pure
  // functions of AppSettings only — adding the flags gate elsewhere must not
  // change their output for any settings shape.
  it('does not change visibleTabModes output for Simple/Advanced/null settings (mixerTabEnabled default)', () => {
    expect(visibleTabModes(null)).toEqual(ALL_TAB_MODES);
    expect(visibleTabModes(settings())).toEqual(ALL_TAB_MODES);
    expect(visibleTabModes(settings({ advancedFeaturesEnabled: false }))).toEqual(['analyze', 'record', 'history']);
  });
});

describe('Mixer tab visibility (#1843)', () => {
  const WITHOUT_MIXER = ALL_TAB_MODES.filter((m) => m !== 'mixer');

  it('the setting layer lets Mixer show when on or absent, but the env flag still gates the tab', () => {
    expect(isMixerTabEnabled(settings({ mixerTabEnabled: true }))).toBe(true);
    expect(isMixerTabEnabled(settings())).toBe(true);
    expect(isMixerTabEnabled(null)).toBe(true);
    expect(visibleTabModes(settings({ mixerTabEnabled: true }))).toContain('mixer');
    expect(isModeFlagEnabled('mixer', ALL_FEATURE_FLAGS_OFF)).toBe(false);
    expect(isModeFlagEnabled('mixer', resolveFeatureFlags({ SOUND_BUDDY_FEATURES: 'mixer' }))).toBe(true);
  });

  it('hides Mixer when the setting is off, leaving every other Advanced tab in place', () => {
    const off = settings({ mixerTabEnabled: false });
    expect(isMixerTabEnabled(off)).toBe(false);
    expect(visibleTabModes(off)).toEqual(WITHOUT_MIXER);
  });

  it('env flags do not override the setting: mixer,console on with the toggle off stays hidden', () => {
    const off = settings({ mixerTabEnabled: false });
    expect(visibleTabModes(off)).not.toContain('mixer');
    expect(isModeFlagEnabled('mixer', resolveFeatureFlags({ SOUND_BUDDY_FEATURES: 'mixer,console' }))).toBe(true);
  });

  it('hides Mixer in Simple mode even with the setting on', () => {
    const simple = settings({ advancedFeaturesEnabled: false, mixerTabEnabled: true });
    expect(isMixerTabEnabled(simple)).toBe(false);
    expect(visibleTabModes(simple)).toEqual(['analyze', 'record', 'history']);
  });

  it('clampBootMode folds a restored mixer to analyze once the setting is off', () => {
    expect(clampBootMode('mixer', settings({ mixerTabEnabled: true }))).toBe('mixer');
    expect(clampBootMode('mixer', settings({ mixerTabEnabled: false }))).toBe('analyze');
  });
});

describe('isSmartMixingEnabled (#1843): the rail, Apply, and assist stay on the old env gate', () => {
  it('is off with no flags, even though the Mixer tab is visible', () => {
    expect(isSmartMixingEnabled(ALL_FEATURE_FLAGS_OFF)).toBe(false);
  });

  it('needs both mixer and console, exactly like the old tab gate', () => {
    expect(isSmartMixingEnabled(resolveFeatureFlags({ SOUND_BUDDY_FEATURES: 'mixer' }))).toBe(false);
    expect(isSmartMixingEnabled(resolveFeatureFlags({ SOUND_BUDDY_FEATURES: 'console,-mixer' }))).toBe(false);
    expect(isSmartMixingEnabled(resolveFeatureFlags({ SOUND_BUDDY_FEATURES: 'console mixer' }))).toBe(true);
  });

  it('assist-only flags do not turn it on', () => {
    expect(isSmartMixingEnabled(resolveFeatureFlags({ SOUND_BUDDY_FEATURES: 'mixerAssistFeatures,mixerCloudAssistLogin,mixerListen,mixerDynamics' }))).toBe(false);
  });
});

// Record tab: shown in Simple and Advanced mode (the record flag still gates
// it, through isRecordTabAvailable rather than MODE_FLAGS).
describe('Record tab', () => {
  const RECORD_ON = resolveFeatureFlags({ SOUND_BUDDY_FEATURES: 'record' });

  it('is the second tab in every mode list, right after Analyze', () => {
    expect(ALL_TAB_MODES.indexOf('record')).toBe(ALL_TAB_MODES.indexOf('analyze') + 1);
    expect(visibleTabModes(settings({ advancedFeaturesEnabled: false })).indexOf('record')).toBe(1);
    expect(visibleTabModes(settings({ mixerTabEnabled: false })).indexOf('record')).toBe(1);
  });

  it('clampBootMode keeps a restored record in Simple and Advanced mode', () => {
    expect(clampBootMode('record', settings({ advancedFeaturesEnabled: false }))).toBe('record');
    expect(clampBootMode('record', settings())).toBe('record');
    expect(clampBootMode('record', null)).toBe('record');
  });

  // The generic flag gate would redirect mid take and strand Stop, so record
  // is deliberately absent from MODE_FLAGS.
  it('is not gated by the generic mode flag map', () => {
    expect(isModeFlagEnabled('record', ALL_FEATURE_FLAGS_OFF)).toBe(true);
  });

  it('isRecordTabAvailable: on with the record flag, whatever the take phase', () => {
    for (const phase of ['idle', 'starting', 'recording', 'stopping'] as const) {
      expect(isRecordTabAvailable(RECORD_ON, phase)).toBe(true);
    }
  });

  it('isRecordTabAvailable: with the flag off, only while a take is starting, recording or stopping', () => {
    expect(isRecordTabAvailable(ALL_FEATURE_FLAGS_OFF, 'idle')).toBe(false);
    for (const phase of ['starting', 'recording', 'stopping'] as const) {
      expect(isRecordTabAvailable(ALL_FEATURE_FLAGS_OFF, phase)).toBe(true);
    }
  });

  it('isRecordTabAvailable ignores every other flag', () => {
    const allButRecord = { ...ALL_FEATURE_FLAGS_ON, record: false };
    expect(isRecordTabAvailable(allButRecord, 'idle')).toBe(false);
  });

  describe('isRecordTabReachable (the Free tier hides the tab by CSS)', () => {
    const base = { flags: RECORD_ON, takePhase: 'idle' as const, licenseKnown: true, proGated: false };

    it('is reachable for Pro with the tab available', () => {
      expect(isRecordTabReachable(base)).toBe(true);
    });

    it('is unreachable once the license is known and the Pro UI is gated', () => {
      expect(isRecordTabReachable({ ...base, proGated: true })).toBe(false);
    });

    it('stays reachable while the license is still loading, so a Pro boot is never clamped', () => {
      expect(isRecordTabReachable({ ...base, licenseKnown: false, proGated: true })).toBe(true);
    });

    it('is unreachable whenever the tab itself is unavailable, even for Pro', () => {
      expect(isRecordTabReachable({ ...base, flags: ALL_FEATURE_FLAGS_OFF })).toBe(false);
    });
  });
});
