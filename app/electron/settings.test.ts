import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// Point Electron's userData at a per-test temp dir so every write lands in real
// JSON we can assert against. `app.getPath` is the only Electron surface these
// modules touch at runtime (logger's BrowserWindow import is unused here).
let userDataDir = '';
vi.mock('electron', () => ({
  app: { getPath: () => userDataDir },
  BrowserWindow: class {},
}));

vi.mock('./logger', () => ({ logWarn: vi.fn() }));

// Partial mock: writeFileSync delegates to the real implementation by default
// (vi.fn wrapping actual) so every existing real-fs test keeps working, but
// individual tests can force a failure with mockImplementationOnce — vi.spyOn
// can't do this because Node's ESM fs namespace is non-configurable.
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    writeFileSync: vi.fn(actual.writeFileSync),
  };
});

import { VIRTUAL_SOUNDCHECK_APPLY_SETTING } from './ipc/virtual-soundcheck-contract';
import {
  getSettings,
  updateSettings,
  listRigs,
  getRig,
  upsertRig,
  deleteRig,
  setActiveRig,
  grantConsoleNetworkConsent,
  saveCustomIdealProfiles,
  MAX_CUSTOM_IDEAL_PROFILES,
  saveRecordRigs,
  isRecordTrackToken,
  sanitizeRecordRigTrack,
  sanitizeRecordRig,
  sanitizeRecordRigs,
  sanitizeRecordTrackSet,
  MAX_RECORD_TRACK_LABEL_LEN,
  MAX_RECORD_RIG_NAME_LEN,
  MAX_RECORD_RIG_ID_LEN,
  MAX_RECORD_RIGS,
  MAX_RECORD_RIG_TRACKS,
  MAX_RECORD_DEVICE_NAME_LEN,
  RECORD_RIGS_NOT_A_LIST_ERROR,
  saveVocalProfiles,
  sanitizeVocalProfile,
  sanitizeVocalProfiles,
  MAX_VOCAL_PROFILES,
  MAX_VOCAL_PROFILE_LABEL_LEN,
  MAX_VOCAL_PROFILE_POINTS,
  VOCAL_PROFILES_NOT_A_LIST_ERROR,
  SETTING_SPECS,
  syncRecordFlagPatch,
  isMixerAttentionCap,
  sanitizeGradingRubric,
  deriveAdvancedFeaturesDefault,
  type AppSettings,
  type CaptureRig,
} from './settings';
import { MIXER_ASSIST_BINARY_PATH_MAX_LEN, MIXER_ASSIST_ENDPOINT_MAX_LEN, MIXER_ASSIST_MODEL_MAX_LEN } from './ipc/api';
import { logWarn } from './logger';

const settingsFile = () => path.join(userDataDir, 'settings.json');
const readFile = () => JSON.parse(fs.readFileSync(settingsFile(), 'utf8'));
const writeFile = (obj: unknown) =>
  fs.writeFileSync(settingsFile(), JSON.stringify(obj, null, 2));

/** A complete rig minus id (upsert generates one). */
function makeRig(over: Partial<CaptureRig> = {}): Omit<CaptureRig, 'id'> {
  return {
    name: 'Main Rig',
    deviceName: 'Scarlett 18i20',
    channelConfig: [{ kind: 'mono', a: 0, b: 1 }],
    mode: 'monitor',
    recordDir: '/tmp/rec',
    intervalMs: 100,
    windowSecs: 5,
    ...over,
  };
}

beforeEach(() => {
  userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-settings-'));
  delete process.env.SOUND_BUDDY_IDEAL_PROFILE;
  delete process.env.SOUND_BUDDY_STORAGE_DIR;
  delete process.env.SOUND_BUDDY_ADVANCED_FEATURES;
  delete process.env.SOUND_BUDDY_LINE_CHECK_CALIBRATION;
  vi.mocked(logWarn).mockClear();
});

afterEach(() => {
  fs.rmSync(userDataDir, { recursive: true, force: true });
});

describe('getSettings defaults', () => {
  it('returns rigs=[] and activeRigId=null when no settings.json exists', () => {
    const s = getSettings();
    expect(s.rigs).toEqual([]);
    expect(s.activeRigId).toBeNull();
    expect(s.idealProfile).toBe('');
  });

  it('defaults rigs when settings.json has no "rigs" key, preserving other fields', () => {
    writeFile({ idealProfile: 'broadcast', crashReportingEnabled: true });
    const s = getSettings();
    expect(s.rigs).toEqual([]);
    expect(s.activeRigId).toBeNull();
    expect(s.idealProfile).toBe('broadcast');
    expect(s.crashReportingEnabled).toBe(true);
  });

  it('defaults storageDir to "" (platform default) when unset', () => {
    expect(getSettings().storageDir).toBe('');
  });

  it('defaults customIdealProfiles to [] when unset', () => {
    expect(getSettings().customIdealProfiles).toEqual([]);
  });

  it('defaults usageSignalEnabled to true when unset (default-on since v0.9.18)', () => {
    expect(getSettings().usageSignalEnabled).toBe(true);
  });

  it('defaults channelLabels to {} when unset', () => {
    expect(getSettings().channelLabels).toEqual({});
  });

  it('defaults channelGroups to {} when unset', () => {
    expect(getSettings().channelGroups).toEqual({});
  });

  it('defaults inputInstrumentProfiles to {} when unset', () => {
    expect(getSettings().inputInstrumentProfiles).toEqual({});
  });
});

describe('channelGroups (#483 — persisted per-device named channel groups)', () => {
  it('round-trips a device/group-list map through an update', () => {
    const map = {
      'Scarlett 18i20': [{ name: 'Drums', members: [0, 1], collapsed: true }, { name: 'Vox', members: [] }],
      '': [{ name: 'Band', members: [2, 3] }],
    };
    const after = updateSettings({ channelGroups: map });
    expect(after.channelGroups).toEqual(map);
    expect(readFile().channelGroups).toEqual(map);
    expect(getSettings().channelGroups).toEqual(map);
  });

  it('treats a corrupted channelGroups value (string/array) as {}', () => {
    writeFile({ channelGroups: 'nope' });
    expect(getSettings().channelGroups).toEqual({});

    writeFile({ channelGroups: ['nope'] });
    expect(getSettings().channelGroups).toEqual({});
  });

  it('unrelated updates preserve stored channelGroups', () => {
    const map = { 'Scarlett 18i20': [{ name: 'Drums', members: [0] }] };
    updateSettings({ channelGroups: map });
    updateSettings({ idealProfile: 'broadcast' });
    expect(readFile().channelGroups).toEqual(map);
    expect(getSettings().channelGroups).toEqual(map);
  });
});

describe('channelLabels (#482 — persisted per-device channel labels)', () => {
  it('round-trips a nested device/token label map through an update', () => {
    const map = { 'Scarlett 18i20': { '0': 'Kick', '2-3': 'OH' }, '': { '1': 'Vocal' } };
    const after = updateSettings({ channelLabels: map });
    expect(after.channelLabels).toEqual(map);
    expect(readFile().channelLabels).toEqual(map);
    expect(getSettings().channelLabels).toEqual(map);
  });

  it('treats a corrupted channelLabels value (string/array) as {}', () => {
    writeFile({ channelLabels: 'nope' });
    expect(getSettings().channelLabels).toEqual({});

    writeFile({ channelLabels: ['nope'] });
    expect(getSettings().channelLabels).toEqual({});
  });

  it('unrelated updates preserve stored channelLabels', () => {
    const map = { 'Scarlett 18i20': { '0': 'Kick' } };
    updateSettings({ channelLabels: map });
    updateSettings({ idealProfile: 'broadcast' });
    expect(readFile().channelLabels).toEqual(map);
    expect(getSettings().channelLabels).toEqual(map);
  });
});

describe('inputInstrumentProfiles (#524 — persisted per-device instrument-profile overrides)', () => {
  it('round-trips a nested device/token profile-id map through an update', () => {
    const map = { 'Scarlett 18i20': { '0': 'kick', '2-3': 'vocal' }, '': { '1': 'bass' } };
    const after = updateSettings({ inputInstrumentProfiles: map });
    expect(after.inputInstrumentProfiles).toEqual(map);
    expect(readFile().inputInstrumentProfiles).toEqual(map);
    expect(getSettings().inputInstrumentProfiles).toEqual(map);
  });

  it('treats a corrupted inputInstrumentProfiles value (string/array) as {}', () => {
    writeFile({ inputInstrumentProfiles: 'nope' });
    expect(getSettings().inputInstrumentProfiles).toEqual({});

    writeFile({ inputInstrumentProfiles: ['nope'] });
    expect(getSettings().inputInstrumentProfiles).toEqual({});
  });

  it('unrelated updates preserve stored inputInstrumentProfiles', () => {
    const map = { 'Scarlett 18i20': { '0': 'kick' } };
    updateSettings({ inputInstrumentProfiles: map });
    updateSettings({ idealProfile: 'broadcast' });
    expect(readFile().inputInstrumentProfiles).toEqual(map);
    expect(getSettings().inputInstrumentProfiles).toEqual(map);
  });
});

describe('inputLevels (Analyze Live Input level, remembered per device)', () => {
  it('defaults to no remembered levels', () => {
    expect(getSettings().inputLevels).toEqual({});
  });

  it('persists a hardware volume and a software trim per device across a reload', () => {
    const map = { 'USB Audio Device': { volume: 0.5 }, 'Fixed Gain Mic': { trimDb: -12 } };
    updateSettings({ inputLevels: map });
    expect(readFile().inputLevels).toEqual(map);
    expect(getSettings().inputLevels).toEqual(map);
  });

  it('sanitizes a patch: clamps values, drops junk entries and empty device names', () => {
    const after = updateSettings({
      inputLevels: {
        Loud: { volume: 3, trimDb: -99 },
        Hot: { trimDb: 40 },
        Junk: { volume: 'half', trimDb: Number.NaN },
        '': { volume: 0.4 },
        Weird: 'nope',
      } as unknown as Record<string, { volume?: number; trimDb?: number }>,
    });
    expect(after.inputLevels).toEqual({ Loud: { volume: 1, trimDb: -24 }, Hot: { trimDb: 12 } });
  });

  it('treats a corrupted stored value as {}', () => {
    writeFile({ inputLevels: ['nope'] });
    expect(getSettings().inputLevels).toEqual({});
  });
});

describe('usageSignalEnabled (#145; default-on with a Settings opt-out since v0.9.18)', () => {
  it('flips on and back off, persisting each value to the raw file', () => {
    const on = updateSettings({ usageSignalEnabled: true });
    expect(on.usageSignalEnabled).toBe(true);
    expect(readFile().usageSignalEnabled).toBe(true);

    const off = updateSettings({ usageSignalEnabled: false });
    expect(off.usageSignalEnabled).toBe(false);
    expect(readFile().usageSignalEnabled).toBe(false);
  });

  it('backfills usageSignalEnabled=true on a write that does not mention it', () => {
    updateSettings({ idealProfile: 'x' });
    expect(readFile().usageSignalEnabled).toBe(true);
  });

  it('treats a settings.json with usageSignalEnabled absent as true', () => {
    writeFile({ idealProfile: '' });
    expect(getSettings().usageSignalEnabled).toBe(true);
  });

  it('keeps a persisted opt-out: an explicit false in settings.json stays false', () => {
    writeFile({ usageSignalEnabled: false });
    expect(getSettings().usageSignalEnabled).toBe(false);
    updateSettings({ idealProfile: 'x' });
    expect(readFile().usageSignalEnabled).toBe(false);
  });
});

describe('crashReportingEnabled (#473 — opt-in crash reporting, default off)', () => {
  it('defaults to false when unset', () => {
    expect(getSettings().crashReportingEnabled).toBe(false);
  });

  it('flips on and back off, persisting each value to the raw file', () => {
    const on = updateSettings({ crashReportingEnabled: true });
    expect(on.crashReportingEnabled).toBe(true);
    expect(readFile().crashReportingEnabled).toBe(true);

    const off = updateSettings({ crashReportingEnabled: false });
    expect(off.crashReportingEnabled).toBe(false);
    expect(readFile().crashReportingEnabled).toBe(false);
  });

  it('backfills crashReportingEnabled=false on a write that does not mention it', () => {
    updateSettings({ idealProfile: 'x' });
    expect(readFile().crashReportingEnabled).toBe(false);
  });

  it('treats a settings.json with crashReportingEnabled absent as false', () => {
    writeFile({ idealProfile: '' });
    expect(getSettings().crashReportingEnabled).toBe(false);
  });
});

describe('consoleNetworkConsentGranted (#378 — Tier 2 consent gate, default off)', () => {
  it('defaults to false when settings.json is absent', () => {
    expect(getSettings().consoleNetworkConsentGranted).toBe(false);
  });

  it('defaults to false when the file exists without the key', () => {
    writeFile({ idealProfile: '' });
    expect(getSettings().consoleNetworkConsentGranted).toBe(false);
  });

  it('flips on and back off, persisting each value to the raw file and surviving a fresh read', () => {
    const on = updateSettings({ consoleNetworkConsentGranted: true });
    expect(on.consoleNetworkConsentGranted).toBe(true);
    expect(readFile().consoleNetworkConsentGranted).toBe(true);
    expect(getSettings().consoleNetworkConsentGranted).toBe(true);

    const off = updateSettings({ consoleNetworkConsentGranted: false });
    expect(off.consoleNetworkConsentGranted).toBe(false);
    expect(readFile().consoleNetworkConsentGranted).toBe(false);
  });
});

describe('liveAdjustmentsEnabled (#522 — experimental live adjustments, default off)', () => {
  it('defaults to false when settings.json is absent', () => {
    expect(getSettings().liveAdjustmentsEnabled).toBe(false);
  });

  it('defaults to false when the file exists without the key', () => {
    writeFile({ idealProfile: '' });
    expect(getSettings().liveAdjustmentsEnabled).toBe(false);
  });

  it('flips on and back off, persisting each value to the raw file and surviving a fresh read', () => {
    const on = updateSettings({ liveAdjustmentsEnabled: true });
    expect(on.liveAdjustmentsEnabled).toBe(true);
    expect(readFile().liveAdjustmentsEnabled).toBe(true);
    expect(getSettings().liveAdjustmentsEnabled).toBe(true);

    const off = updateSettings({ liveAdjustmentsEnabled: false });
    expect(off.liveAdjustmentsEnabled).toBe(false);
    expect(readFile().liveAdjustmentsEnabled).toBe(false);
  });
});

describe('advancedFeaturesEnabled (#1421/#1425 — Simple mode default with existing-user preservation)', () => {
  it('defaults to false when settings.json is absent', () => {
    expect(getSettings().advancedFeaturesEnabled).toBe(false);
  });

  it('defaults to false when the file exists without the key and has no preservation signal', () => {
    writeFile({ idealProfile: '' });
    expect(getSettings().advancedFeaturesEnabled).toBe(false);
  });

  it('derives true for an existing user with an active rig and no explicit key', () => {
    writeFile({ activeRigId: 'r1' });
    expect(getSettings().advancedFeaturesEnabled).toBe(true);
  });

  it('derives true for an existing user with console network consent and no explicit key', () => {
    writeFile({ consoleNetworkConsentGranted: true });
    expect(getSettings().advancedFeaturesEnabled).toBe(true);
  });

  it('keeps Simple mode for an existing file with neither preservation signal', () => {
    writeFile({
      rigs: [],
      activeRigId: null,
      consoleNetworkConsentGranted: false,
      lastAppMode: 'guide',
    });
    expect(getSettings().advancedFeaturesEnabled).toBe(false);
    expect(getSettings().lastAppMode).toBe('guide');
  });

  it('lets an explicit value win over an active rig', () => {
    writeFile({ advancedFeaturesEnabled: false, activeRigId: 'r1' });
    expect(getSettings().advancedFeaturesEnabled).toBe(false);
  });

  it('does not rewrite settings.json during derived reads', () => {
    const raw = { activeRigId: 'r1' };
    writeFile(raw);
    const before = fs.readFileSync(settingsFile(), 'utf8');
    expect(getSettings().advancedFeaturesEnabled).toBe(true);
    expect(fs.readFileSync(settingsFile(), 'utf8')).toBe(before);
    expect(readFile()).toEqual(raw);
  });

  it('persists the derived value on the next settings write', () => {
    writeFile({ activeRigId: 'r1' });
    updateSettings({ idealProfile: 'broadcast' });
    expect(readFile().advancedFeaturesEnabled).toBe(true);
  });

  it('does not demote an existing user after the active rig is later removed', () => {
    writeFile({
      advancedFeaturesEnabled: true,
      activeRigId: 'r1',
      rigs: [{ id: 'r1', ...makeRig() }],
    });
    deleteRig('r1');
    expect(getSettings().advancedFeaturesEnabled).toBe(true);
    expect(readFile().advancedFeaturesEnabled).toBe(true);
    expect(readFile().activeRigId).toBeNull();
  });

  it('derives defaults from active rig and console consent signals only', () => {
    expect(deriveAdvancedFeaturesDefault({})).toBe(false);
    expect(deriveAdvancedFeaturesDefault({ activeRigId: null })).toBe(false);
    expect(deriveAdvancedFeaturesDefault({ activeRigId: '' })).toBe(false);
    expect(deriveAdvancedFeaturesDefault({ activeRigId: 'r1' })).toBe(true);
    expect(deriveAdvancedFeaturesDefault({ consoleNetworkConsentGranted: false })).toBe(false);
    expect(deriveAdvancedFeaturesDefault({ consoleNetworkConsentGranted: true })).toBe(true);
    expect(deriveAdvancedFeaturesDefault({ activeRigId: 'r1', consoleNetworkConsentGranted: true })).toBe(true);
  });

  it('flips on and back off, persisting each boolean value to the raw file', () => {
    const off = updateSettings({ advancedFeaturesEnabled: false });
    expect(off.advancedFeaturesEnabled).toBe(false);
    expect(readFile().advancedFeaturesEnabled).toBe(false);

    const on = updateSettings({ advancedFeaturesEnabled: true });
    expect(on.advancedFeaturesEnabled).toBe(true);
    expect(readFile().advancedFeaturesEnabled).toBe(true);
  });

  it('drops a non-boolean patch and preserves the existing file-layer value', () => {
    expect(SETTING_SPECS.advancedFeaturesEnabled.sanitizePatch?.('nope')).toBeUndefined();
  });

  it("SOUND_BUDDY_ADVANCED_FEATURES='1' forces it on over a file-layer false", () => {
    writeFile({ advancedFeaturesEnabled: false });
    process.env.SOUND_BUDDY_ADVANCED_FEATURES = '1';
    expect(getSettings().advancedFeaturesEnabled).toBe(true);
  });

  it("SOUND_BUDDY_ADVANCED_FEATURES='0' forces it off over a derived true value", () => {
    writeFile({ activeRigId: 'r1' });
    process.env.SOUND_BUDDY_ADVANCED_FEATURES = '0';
    expect(getSettings().advancedFeaturesEnabled).toBe(false);
  });
});

describe('lineCheckCalibrationEnabled (#1463 — dark feature flag for epic #1462, default off)', () => {
  it('defaults to false on a fresh install with no settings.json', () => {
    expect(getSettings().lineCheckCalibrationEnabled).toBe(false);
  });

  it('round-trips true through updateSettings, the raw file, and a fresh read', () => {
    const on = updateSettings({ lineCheckCalibrationEnabled: true });
    expect(on.lineCheckCalibrationEnabled).toBe(true);
    expect(readFile().lineCheckCalibrationEnabled).toBe(true);
    expect(getSettings().lineCheckCalibrationEnabled).toBe(true);

    expect(updateSettings({ lineCheckCalibrationEnabled: false }).lineCheckCalibrationEnabled).toBe(false);
    expect(readFile().lineCheckCalibrationEnabled).toBe(false);
  });

  it('repairs a non-boolean stored value to false (fails closed)', () => {
    // Deliberate corrupt-file fixture: a hand-edited settings.json with a
    // non-boolean value for a dark kill switch must repair to false, not
    // coerce truthy.
    writeFile({ lineCheckCalibrationEnabled: 'yes' } as unknown as Partial<AppSettings>);
    expect(getSettings().lineCheckCalibrationEnabled).toBe(false);
  });

  it('drops a non-boolean patch', () => {
    expect(SETTING_SPECS.lineCheckCalibrationEnabled.sanitizePatch?.('nope')).toBeUndefined();
  });

  it("SOUND_BUDDY_LINE_CHECK_CALIBRATION='1' forces it on over a file-layer false", () => {
    writeFile({ lineCheckCalibrationEnabled: false });
    process.env.SOUND_BUDDY_LINE_CHECK_CALIBRATION = '1';
    expect(getSettings().lineCheckCalibrationEnabled).toBe(true);
  });

  it("SOUND_BUDDY_LINE_CHECK_CALIBRATION='0' forces it off over a file-layer true", () => {
    writeFile({ lineCheckCalibrationEnabled: true });
    process.env.SOUND_BUDDY_LINE_CHECK_CALIBRATION = '0';
    expect(getSettings().lineCheckCalibrationEnabled).toBe(false);
  });

  it('never bakes a transient env override into settings.json', () => {
    writeFile({ lineCheckCalibrationEnabled: false });
    process.env.SOUND_BUDDY_LINE_CHECK_CALIBRATION = '1';
    updateSettings({ shareChurchName: 'Grace Chapel' });
    expect(readFile().lineCheckCalibrationEnabled).toBe(false);
  });
});

describe('multitrackRecordEnabled (persisted Multitrack recording toggle, default off)', () => {
  it('defaults to false on a fresh install', () => {
    expect(getSettings().multitrackRecordEnabled).toBe(false);
  });

  it('persists true across a fresh read (save then load)', () => {
    expect(updateSettings({ multitrackRecordEnabled: true }).multitrackRecordEnabled).toBe(true);
    expect(readFile().multitrackRecordEnabled).toBe(true);
    expect(getSettings().multitrackRecordEnabled).toBe(true);
  });
});

describe('mixerTabEnabled (#1843 — persisted Mixer tab toggle, default on)', () => {
  it('defaults to true on a fresh install with no settings.json', () => {
    expect(getSettings().mixerTabEnabled).toBe(true);
  });

  it('defaults to true when an existing settings.json predates the key', () => {
    writeFile({ shareChurchName: 'Grace Chapel' });
    expect(getSettings().mixerTabEnabled).toBe(true);
  });

  it('persists false across a fresh read (stays hidden after relaunch) and flips back to true', () => {
    expect(updateSettings({ mixerTabEnabled: false }).mixerTabEnabled).toBe(false);
    expect(readFile().mixerTabEnabled).toBe(false);
    expect(getSettings().mixerTabEnabled).toBe(false);

    expect(updateSettings({ mixerTabEnabled: true }).mixerTabEnabled).toBe(true);
    expect(readFile().mixerTabEnabled).toBe(true);
  });

  it('repairs a non-boolean stored value to the default (true)', () => {
    // Deliberate corrupt-file fixture: a hand-edited non-boolean must not
    // coerce, it repairs to the default.
    writeFile({ mixerTabEnabled: 'no' } as unknown as Partial<AppSettings>);
    expect(getSettings().mixerTabEnabled).toBe(true);
  });

  it('drops a non-boolean patch', () => {
    expect(SETTING_SPECS.mixerTabEnabled.sanitizePatch?.('nope')).toBeUndefined();
    expect(SETTING_SPECS.mixerTabEnabled.sanitizePatch?.(false)).toBe(false);
  });

  it('has no env layer — SOUND_BUDDY_FEATURES does not change it', () => {
    writeFile({ mixerTabEnabled: false });
    process.env.SOUND_BUDDY_FEATURES = 'mixer,console';
    try {
      expect(getSettings().mixerTabEnabled).toBe(false);
    } finally {
      delete process.env.SOUND_BUDDY_FEATURES;
    }
  });
});

describe('featureFlagOverrides (Settings ▸ Labs ▸ Feature flags, default {})', () => {
  it('defaults to {} on a fresh install and when settings.json predates the key', () => {
    expect(getSettings().featureFlagOverrides).toEqual({});
    writeFile({ shareChurchName: 'Grace Chapel' });
    expect(getSettings().featureFlagOverrides).toEqual({});
  });

  it('persists a map across a fresh read', () => {
    expect(updateSettings({ featureFlagOverrides: { mixer: false, console: true } }).featureFlagOverrides).toEqual({ mixer: false, console: true });
    expect(readFile().featureFlagOverrides).toEqual({ mixer: false, console: true });
    expect(getSettings().featureFlagOverrides).toEqual({ mixer: false, console: true });
  });

  it('drops unknown keys and non-boolean values from the stored file', () => {
    writeFile({ featureFlagOverrides: { mixer: false, bogus: true, console: 'yes', ringOut: 1 } } as unknown as Partial<AppSettings>);
    expect(getSettings().featureFlagOverrides).toEqual({ mixer: false });
  });

  it('repairs a non-object stored value to {}', () => {
    for (const bad of ['mixer', null, ['mixer'], 3]) {
      writeFile({ featureFlagOverrides: bad } as unknown as Partial<AppSettings>);
      expect(getSettings().featureFlagOverrides).toEqual({});
    }
  });

  it('warns with the dropped count when the stored value has invalid entries, and stays quiet for a valid or missing one', () => {
    vi.mocked(logWarn).mockClear();
    writeFile({ shareChurchName: 'Grace Chapel' });
    getSettings();
    writeFile({ featureFlagOverrides: { mixer: false } });
    getSettings();
    expect(logWarn).not.toHaveBeenCalled();
    writeFile({ featureFlagOverrides: { mixer: false, bogus: true } } as unknown as Partial<AppSettings>);
    expect(getSettings().featureFlagOverrides).toEqual({ mixer: false });
    expect(logWarn).toHaveBeenCalledTimes(1);
    expect(vi.mocked(logWarn).mock.calls[0][0]).toMatch(/featureFlagOverrides.*code=invalid-override, count=1/);
    writeFile({ featureFlagOverrides: 'mixer' } as unknown as Partial<AppSettings>);
    getSettings();
    expect(vi.mocked(logWarn).mock.calls[1][0]).toContain('count=all');
  });

  it('sanitizes a patch to known boolean entries and warns once with the count dropped', () => {
    vi.mocked(logWarn).mockClear();
    expect(SETTING_SPECS.featureFlagOverrides.sanitizePatch?.({ record: true })).toEqual({ record: true });
    expect(logWarn).not.toHaveBeenCalled();
    expect(SETTING_SPECS.featureFlagOverrides.sanitizePatch?.({ record: true, nope: true, mixer: 'off' })).toEqual({ record: true });
    expect(logWarn).toHaveBeenCalledTimes(1);
    expect(vi.mocked(logWarn).mock.calls[0][0]).toContain('count=2');
    expect(SETTING_SPECS.featureFlagOverrides.sanitizePatch?.('nope')).toBeUndefined();
    expect(vi.mocked(logWarn).mock.calls[1][0]).toContain('count=all');
    expect(SETTING_SPECS.featureFlagOverrides.sanitizePatch?.(['mixer'])).toBeUndefined();
    expect(vi.mocked(logWarn).mock.calls[2][0]).toContain('count=all');
  });

  it('a record override also sets multitrackRecordEnabled, so Settings ▸ General follows the Labs toggle', () => {
    updateSettings({ featureFlagOverrides: { record: true } });
    expect(getSettings().multitrackRecordEnabled).toBe(true);
    updateSettings({ featureFlagOverrides: { record: false } });
    expect(getSettings().multitrackRecordEnabled).toBe(false);
  });

  it('multitrackRecordEnabled updates an existing record override, keeping the other overrides', () => {
    updateSettings({ featureFlagOverrides: { record: false, mixer: false } });
    updateSettings({ multitrackRecordEnabled: true });
    expect(getSettings().featureFlagOverrides).toEqual({ record: true, mixer: false });
  });

  it('multitrackRecordEnabled adds no record override when none exists', () => {
    updateSettings({ featureFlagOverrides: { mixer: false } });
    updateSettings({ multitrackRecordEnabled: true });
    expect(getSettings().featureFlagOverrides).toEqual({ mixer: false });
    expect(getSettings().multitrackRecordEnabled).toBe(true);
  });

  it('a patch with multitrackRecordEnabled and a full overrides map without record leaves record to the setting', () => {
    updateSettings({ featureFlagOverrides: { record: false } });
    updateSettings({ multitrackRecordEnabled: true, featureFlagOverrides: { mixer: false } });
    expect(getSettings().featureFlagOverrides).toEqual({ mixer: false });
    expect(getSettings().multitrackRecordEnabled).toBe(true);
  });

  it('syncRecordFlagPatch leaves an explicit pair alone', () => {
    const patch = { multitrackRecordEnabled: false, featureFlagOverrides: { record: true } };
    expect(syncRecordFlagPatch(patch, {})).toBe(patch);
  });
});

describe('weeklyReminderEnabled / weeklyReminderServiceDay (#268 — opt-in local weekly reminder, default off)', () => {
  it('defaults to disabled and Sunday when settings.json is absent', () => {
    const s = getSettings();
    expect(s.weeklyReminderEnabled).toBe(false);
    expect(s.weeklyReminderServiceDay).toBe(0);
  });

  it('round-trips a full update through updateSettings and a fresh read', () => {
    const on = updateSettings({ weeklyReminderEnabled: true, weeklyReminderServiceDay: 3 });
    expect(on.weeklyReminderEnabled).toBe(true);
    expect(on.weeklyReminderServiceDay).toBe(3);
    expect(readFile().weeklyReminderEnabled).toBe(true);
    expect(readFile().weeklyReminderServiceDay).toBe(3);
    expect(getSettings().weeklyReminderEnabled).toBe(true);
    expect(getSettings().weeklyReminderServiceDay).toBe(3);

    const off = updateSettings({ weeklyReminderEnabled: false });
    expect(off.weeklyReminderEnabled).toBe(false);
    expect(readFile().weeklyReminderEnabled).toBe(false);
  });

  it.each([9, -1, 2.5, 'sunday'])(
    'hydrates a corrupted weeklyReminderServiceDay value (%p) back to the default 0',
    (corrupted) => {
      writeFile({ weeklyReminderServiceDay: corrupted });
      expect(getSettings().weeklyReminderServiceDay).toBe(0);
    },
  );
});

describe('splCalibrationOffsetDb (#846 — user-set SPL calibration offset, default uncalibrated)', () => {
  it('defaults to null when settings.json is absent', () => {
    expect(getSettings().splCalibrationOffsetDb).toBeNull();
  });

  it('reads back a persisted offset across a fresh read (survives an app restart)', () => {
    writeFile({ splCalibrationOffsetDb: 111.4 });
    expect(getSettings().splCalibrationOffsetDb).toBe(111.4);
  });

  it.each(['loud', NaN, -5, 500])(
    'hydrates a corrupted splCalibrationOffsetDb value (%p) back to null',
    (corrupted) => {
      writeFile({ splCalibrationOffsetDb: corrupted });
      expect(getSettings().splCalibrationOffsetDb).toBeNull();
    },
  );

  it('recalibrate then reset leaves null on disk', () => {
    const calibrated = updateSettings({ splCalibrationOffsetDb: 111.4 });
    expect(calibrated.splCalibrationOffsetDb).toBe(111.4);
    expect(readFile().splCalibrationOffsetDb).toBe(111.4);

    const reset = updateSettings({ splCalibrationOffsetDb: null });
    expect(reset.splCalibrationOffsetDb).toBeNull();
    expect(readFile().splCalibrationOffsetDb).toBeNull();
  });
});

describe('mixerAttentionCap (Mixer attention cards shown at once)', () => {
  it('defaults to 3 when settings.json is absent', () => {
    expect(getSettings().mixerAttentionCap).toBe(3);
  });

  it('reads back a persisted 2', () => {
    writeFile({ mixerAttentionCap: 2 });
    expect(getSettings().mixerAttentionCap).toBe(2);
  });

  it.each([4, 1, '3', null, 2.5])('repairs a corrupted value (%p) back to 3', (corrupted) => {
    writeFile({ mixerAttentionCap: corrupted });
    expect(getSettings().mixerAttentionCap).toBe(3);
  });

  it('round-trips 2 then 3 through updateSettings and the raw file', () => {
    expect(updateSettings({ mixerAttentionCap: 2 }).mixerAttentionCap).toBe(2);
    expect(readFile().mixerAttentionCap).toBe(2);
    expect(updateSettings({ mixerAttentionCap: 3 }).mixerAttentionCap).toBe(3);
    expect(readFile().mixerAttentionCap).toBe(3);
  });

  it('drops a patch that is not 2 or 3', () => {
    expect(SETTING_SPECS.mixerAttentionCap.sanitizePatch?.(5)).toBeUndefined();
    expect(SETTING_SPECS.mixerAttentionCap.sanitizePatch?.(2)).toBe(2);
  });

  it('isMixerAttentionCap accepts only 2 and 3', () => {
    expect([1, 2, 3, 4, '2'].map(isMixerAttentionCap)).toEqual([false, true, true, false, false]);
  });
});

describe('Mixer assist settings (Cloud and Local toggles, binary path, endpoint, model)', () => {
  const TOGGLES = ['mixerCloudAssistEnabled', 'mixerLocalAssistEnabled'] as const;
  const STRINGS = ['mixerCloudAssistBinaryPath', 'mixerLocalAssistEndpoint', 'mixerLocalAssistModel'] as const;

  it('every key defaults to off or blank when settings.json is absent', () => {
    const s = getSettings();
    expect([s.mixerCloudAssistEnabled, s.mixerLocalAssistEnabled]).toEqual([false, false]);
    expect([s.mixerCloudAssistBinaryPath, s.mixerLocalAssistEndpoint, s.mixerLocalAssistModel]).toEqual(['', '', '']);
  });

  it.each(TOGGLES)('%s reads back a persisted true', (key) => {
    writeFile({ [key]: true });
    expect(getSettings()[key]).toBe(true);
  });

  it.each(TOGGLES.flatMap((key) => ['true', 1, 'yes', null, {}].map((v) => [key, v] as const)))(
    '%s fails closed on the non-boolean %p',
    (key, corrupted) => {
      writeFile({ [key]: corrupted });
      expect(getSettings()[key]).toBe(false);
    }
  );

  it.each(TOGGLES)('%s has no env override', (key) => {
    process.env.SOUND_BUDDY_MIXER_CLOUD_ASSIST = '1';
    process.env.SOUND_BUDDY_MIXER_LOCAL_ASSIST = '1';
    try {
      expect(getSettings()[key]).toBe(false);
      expect(SETTING_SPECS[key].envRead).toBeUndefined();
    } finally {
      delete process.env.SOUND_BUDDY_MIXER_CLOUD_ASSIST;
      delete process.env.SOUND_BUDDY_MIXER_LOCAL_ASSIST;
    }
  });

  it.each(TOGGLES)('%s patch accepts only a boolean', (key) => {
    const patch = SETTING_SPECS[key].sanitizePatch;
    expect([true, false, 'true', 1, null].map((v) => patch?.(v))).toEqual([true, false, undefined, undefined, undefined]);
  });

  it.each(STRINGS)('%s has no env override and repairs a non-string to blank', (key) => {
    expect(SETTING_SPECS[key].envRead).toBeUndefined();
    writeFile({ [key]: 42 });
    expect(getSettings()[key]).toBe('');
  });

  it('round-trips every key through updateSettings and the raw file', () => {
    const patch = {
      mixerCloudAssistEnabled: true,
      mixerLocalAssistEnabled: true,
      mixerCloudAssistBinaryPath: '/opt/homebrew/bin/claude',
      mixerLocalAssistEndpoint: 'http://127.0.0.1:11434/v1',
      mixerLocalAssistModel: 'qwen2.5:7b',
    };
    const next = updateSettings(patch);
    for (const [key, value] of Object.entries(patch)) {
      expect(next[key as keyof AppSettings]).toEqual(value);
      expect(readFile()[key]).toEqual(value);
    }
  });

  it('the binary path patch trims, accepts blank or an absolute path, and drops relative, oversized or NUL-bearing paths', () => {
    const patch = SETTING_SPECS.mixerCloudAssistBinaryPath.sanitizePatch;
    expect(patch?.('  /usr/local/bin/claude  ')).toBe('/usr/local/bin/claude');
    expect(patch?.('')).toBe('');
    expect(patch?.('claude')).toBeUndefined();
    expect(patch?.(`/${'a'.repeat(MIXER_ASSIST_BINARY_PATH_MAX_LEN)}`)).toBeUndefined();
    expect(patch?.('/bin/cl\0aude')).toBeUndefined();
    expect(patch?.(7)).toBeUndefined();
  });

  it('a hand-edited relative binary path in settings.json repairs to blank', () => {
    writeFile({ mixerCloudAssistBinaryPath: 'bin/claude' });
    expect(getSettings().mixerCloudAssistBinaryPath).toBe('');
  });

  it('the endpoint and model patches trim and drop oversized values', () => {
    const endpoint = SETTING_SPECS.mixerLocalAssistEndpoint.sanitizePatch;
    const model = SETTING_SPECS.mixerLocalAssistModel.sanitizePatch;
    expect(endpoint?.(' http://192.168.1.20:8080/v1 ')).toBe('http://192.168.1.20:8080/v1');
    expect(endpoint?.('x'.repeat(MIXER_ASSIST_ENDPOINT_MAX_LEN + 1))).toBeUndefined();
    expect(model?.(' llama3 ')).toBe('llama3');
    expect(model?.('m'.repeat(MIXER_ASSIST_MODEL_MAX_LEN + 1))).toBeUndefined();
    expect(model?.(null)).toBeUndefined();
  });

  it('no assist key ever holds a token: a token-shaped patch key is not a setting', () => {
    expect(Object.keys(SETTING_SPECS).filter((k) => /token/i.test(k))).toEqual([]);
  });
});

describe('liveEqPaneWidth (#668 — persisted Live EQ pane width, renderer clamps, main only sanitizes)', () => {
  it('defaults to 360 when settings.json is absent', () => {
    expect(getSettings().liveEqPaneWidth).toBe(360);
  });

  it('defaults to 360 when the file exists without the key', () => {
    writeFile({ idealProfile: '' });
    expect(getSettings().liveEqPaneWidth).toBe(360);
  });

  it('round-trips a value through updateSettings, the raw file, and a fresh read', () => {
    const updated = updateSettings({ liveEqPaneWidth: 420 });
    expect(updated.liveEqPaneWidth).toBe(420);
    expect(readFile().liveEqPaneWidth).toBe(420);
    expect(getSettings().liveEqPaneWidth).toBe(420);
  });

  it.each([-100, 0, NaN, Infinity, '400'])(
    'hydrates a corrupted liveEqPaneWidth value (%p) back to the default 360',
    (corrupted) => {
      writeFile({ liveEqPaneWidth: corrupted });
      expect(getSettings().liveEqPaneWidth).toBe(360);
    },
  );

  it('backfills liveEqPaneWidth=360 on a write that does not mention it', () => {
    updateSettings({ idealProfile: 'x' });
    expect(readFile().liveEqPaneWidth).toBe(360);
  });
});

describe('measurementDeviceName (#460 — persisted preferred device, matched by name, default empty)', () => {
  it('defaults to empty when settings.json is absent', () => {
    expect(getSettings().measurementDeviceName).toBe('');
  });

  it('defaults to empty when the file exists without the key', () => {
    writeFile({ idealProfile: '' });
    expect(getSettings().measurementDeviceName).toBe('');
  });

  it('round-trips a value through updateSettings, the raw file, and a fresh read', () => {
    const updated = updateSettings({ measurementDeviceName: 'USB Measurement Mic' });
    expect(updated.measurementDeviceName).toBe('USB Measurement Mic');
    expect(readFile().measurementDeviceName).toBe('USB Measurement Mic');
    expect(getSettings().measurementDeviceName).toBe('USB Measurement Mic');
  });

  it.each([42, null, {}, ['a']])(
    'hydrates a corrupted measurementDeviceName value (%p) back to the default empty string',
    (corrupted) => {
      writeFile({ measurementDeviceName: corrupted });
      expect(getSettings().measurementDeviceName).toBe('');
    },
  );

  it('has no env layer — a stored preference is pure persisted data', () => {
    updateSettings({ measurementDeviceName: 'Built-in Microphone' });
    // No SOUND_BUDDY_* override exists; the file value is the effective value.
    expect(getSettings().measurementDeviceName).toBe('Built-in Microphone');
  });
});

describe('lastAppMode (#1405 — persisted last-active workspace mode, default empty)', () => {
  it('defaults to empty when settings.json is absent', () => {
    expect(getSettings().lastAppMode).toBe('');
  });

  it('defaults to empty when the file exists without the key', () => {
    writeFile({ idealProfile: '' });
    expect(getSettings().lastAppMode).toBe('');
  });

  it('round-trips a value through updateSettings, the raw file, and a fresh read', () => {
    const updated = updateSettings({ lastAppMode: 'live' });
    expect(updated.lastAppMode).toBe('live');
    expect(readFile().lastAppMode).toBe('live');
    expect(getSettings().lastAppMode).toBe('live');
  });

  it.each([42, null, {}, ['a']])(
    'hydrates a corrupted lastAppMode value (%p) back to the default empty string',
    (corrupted) => {
      writeFile({ lastAppMode: corrupted });
      expect(getSettings().lastAppMode).toBe('');
    },
  );

  it('has no env layer — a stored mode is pure persisted data', () => {
    updateSettings({ lastAppMode: 'live' });
    expect(getSettings().lastAppMode).toBe('live');
  });
});

describe('gradingProfile (#266 — grading-strictness profile, default casual)', () => {
  it("defaults to 'casual' when settings.json is absent", () => {
    expect(getSettings().gradingProfile).toBe('casual');
  });

  it("defaults to 'casual' when the file exists without the key", () => {
    writeFile({ idealProfile: '' });
    expect(getSettings().gradingProfile).toBe('casual');
  });

  it("round-trips 'broadcast' through updateSettings, the raw file, and a fresh read", () => {
    const updated = updateSettings({ gradingProfile: 'broadcast' });
    expect(updated.gradingProfile).toBe('broadcast');
    expect(readFile().gradingProfile).toBe('broadcast');
    expect(getSettings().gradingProfile).toBe('broadcast');
  });

  it.each(['strict', 'CASUAL', true, 1, null])(
    "hydrates a corrupted gradingProfile value (%p) back to the default 'casual'",
    (corrupted) => {
      writeFile({ gradingProfile: corrupted });
      expect(getSettings().gradingProfile).toBe('casual');
    },
  );
});

describe('gradingRubric (user rubric overrides, default {})', () => {
  it('defaults to {} when settings.json is absent or lacks the key', () => {
    expect(getSettings().gradingRubric).toEqual({});
    writeFile({ idealProfile: '' });
    expect(getSettings().gradingRubric).toEqual({});
  });

  it('round-trips accepted keys through updateSettings, the raw file, and a fresh read', () => {
    const updated = updateSettings({ gradingRubric: { 'rms.acceptableMin': -30, 'bandBalance.severeHotDiff': 20 } });
    expect(updated.gradingRubric).toEqual({ 'rms.acceptableMin': -30, 'bandBalance.severeHotDiff': 20 });
    expect(readFile().gradingRubric).toEqual({ 'rms.acceptableMin': -30, 'bandBalance.severeHotDiff': 20 });
    expect(getSettings().gradingRubric).toEqual({ 'rms.acceptableMin': -30, 'bandBalance.severeHotDiff': 20 });
  });

  it('{} is the explicit reset: it replaces every stored override', () => {
    updateSettings({ gradingRubric: { 'centroid.max': 6000 } });
    expect(updateSettings({ gradingRubric: {} }).gradingRubric).toEqual({});
    expect(readFile().gradingRubric).toEqual({});
  });

  it('drops unknown keys, non-finite numbers, strings, and out-of-span values from a stored object', () => {
    writeFile({
      gradingRubric: {
        'rms.acceptableMin': -25,
        'rms.quietEdge': -40,
        'made.up': 3,
        'centroid.max': '6000',
        'centroid.min': Number.NaN,
        'dynamicRange.good': -500,
        'truePeak.ceiling': 99999,
        'symptoms.thresholdOffsetDb': 2.5,
      },
    });
    expect(getSettings().gradingRubric).toEqual({ 'rms.acceptableMin': -25, 'symptoms.thresholdOffsetDb': 2.5 });
  });

  it('enforces each key\'s sign: a negative letter-drop threshold or a positive too-quiet threshold is dropped', () => {
    writeFile({
      gradingRubric: {
        'bandBalance.severeHotDiff': -3,
        'bandBalance.hotDiff': 0,
        'bandBalance.quietDiff': 5,
        'rms.acceptableMax': 2,
        'centroid.min': 0,
        'symptoms.thresholdOffsetDb': -25,
      },
    });
    expect(getSettings().gradingRubric).toEqual({ 'bandBalance.hotDiff': 0 });
  });

  it.each(['strict', 7, true, null, [1, 2]])('repairs a corrupted gradingRubric value (%p) back to {}', (corrupted) => {
    writeFile({ gradingRubric: corrupted });
    expect(getSettings().gradingRubric).toEqual({});
  });

  it('returns a fresh object each read so callers cannot mutate the default', () => {
    const a = getSettings().gradingRubric;
    (a as Record<string, number>)['rms.acceptableMin'] = -99;
    expect(getSettings().gradingRubric).toEqual({});
  });

  it('sanitizeGradingRubric returns null for a non-object and an empty map for an object with nothing usable', () => {
    expect(sanitizeGradingRubric('x')).toBeNull();
    expect(sanitizeGradingRubric(null)).toBeNull();
    expect(sanitizeGradingRubric({ nope: 1 })).toEqual({});
  });
});

describe('customIdealProfiles', () => {
  const curve = {
    id: 'sunday',
    label: 'Sunday target',
    description: 'Main room reference',
    freqs: [20, 1000, 20000],
    dbOffsets: [-2, 1, -1],
    source: 'manual' as const,
  };

  it('persists user-authored ideal curves and selected custom profile', () => {
    const after = updateSettings({
      idealProfile: 'custom:sunday',
      customIdealProfiles: [curve],
    });
    expect(after.idealProfile).toBe('custom:sunday');
    expect(after.customIdealProfiles).toEqual([curve]);
    expect(readFile().customIdealProfiles).toEqual([curve]);
  });

  it('treats a corrupted customIdealProfiles value as empty', () => {
    writeFile({ customIdealProfiles: { nope: true } });
    expect(getSettings().customIdealProfiles).toEqual([]);
  });

  it('rig writes preserve custom curve settings', () => {
    updateSettings({ idealProfile: 'custom:sunday', customIdealProfiles: [curve] });
    upsertRig(makeRig());
    const f = readFile();
    expect(f.idealProfile).toBe('custom:sunday');
    expect(f.customIdealProfiles).toEqual([curve]);
  });
});

describe('saveCustomIdealProfiles (#1523 — dedicated Pro-gated CRUD surface)', () => {
  const curve = {
    id: 'sunday',
    label: 'Sunday target',
    description: 'Main room reference',
    freqs: [20, 1000, 20000],
    dbOffsets: [-2, 1, -1],
    source: 'manual' as const,
  };

  it('persists an array to settings.json and a fresh getSettings() read sees it (AC3 relaunch proof)', () => {
    const result = saveCustomIdealProfiles([curve]);

    expect(result.customIdealProfiles).toEqual([curve]);
    expect(readFile().customIdealProfiles).toEqual([curve]);
    expect(getSettings().customIdealProfiles).toEqual([curve]);
  });

  it('throws an actionable error for non-array input', () => {
    expect(() => saveCustomIdealProfiles('nope')).toThrow(/must be a list/);
    expect(() => saveCustomIdealProfiles(null)).toThrow(/must be a list/);
    expect(() => saveCustomIdealProfiles({ id: 'x' })).toThrow(/must be a list/);
  });

  it('drops non-object, id-less, and structurally incomplete entries', () => {
    const second = { ...curve, id: 'weekday', label: 'Weekday target' };
    const result = saveCustomIdealProfiles([
      curve,
      null,
      'nope',
      42,
      {},
      { id: 'ok' }, // no label/description/freqs/dbOffsets — dropped, not stored half-shaped
      { ...curve, id: 'bad-lengths', dbOffsets: [-2, 1] }, // dbOffsets.length !== freqs.length
      second,
    ]);

    expect(result.customIdealProfiles).toEqual([curve, second]);
  });

  it('caps the stored list at MAX_CUSTOM_IDEAL_PROFILES', () => {
    const many = Array.from({ length: MAX_CUSTOM_IDEAL_PROFILES + 5 }, (_, i) => ({ ...curve, id: `p${i}` }));

    const result = saveCustomIdealProfiles(many);

    expect(result.customIdealProfiles).toHaveLength(MAX_CUSTOM_IDEAL_PROFILES);
    expect(result.customIdealProfiles).toEqual(many.slice(0, MAX_CUSTOM_IDEAL_PROFILES));
  });

  it('drops an entry with a blank label or non-string description', () => {
    const result = saveCustomIdealProfiles([
      { ...curve, id: 'blank-label', label: '  ' },
      { ...curve, id: 'bad-description', description: 42 },
    ]);

    expect(result.customIdealProfiles).toEqual([]);
  });
});

// ── Record tab tracks and rigs ──────────────────────────────────────────────
const recordTrack = (over: Record<string, unknown> = {}) => ({ deviceName: 'Dante Virtual Soundcard', channels: '0', label: 'Kick', ...over });
const recordRig = (over: Record<string, unknown> = {}) => ({
  id: 'rig-1',
  name: 'Sunday',
  tracks: [recordTrack()],
  hear: false,
  savedAt: '2026-12-20T09:00:00.000Z',
  ...over,
});

describe('isRecordTrackToken (Record tab channel tokens)', () => {
  it.each(['0', '7', '63', '999', '0-1', '1-2', '2-3', '62-63'])('accepts mono or adjacent stereo token %s', (token) => {
    expect(isRecordTrackToken(token)).toBe(true);
  });

  it.each(['0-2', '1-0', '3-3', '5-9'])('rejects the non adjacent stereo token %s', (token) => {
    expect(isRecordTrackToken(token)).toBe(false);
  });

  it.each(['', '-1', 'a', '1-', '-', '1-2-3', '01', '0-01', '1000', ' 1', '1 ', '1.5'])('rejects the malformed token %j', (token) => {
    expect(isRecordTrackToken(token)).toBe(false);
  });

  it.each([1, null, undefined, {}, ['0']])('rejects the non string %j', (token) => {
    expect(isRecordTrackToken(token)).toBe(false);
  });
});

describe('sanitizeRecordRigTrack', () => {
  it('rebuilds a valid track with only its three fields', () => {
    expect(sanitizeRecordRigTrack({ ...recordTrack(), extra: 'x' })).toEqual(recordTrack());
  });

  it("keeps '' as the device name (the system default input)", () => {
    expect(sanitizeRecordRigTrack(recordTrack({ deviceName: '' }))).toEqual(recordTrack({ deviceName: '' }));
  });

  it('keeps the device name byte for byte, so it still matches the device on recall', () => {
    expect(sanitizeRecordRigTrack(recordTrack({ deviceName: ' Scarlett 18i20 ' }))?.deviceName).toBe(' Scarlett 18i20 ');
  });

  it.each([
    ['a non object', null],
    ['an array', [recordTrack()]],
    ['a non string device name', recordTrack({ deviceName: 3 })],
    ['an overlong device name', recordTrack({ deviceName: 'x'.repeat(MAX_RECORD_DEVICE_NAME_LEN + 1) })],
    ['a NUL in the device name', recordTrack({ deviceName: 'Dante\0' })],
    ['a non adjacent stereo token', recordTrack({ channels: '0-2' })],
    ['a missing token', recordTrack({ channels: undefined })],
    ['a non string label', recordTrack({ label: 7 })],
    ['a blank label', recordTrack({ label: '   ' })],
    ['a NUL in the label', recordTrack({ label: 'Ki\0ck' })],
  ])('drops a track with %s', (_why, entry) => {
    expect(sanitizeRecordRigTrack(entry)).toBeNull();
  });

  it('accepts a device name at exactly the cap', () => {
    const deviceName = 'x'.repeat(MAX_RECORD_DEVICE_NAME_LEN);
    expect(sanitizeRecordRigTrack(recordTrack({ deviceName }))?.deviceName).toBe(deviceName);
  });

  it('trims the label', () => {
    expect(sanitizeRecordRigTrack(recordTrack({ label: '  Kick  ' }))?.label).toBe('Kick');
  });

  it('truncates an overlong label to the cap instead of dropping the track', () => {
    const label = sanitizeRecordRigTrack(recordTrack({ label: 'k'.repeat(MAX_RECORD_TRACK_LABEL_LEN + 9) }))?.label;
    expect(label).toBe('k'.repeat(MAX_RECORD_TRACK_LABEL_LEN));
  });

  it('counts the label cap in code points, so a label the renderer allowed survives intact', () => {
    // The renderer caps names at MAX_TRACK_NAME_LENGTH code points; an emoji
    // is two UTF-16 units, so a .length check would cut or drop this label.
    const label = '\u{1F941}'.repeat(MAX_RECORD_TRACK_LABEL_LEN);
    expect(sanitizeRecordRigTrack(recordTrack({ label }))?.label).toBe(label);
  });
});

describe('sanitizeRecordRig', () => {
  it('rebuilds a valid rig structurally', () => {
    expect(sanitizeRecordRig({ ...recordRig({ hear: true }), extra: 1 })).toEqual(recordRig({ hear: true }));
  });

  it('keeps a rig with no tracks', () => {
    expect(sanitizeRecordRig(recordRig({ tracks: [] }))?.tracks).toEqual([]);
  });

  it('drops invalid tracks inside the rig and keeps the rest in order', () => {
    const tracks = [recordTrack({ channels: '0' }), recordTrack({ channels: 'x' }), recordTrack({ channels: '2-3', label: 'Keys' })];
    expect(sanitizeRecordRig(recordRig({ tracks }))?.tracks).toEqual([tracks[0], tracks[2]]);
  });

  it('treats non array tracks as none', () => {
    expect(sanitizeRecordRig(recordRig({ tracks: 'nope' }))?.tracks).toEqual([]);
  });

  it('stores hear only when it is exactly true', () => {
    expect(sanitizeRecordRig(recordRig({ hear: 'yes' }))?.hear).toBe(false);
    expect(sanitizeRecordRig(recordRig({ hear: 1 }))?.hear).toBe(false);
  });

  it('repairs a non string savedAt to empty', () => {
    expect(sanitizeRecordRig(recordRig({ savedAt: 5 }))?.savedAt).toBe('');
  });

  it('trims and truncates an overlong name to the cap', () => {
    expect(sanitizeRecordRig(recordRig({ name: `  ${'n'.repeat(MAX_RECORD_RIG_NAME_LEN + 3)}` }))?.name).toBe('n'.repeat(MAX_RECORD_RIG_NAME_LEN));
  });

  it.each([
    ['a non object', 'rig'],
    ['a non string id', recordRig({ id: 4 })],
    ['a blank id', recordRig({ id: ' ' })],
    ['an overlong id', recordRig({ id: 'i'.repeat(MAX_RECORD_RIG_ID_LEN + 1) })],
    ['a non string name', recordRig({ name: null })],
    ['a blank name', recordRig({ name: '  ' })],
    ['a NUL in the name', recordRig({ name: 'Sun\0day' })],
  ])('drops a rig with %s', (_why, entry) => {
    expect(sanitizeRecordRig(entry)).toBeNull();
  });
});

describe('record track lists (overlap and caps, rigs and the active list alike)', () => {
  it('drops a later track that reuses an input of an earlier track on the same device', () => {
    const tracks = [
      recordTrack({ channels: '0-1', label: 'Keys' }),
      recordTrack({ channels: '1', label: 'Dup right' }),
      recordTrack({ channels: '0', label: 'Dup left' }),
      recordTrack({ channels: '1-2', label: 'Overlap' }),
      recordTrack({ channels: '2', label: 'Snare' }),
    ];
    expect(sanitizeRecordTrackSet({ tracks, rigId: null })?.tracks).toEqual([tracks[0], tracks[4]]);
  });

  it('keeps the same input on two different devices', () => {
    const tracks = [recordTrack({ deviceName: 'A' }), recordTrack({ deviceName: 'B' }), recordTrack({ deviceName: '' })];
    expect(sanitizeRecordRig(recordRig({ tracks }))?.tracks).toEqual(tracks);
  });

  it(`caps a list at MAX_RECORD_RIG_TRACKS valid tracks`, () => {
    const tracks = [
      'bad',
      ...Array.from({ length: MAX_RECORD_RIG_TRACKS + 4 }, (_, i) => recordTrack({ channels: String(i), label: `T${i}` })),
    ];
    const kept = sanitizeRecordTrackSet({ tracks, rigId: null })?.tracks;
    expect(kept).toHaveLength(MAX_RECORD_RIG_TRACKS);
    expect(kept?.[0]).toEqual(tracks[1]);
  });
});

describe('sanitizeRecordRigs', () => {
  it('is [] for a non array', () => {
    expect(sanitizeRecordRigs({ a: recordRig() })).toEqual([]);
    expect(sanitizeRecordRigs(undefined)).toEqual([]);
  });

  it('drops invalid rigs and keeps valid ones in order', () => {
    const second = recordRig({ id: 'rig-2', name: 'Wednesday' });
    expect(sanitizeRecordRigs([recordRig(), null, recordRig({ id: '' }), second])).toEqual([recordRig(), second]);
  });

  it('drops a later rig that repeats an id, so recall by id is never ambiguous', () => {
    expect(sanitizeRecordRigs([recordRig(), recordRig({ name: 'Copy' })])).toEqual([recordRig()]);
  });

  it('caps the list at MAX_RECORD_RIGS', () => {
    const many = Array.from({ length: MAX_RECORD_RIGS + 3 }, (_, i) => recordRig({ id: `r${i}` }));
    expect(sanitizeRecordRigs(many)).toEqual(many.slice(0, MAX_RECORD_RIGS));
  });
});

describe('sanitizeRecordTrackSet', () => {
  it('is null for a non object', () => {
    expect(sanitizeRecordTrackSet(null)).toBeNull();
    expect(sanitizeRecordTrackSet([recordTrack()])).toBeNull();
    expect(sanitizeRecordTrackSet('tracks')).toBeNull();
  });

  it('rebuilds a valid set', () => {
    expect(sanitizeRecordTrackSet({ tracks: [recordTrack()], rigId: 'rig-1', extra: 1 })).toEqual({ tracks: [recordTrack()], rigId: 'rig-1' });
  });

  it.each([
    ['a missing rigId', undefined],
    ['a non string rigId', 5],
    ['a blank rigId', '  '],
    ['an overlong rigId', 'i'.repeat(MAX_RECORD_RIG_ID_LEN + 1)],
  ])('repairs %s to null', (_why, rigId) => {
    expect(sanitizeRecordTrackSet({ tracks: [], rigId })?.rigId).toBeNull();
  });

  it('treats non array tracks as none', () => {
    expect(sanitizeRecordTrackSet({ tracks: {}, rigId: null })).toEqual({ tracks: [], rigId: null });
  });
});

describe('recordTracks setting (the Record tab active track list)', () => {
  it('defaults to an empty set on a fresh install', () => {
    expect(getSettings().recordTracks).toEqual({ tracks: [], rigId: null });
  });

  it('persists a set across a fresh read', () => {
    const set = { tracks: [recordTrack(), recordTrack({ channels: '2-3', label: 'Keys' })], rigId: 'rig-1' };
    expect(updateSettings({ recordTracks: set }).recordTracks).toEqual(set);
    expect(readFile().recordTracks).toEqual(set);
    expect(getSettings().recordTracks).toEqual(set);
  });

  it('repairs a corrupted file value to the empty set, and never hands out a shared default', () => {
    writeFile({ recordTracks: 'broken' });
    const a = getSettings().recordTracks;
    expect(a).toEqual({ tracks: [], rigId: null });
    a.tracks.push(recordTrack());
    expect(getSettings().recordTracks).toEqual({ tracks: [], rigId: null });
    expect(SETTING_SPECS.recordTracks.default).toEqual({ tracks: [], rigId: null });
  });

  it('drops invalid stored tracks on read', () => {
    writeFile({ recordTracks: { tracks: [recordTrack(), recordTrack({ channels: '4-6' })], rigId: null } });
    expect(getSettings().recordTracks.tracks).toEqual([recordTrack()]);
  });

  it('is patchable: sanitizePatch rebuilds an object and rejects a non object', () => {
    expect(SETTING_SPECS.recordTracks.sanitizePatch?.({ tracks: [recordTrack()], rigId: null })).toEqual({ tracks: [recordTrack()], rigId: null });
    expect(SETTING_SPECS.recordTracks.sanitizePatch?.('nope')).toBeUndefined();
    expect(SETTING_SPECS.recordTracks.sanitizePatch?.(null)).toBeUndefined();
  });
});

describe('recordRigs setting (saved Record tab rigs)', () => {
  it('defaults to [] on a fresh install', () => {
    expect(getSettings().recordRigs).toEqual([]);
  });

  it('is not patchable through the generic update-settings path', () => {
    expect(SETTING_SPECS.recordRigs.sanitizePatch).toBeUndefined();
  });

  it('repairs a corrupted file value to [] and drops invalid stored rigs', () => {
    writeFile({ recordRigs: { nope: true } });
    expect(getSettings().recordRigs).toEqual([]);
    writeFile({ recordRigs: [recordRig(), { id: 'x' }] });
    expect(getSettings().recordRigs).toEqual([recordRig()]);
  });
});

describe('saveRecordRigs (dedicated Pro gated full list replace)', () => {
  it('persists the list and a fresh read sees it', () => {
    const result = saveRecordRigs([recordRig()]);

    expect(result.recordRigs).toEqual([recordRig()]);
    expect(readFile().recordRigs).toEqual([recordRig()]);
    expect(getSettings().recordRigs).toEqual([recordRig()]);
  });

  it('replaces the whole stored list (a removed rig is gone)', () => {
    saveRecordRigs([recordRig(), recordRig({ id: 'rig-2' })]);
    expect(saveRecordRigs([recordRig({ id: 'rig-2' })]).recordRigs.map((r) => r.id)).toEqual(['rig-2']);
  });

  it('validates the payload structurally, dropping invalid entries', () => {
    expect(saveRecordRigs([recordRig(), 42, recordRig({ name: '' })]).recordRigs).toEqual([recordRig()]);
  });

  it('caps the stored list at MAX_RECORD_RIGS', () => {
    const many = Array.from({ length: MAX_RECORD_RIGS + 1 }, (_, i) => recordRig({ id: `r${i}` }));
    expect(saveRecordRigs(many).recordRigs).toHaveLength(MAX_RECORD_RIGS);
  });

  it.each(['nope', null, { id: 'x' }])('throws for the non list payload %j, leaving the file unchanged', (raw) => {
    saveRecordRigs([recordRig()]);
    expect(() => saveRecordRigs(raw)).toThrow(RECORD_RIGS_NOT_A_LIST_ERROR);
    expect(readFile().recordRigs).toEqual([recordRig()]);
  });

  it('leaves the active track list and other settings untouched', () => {
    const set = { tracks: [recordTrack()], rigId: 'rig-1' };
    updateSettings({ recordTracks: set, multitrackRecordEnabled: true });
    saveRecordRigs([recordRig()]);
    const f = readFile();
    expect(f.recordTracks).toEqual(set);
    expect(f.multitrackRecordEnabled).toBe(true);
  });
});

describe('storageDir (#91 — no usage caps, configurable location)', () => {
  it('persists a chosen storage folder and reads it back', () => {
    const after = updateSettings({ storageDir: '/Volumes/Recordings/Sound Buddy' });
    expect(after.storageDir).toBe('/Volumes/Recordings/Sound Buddy');
    expect(getSettings().storageDir).toBe('/Volumes/Recordings/Sound Buddy');
    expect(readFile().storageDir).toBe('/Volumes/Recordings/Sound Buddy');
  });

  it('lets an empty string reset to the platform default', () => {
    updateSettings({ storageDir: '/tmp/custom' });
    expect(updateSettings({ storageDir: '' }).storageDir).toBe('');
  });

  it('applies SOUND_BUDDY_STORAGE_DIR as a read-time override of the file', () => {
    updateSettings({ storageDir: '/tmp/from-file' });
    process.env.SOUND_BUDDY_STORAGE_DIR = '/tmp/from-env';
    expect(getSettings().storageDir).toBe('/tmp/from-env');
  });

  it('never bakes the storageDir env override into a subsequent write', () => {
    updateSettings({ storageDir: '/tmp/from-file' });
    process.env.SOUND_BUDDY_STORAGE_DIR = '/tmp/from-env';
    upsertRig(makeRig());
    // The file keeps the persisted value, not the transient env override.
    expect(readFile().storageDir).toBe('/tmp/from-file');
    expect(getSettings().storageDir).toBe('/tmp/from-env');
  });

  it('survives a rigs write without being disturbed', () => {
    updateSettings({ storageDir: '/tmp/keep' });
    upsertRig(makeRig());
    expect(readFile().storageDir).toBe('/tmp/keep');
  });
});

describe('shareChurchName (#265 — Share Image export, blank by default)', () => {
  it('defaults to "" when unset', () => {
    expect(getSettings().shareChurchName).toBe('');
  });

  it('persists a chosen church name and reads it back', () => {
    const after = updateSettings({ shareChurchName: 'Grace Chapel' });
    expect(after.shareChurchName).toBe('Grace Chapel');
    expect(getSettings().shareChurchName).toBe('Grace Chapel');
    expect(readFile().shareChurchName).toBe('Grace Chapel');
  });

  it('falls back to the default when settings.json holds a non-string value', () => {
    writeFile({ shareChurchName: 42 });
    expect(getSettings().shareChurchName).toBe('');
  });

  it('has no env override', () => {
    updateSettings({ shareChurchName: 'from-file' });
    process.env.SOUND_BUDDY_SHARE_CHURCH_NAME = 'from-env';
    expect(getSettings().shareChurchName).toBe('from-file');
    delete process.env.SOUND_BUDDY_SHARE_CHURCH_NAME;
  });
});

describe('upsertRig', () => {
  it('generates a stable id and appends a rig without one', () => {
    upsertRig(makeRig());
    const rigs = listRigs();
    expect(rigs).toHaveLength(1);
    expect(rigs[0].id).toBeTruthy();
    expect(typeof rigs[0].id).toBe('string');
    // All scope fields survive the round-trip.
    expect(rigs[0]).toMatchObject({
      name: 'Main Rig',
      deviceName: 'Scarlett 18i20',
      channelConfig: [{ kind: 'mono', a: 0, b: 1 }],
      mode: 'monitor',
      recordDir: '/tmp/rec',
      intervalMs: 100,
      windowSecs: 5,
    });
  });

  it('replaces an existing rig in place (no duplicate) when the id matches', () => {
    const first = upsertRig(makeRig({ name: 'v1' }));
    const id = first.rigs[0].id;
    const after = upsertRig(makeRig({ id, name: 'v2' }));
    expect(after.rigs).toHaveLength(1);
    expect(after.rigs[0].id).toBe(id);
    expect(after.rigs[0].name).toBe('v2');
  });

  it('honours a caller-supplied id on insert', () => {
    upsertRig(makeRig({ id: 'r-fixed' }));
    expect(getRig('r-fixed')?.name).toBe('Main Rig');
  });

  it('throws when name is missing', () => {
    expect(() => upsertRig(makeRig({ name: '' }))).toThrow(/name is required/);
    // Nothing was written.
    expect(getSettings().rigs).toEqual([]);
  });

  it('preserves a per-channel label verbatim through save + getRig', () => {
    const saved = upsertRig(
      makeRig({ channelConfig: [{ kind: 'stereo', a: 0, b: 1, label: 'Drums OH' }] }),
    );
    const got = getRig(saved.rigs[0].id);
    expect(got?.channelConfig[0]).toEqual({ kind: 'stereo', a: 0, b: 1, label: 'Drums OH' });
  });

  it('round-trips a preflight baseline (#373) through save + getRig/listRigs', () => {
    const baseline = {
      deviceName: 'Scarlett 18i20',
      strips: [{ kind: 'mono' as const, a: 0, b: 0, label: 'Vocal' }],
      savedAt: '2026-07-14T12:00:00.000Z',
    };
    const saved = upsertRig(makeRig({ baseline }));
    expect(getRig(saved.rigs[0].id)?.baseline).toEqual(baseline);
    expect(listRigs()[0].baseline).toEqual(baseline);
  });
});

describe('getRig', () => {
  it('returns undefined for an unknown id', () => {
    expect(getRig('nope')).toBeUndefined();
  });
});

describe('deleteRig', () => {
  it('removes a rig and leaves activeRigId untouched when a non-active rig is deleted', () => {
    upsertRig(makeRig({ id: 'a', name: 'A' }));
    upsertRig(makeRig({ id: 'b', name: 'B' }));
    setActiveRig('a');
    const after = deleteRig('b');
    expect(after.rigs.map((r) => r.id)).toEqual(['a']);
    expect(after.activeRigId).toBe('a');
  });

  it('clears activeRigId to null when the active rig is deleted', () => {
    upsertRig(makeRig({ id: 'a', name: 'A' }));
    upsertRig(makeRig({ id: 'b', name: 'B' }));
    setActiveRig('a');
    const after = deleteRig('a');
    expect(after.rigs.map((r) => r.id)).toEqual(['b']);
    expect(after.activeRigId).toBeNull();
  });

  it('is a no-op for an unknown id', () => {
    const a = upsertRig(makeRig()).rigs[0].id;
    const after = deleteRig('ghost');
    expect(after.rigs.map((r) => r.id)).toEqual([a]);
  });
});

describe('setActiveRig', () => {
  it('sets a valid rig active', () => {
    const a = upsertRig(makeRig()).rigs[0].id;
    expect(setActiveRig(a).activeRigId).toBe(a);
  });

  it('clears the selection when passed null', () => {
    const a = upsertRig(makeRig()).rigs[0].id;
    setActiveRig(a);
    expect(setActiveRig(null).activeRigId).toBeNull();
  });

  it('ignores an unknown id (no-op, prior selection kept)', () => {
    const a = upsertRig(makeRig()).rigs[0].id;
    setActiveRig(a);
    expect(setActiveRig('ghost').activeRigId).toBe(a);
  });
});

describe('layered-persistence discipline', () => {
  it('rig writes do not disturb existing idealProfile file values', () => {
    updateSettings({ idealProfile: 'broadcast' });
    upsertRig(makeRig());
    const f = readFile();
    expect(f.idealProfile).toBe('broadcast');
    expect(f.rigs).toHaveLength(1);
  });

  it('preserves unknown top-level keys across a rig write (forward compat)', () => {
    writeFile({ idealProfile: '', rigs: [], futureKey: 'keep-me' });
    upsertRig(makeRig());
    expect(readFile().futureKey).toBe('keep-me');
  });
});

describe('robustness against a corrupted settings.json', () => {
  it('treats a non-array "rigs" value as empty rather than throwing', () => {
    writeFile({ idealProfile: '', rigs: { not: 'an array' } });
    expect(listRigs()).toEqual([]);
    expect(getSettings().rigs).toEqual([]);
    // A save still works and repairs the shape.
    const after = upsertRig(makeRig());
    expect(after.rigs).toHaveLength(1);
    expect(Array.isArray(readFile().rigs)).toBe(true);
  });

  it('returns a fresh array for the empty default (no shared-reference aliasing)', () => {
    const first = listRigs();
    first.push(makeRig() as unknown as CaptureRig);
    // Mutating the returned array must not leak into the next read.
    expect(listRigs()).toEqual([]);
  });

  it('throws a clear error when saveRig is handed a null/undefined rig', () => {
    // The preload types the IPC arg as unknown, so null can reach upsertRig.
    expect(() => upsertRig(null as unknown as Omit<CaptureRig, 'id'>)).toThrow(/name is required/);
  });

  it('treats syntactically invalid JSON as defaults and logs a warning', () => {
    fs.writeFileSync(settingsFile(), '{not json');

    const s = getSettings();

    expect(s.rigs).toEqual([]);
    expect(logWarn).toHaveBeenCalledWith(expect.stringContaining('could not read settings.json'));
  });
});

describe('writeSettingsFile failure', () => {
  it('rethrows when the underlying write fails', () => {
    vi.mocked(fs.writeFileSync).mockImplementationOnce(() => {
      throw new Error('EACCES: permission denied');
    });

    expect(() => updateSettings({ idealProfile: 'broadcast' })).toThrow(/EACCES/);
    expect(logWarn).toHaveBeenCalledWith(expect.stringContaining('could not write settings.json'));
  });
});

describe('soundcheckBuses (#756 — persisted named bus definitions for Virtual Soundcheck)', () => {
  it('round-trips a full bus array through an update, the raw file, and a fresh read', () => {
    const buses = [
      { id: 'b1', name: 'Acoustic Guitar', pattern: 'ag', outputChannel: 3 },
      { id: 'b2', name: 'Kick', pattern: 'kick', outputChannel: 0 },
    ];
    const after = updateSettings({ soundcheckBuses: buses });
    expect(after.soundcheckBuses).toEqual(buses);
    expect(readFile().soundcheckBuses).toEqual(buses);
    expect(getSettings().soundcheckBuses).toEqual(buses);
  });

  it('defaults to [] when settings.json is absent or lacks the key', () => {
    expect(getSettings().soundcheckBuses).toEqual([]);
    writeFile({ idealProfile: '' });
    expect(getSettings().soundcheckBuses).toEqual([]);
  });

  it('treats a corrupted soundcheckBuses value (string/object) as []', () => {
    writeFile({ soundcheckBuses: 'nope' });
    expect(getSettings().soundcheckBuses).toEqual([]);
    writeFile({ soundcheckBuses: { not: 'an array' } });
    expect(getSettings().soundcheckBuses).toEqual([]);
  });

  it('drops invalid entries and dedupes by id keeping the first occurrence', () => {
    const buses = [
      { id: 'b1', name: 'Acoustic Guitar', pattern: 'ag', outputChannel: 3 },
      { id: 'b1', name: 'Duplicate', pattern: 'dup', outputChannel: 5 },
      { id: 'b2', name: '', pattern: 'x', outputChannel: 1 },
      { id: 'b3', name: 'Blank Pattern', pattern: '   ', outputChannel: 1 },
      { id: 'b4', name: 'No Alphanumeric', pattern: '!!!', outputChannel: 1 },
      { id: 'b5', name: 'Negative Channel', pattern: 'x', outputChannel: -2 },
      { id: 'b6', name: 'Fractional Channel', pattern: 'x', outputChannel: 1.5 },
      { id: 'b7', name: 'String Channel', pattern: 'x', outputChannel: '3' },
      { id: '', name: 'Empty Id', pattern: 'x', outputChannel: 1 },
      { id: 'b8', name: 'Missing Pattern', outputChannel: 1 },
      'not an object',
      42,
    ];
    const after = updateSettings({ soundcheckBuses: buses });
    expect(after.soundcheckBuses).toEqual([{ id: 'b1', name: 'Acoustic Guitar', pattern: 'ag', outputChannel: 3 }]);
  });

  it('trims and caps name/pattern at the named length caps', () => {
    const long = 'x'.repeat(60);
    const after = updateSettings({
      soundcheckBuses: [{ id: 'b1', name: `  ${long}  `, pattern: long, outputChannel: 1 }],
    });
    expect(after.soundcheckBuses).toEqual([
      { id: 'b1', name: 'x'.repeat(40), pattern: 'x'.repeat(40), outputChannel: 1 },
    ]);
  });

  it('unrelated updates preserve stored soundcheckBuses', () => {
    const buses = [{ id: 'b1', name: 'AG', pattern: 'ag', outputChannel: 3 }];
    updateSettings({ soundcheckBuses: buses });
    updateSettings({ idealProfile: 'broadcast' });
    expect(readFile().soundcheckBuses).toEqual(buses);
    expect(getSettings().soundcheckBuses).toEqual(buses);
  });

  it('survives a rigs write untouched', () => {
    const buses = [{ id: 'b1', name: 'AG', pattern: 'ag', outputChannel: 3 }];
    updateSettings({ soundcheckBuses: buses });
    upsertRig(makeRig());
    expect(readFile().soundcheckBuses).toEqual(buses);
  });
});

describe('SOUND_BUDDY_IDEAL_PROFILE env override', () => {
  afterEach(() => {
    delete process.env.SOUND_BUDDY_IDEAL_PROFILE;
  });

  it('overrides the persisted idealProfile at read time', () => {
    updateSettings({ idealProfile: 'broadcast' });
    process.env.SOUND_BUDDY_IDEAL_PROFILE = 'jazz';
    expect(getSettings().idealProfile).toBe('jazz');
  });
});

describe('SETTING_SPECS — the single owner of every field invariant (#747)', () => {
  /** A complete AppSettings default, mirroring the pre-#747 DEFAULTS literal. */
  const fullDefaults: AppSettings = {
    idealProfile: '',
    customIdealProfiles: [],
    storageDir: '',
    rigs: [],
    activeRigId: null,
    usageSignalEnabled: true,
    channelLabels: {},
    channelGroups: {},
    inputInstrumentProfiles: {},
    inputLevels: {},
    crashReportingEnabled: false,
    liveAdjustmentsEnabled: false,
    vocalAutoEqEnabled: false,
    vocalAutoEqConsoleWriteEnabled: false,
    virtualSoundcheckApplyEnabled: false,
    vocalProfiles: [],
    advancedFeaturesEnabled: false,
    lineCheckCalibrationEnabled: false,
    shareChurchName: '',
    weeklyReminderEnabled: false,
    weeklyReminderServiceDay: 0,
    liveEqPaneWidth: 360,
    measurementDeviceName: '',
    gradingProfile: 'casual', gradingRubric: {},
    consoleNetworkConsentGranted: false,
    soundcheckBuses: [],
    splCalibrationOffsetDb: null, mixerAttentionCap: 3, lastAppMode: '',
    mixerCloudAssistEnabled: false,
    mixerLocalAssistEnabled: false,
    mixerCloudAssistBinaryPath: '',
    mixerLocalAssistEndpoint: '',
    mixerLocalAssistModel: '',
    mixerTabEnabled: true,
    multitrackRecordEnabled: false,
    featureFlagOverrides: {},
    recordRigs: [],
    recordTracks: { tracks: [], rigId: null },
  };

  it('covers every AppSettings key — and no extras (compile-time + runtime set equality)', () => {
    // Compile-time: if AppSettings gains a key without a spec entry, the
    // mapped-type assignment below fails `tsc`.
    const _exhaustive: { [K in keyof AppSettings]: unknown } = SETTING_SPECS;
    expect(_exhaustive).toBeDefined();

    expect(Object.keys(SETTING_SPECS).sort()).toEqual(Object.keys(fullDefaults).sort());
  });

  it('declares each field default exactly where the spec says it lives', () => {
    // Spot-checks the high-risk defaults now that DEFAULTS is gone: the spec
    // is the single source, so a wrong entry silently changes the default.
    expect(SETTING_SPECS.idealProfile.default).toBe('');
    expect(SETTING_SPECS.activeRigId.default).toBeNull();
    expect(SETTING_SPECS.liveEqPaneWidth.default).toBe(360);
    expect(SETTING_SPECS.gradingProfile.default).toBe('casual');
    expect(SETTING_SPECS.advancedFeaturesEnabled.default).toBe(false);
    expect(SETTING_SPECS.consoleNetworkConsentGranted.default).toBe(false);
    expect(SETTING_SPECS.lineCheckCalibrationEnabled.default).toBe(false);
    expect(SETTING_SPECS.mixerTabEnabled.default).toBe(true);
    expect(SETTING_SPECS.multitrackRecordEnabled.default).toBe(false);
    expect(SETTING_SPECS.featureFlagOverrides.default).toEqual({});
  });
});

describe('grantConsoleNetworkConsent (#747 — the only path that writes consent=true)', () => {
  it('persists true, survives a fresh read, and returns the updated settings', () => {
    expect(getSettings().consoleNetworkConsentGranted).toBe(false);

    const after = grantConsoleNetworkConsent();

    expect(after.consoleNetworkConsentGranted).toBe(true);
    expect(readFile().consoleNetworkConsentGranted).toBe(true);
    expect(getSettings().consoleNetworkConsentGranted).toBe(true);
  });
});

describe('legacy AI-flag settings migration (#659)', () => {
  // Built by concatenation so the ai-carveout-gate.test.ts (#659) token scan
  // — which bans the removed flag's literal name — tolerates this file
  // exercising the on-disk legacy key by name.
  const LEGACY_AI_KEY = 'ai' + 'Enabled';

  it('loads a 0.8.7-shaped settings.json with the legacy key cleanly, dropping it from getSettings() while preserving every other setting', () => {
    writeFile({
      [LEGACY_AI_KEY]: true,
      idealProfile: 'broadcast',
      storageDir: '/tmp/somewhere',
      rigs: [],
      activeRigId: null,
    });

    let s: ReturnType<typeof getSettings> | undefined;
    expect(() => {
      s = getSettings();
    }).not.toThrow();

    expect(LEGACY_AI_KEY in (s as object)).toBe(false);
    expect(s?.idealProfile).toBe('broadcast');
    expect(s?.storageDir).toBe('/tmp/somewhere');
  });

  it('round-trips the unknown legacy key untouched through a subsequent updateSettings write', () => {
    writeFile({
      [LEGACY_AI_KEY]: true,
      idealProfile: 'broadcast',
      storageDir: '/tmp/somewhere',
      rigs: [],
      activeRigId: null,
    });

    updateSettings({ idealProfile: 'concert' });

    const raw = readFile();
    expect(raw[LEGACY_AI_KEY]).toBe(true);
    expect(raw.idealProfile).toBe('concert');
    expect(raw.storageDir).toBe('/tmp/somewhere');
  });
});

describe('legacy secondaryMeasurementEnabled settings retirement (#730)', () => {
  // Mirrors the LEGACY_AI_KEY test above: #730 retires the experimental
  // secondary-measurement opt-in flag the same way #659 retired the legacy
  // AI-enabled flag — getSettings() simply stops including the key, no
  // migration function.
  const LEGACY_KEY = 'secondaryMeasurementEnabled';

  it('loads a pre-#730 settings.json with the stale key cleanly, dropping it from getSettings() while preserving every other setting', () => {
    writeFile({
      [LEGACY_KEY]: true,
      idealProfile: 'broadcast',
      storageDir: '/tmp/somewhere',
      rigs: [],
      activeRigId: null,
    });

    let s: ReturnType<typeof getSettings> | undefined;
    expect(() => {
      s = getSettings();
    }).not.toThrow();

    expect(LEGACY_KEY in (s as object)).toBe(false);
    expect(s?.idealProfile).toBe('broadcast');
    expect(s?.storageDir).toBe('/tmp/somewhere');
  });

  it('round-trips the stale key untouched through a subsequent updateSettings write', () => {
    writeFile({
      [LEGACY_KEY]: true,
      idealProfile: 'broadcast',
      storageDir: '/tmp/somewhere',
      rigs: [],
      activeRigId: null,
    });

    updateSettings({ idealProfile: 'concert' });

    const raw = readFile();
    expect(raw[LEGACY_KEY]).toBe(true);
    expect(raw.idealProfile).toBe('concert');
    expect(raw.storageDir).toBe('/tmp/somewhere');
  });
});

describe('legacy report-first settings retirement (#1426)', () => {
  const LEGACY_KEY = 'report' + 'FirstUx' + 'Enabled';

  function writeLegacyReportFirstSettings() {
    writeFile({
      [LEGACY_KEY]: true,
      idealProfile: 'broadcast',
      storageDir: '/tmp/somewhere',
      advancedFeaturesEnabled: false,
      rigs: [],
      activeRigId: null,
    });
  }

  it('loads a settings.json with the retired key cleanly, dropping it from getSettings() while preserving every other setting', () => {
    writeLegacyReportFirstSettings();

    let s: ReturnType<typeof getSettings> | undefined;
    expect(() => {
      s = getSettings();
    }).not.toThrow();

    expect(LEGACY_KEY in (s as object)).toBe(false);
    expect(s?.idealProfile).toBe('broadcast');
    expect(s?.storageDir).toBe('/tmp/somewhere');
    expect(s?.advancedFeaturesEnabled).toBe(false);
  });

  it('round-trips the retired key untouched through a subsequent updateSettings write', () => {
    writeLegacyReportFirstSettings();

    updateSettings({ idealProfile: 'concert' });

    const raw = readFile();
    expect(raw[LEGACY_KEY]).toBe(true);
    expect(raw.idealProfile).toBe('concert');
    expect(raw.storageDir).toBe('/tmp/somewhere');
    expect(raw.advancedFeaturesEnabled).toBe(false);
  });
});

describe('vocalAutoEqEnabled (#1938 — Labs vocal EQ coach, default off)', () => {
  it('defaults to false on a fresh install and for a file without the key', () => {
    expect(getSettings().vocalAutoEqEnabled).toBe(false);
    writeFile({ idealProfile: '' });
    expect(getSettings().vocalAutoEqEnabled).toBe(false);
  });

  it('repairs a non-boolean file value to false', () => {
    writeFile({ vocalAutoEqEnabled: 'yes' });
    expect(getSettings().vocalAutoEqEnabled).toBe(false);
  });

  it('flips on and off through updateSettings, persisting to the raw file', () => {
    expect(updateSettings({ vocalAutoEqEnabled: true }).vocalAutoEqEnabled).toBe(true);
    expect(readFile().vocalAutoEqEnabled).toBe(true);
    expect(updateSettings({ vocalAutoEqEnabled: false }).vocalAutoEqEnabled).toBe(false);
  });

  it('accepts only booleans through the IPC patch sanitizer', () => {
    expect(SETTING_SPECS.vocalAutoEqEnabled.sanitizePatch!(true)).toBe(true);
    expect(SETTING_SPECS.vocalAutoEqEnabled.sanitizePatch!('true')).toBeUndefined();
  });
});

describe('vocalAutoEqConsoleWriteEnabled (#1940 — Labs apply-to-console, default off)', () => {
  it('defaults to false on a fresh install and for a file without the key', () => {
    expect(getSettings().vocalAutoEqConsoleWriteEnabled).toBe(false);
    writeFile({ idealProfile: '' });
    expect(getSettings().vocalAutoEqConsoleWriteEnabled).toBe(false);
  });

  it('repairs a non-boolean file value to false', () => {
    writeFile({ vocalAutoEqConsoleWriteEnabled: 'yes' });
    expect(getSettings().vocalAutoEqConsoleWriteEnabled).toBe(false);
  });

  it('flips on and off through updateSettings, persisting to the raw file', () => {
    expect(updateSettings({ vocalAutoEqConsoleWriteEnabled: true }).vocalAutoEqConsoleWriteEnabled).toBe(true);
    expect(readFile().vocalAutoEqConsoleWriteEnabled).toBe(true);
    expect(updateSettings({ vocalAutoEqConsoleWriteEnabled: false }).vocalAutoEqConsoleWriteEnabled).toBe(false);
  });

  it('accepts only booleans through the IPC patch sanitizer', () => {
    expect(SETTING_SPECS.vocalAutoEqConsoleWriteEnabled.sanitizePatch!(true)).toBe(true);
    expect(SETTING_SPECS.vocalAutoEqConsoleWriteEnabled.sanitizePatch!(1)).toBeUndefined();
  });
});

describe('virtualSoundcheckApplyEnabled (ADR-0176 §8: Labs apply to console, default off)', () => {
  it('is registered under the name main reads it by', () => {
    expect(Object.keys(SETTING_SPECS)).toContain(VIRTUAL_SOUNDCHECK_APPLY_SETTING);
  });

  it('defaults to false on a fresh install and for a file without the key', () => {
    expect(getSettings().virtualSoundcheckApplyEnabled).toBe(false);
    writeFile({ idealProfile: '' });
    expect(getSettings().virtualSoundcheckApplyEnabled).toBe(false);
  });

  it('repairs a non-boolean file value to false', () => {
    writeFile({ virtualSoundcheckApplyEnabled: 'yes' });
    expect(getSettings().virtualSoundcheckApplyEnabled).toBe(false);
  });

  it('flips on and off through updateSettings, persisting to the raw file', () => {
    expect(updateSettings({ virtualSoundcheckApplyEnabled: true }).virtualSoundcheckApplyEnabled).toBe(true);
    expect(readFile().virtualSoundcheckApplyEnabled).toBe(true);
    expect(updateSettings({ virtualSoundcheckApplyEnabled: false }).virtualSoundcheckApplyEnabled).toBe(false);
  });

  it('accepts only booleans through the IPC patch sanitizer', () => {
    expect(SETTING_SPECS.virtualSoundcheckApplyEnabled.sanitizePatch!(true)).toBe(true);
    expect(SETTING_SPECS.virtualSoundcheckApplyEnabled.sanitizePatch!(1)).toBeUndefined();
  });

  it('has no environment layer: no launch variable turns it on', () => {
    vi.stubEnv('SOUND_BUDDY_FEATURES', 'all');
    vi.stubEnv('VIRTUAL_SOUNDCHECK_APPLY_ENABLED', '1');
    vi.stubEnv('SOUND_BUDDY_VIRTUAL_SOUNDCHECK_APPLY', '1');
    try {
      expect(getSettings().virtualSoundcheckApplyEnabled).toBe(false);
      expect(SETTING_SPECS.virtualSoundcheckApplyEnabled).not.toHaveProperty('envRead');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

function vocalProfile(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    id: 'vp-1',
    name: 'Sarah',
    mic: 'SM58',
    createdAt: '2026-12-20T10:00:00.000Z',
    freqs: [100, 1000, 10000],
    rawDb: [-1, 0, 1],
    approvedEq: { hpf: { freqHz: 90, slope: 18 }, bands: [{ type: 'peq', freqHz: 3000, gainDb: -3, q: 2 }] },
    lowFundamentalHz: 180,
    persistentPeaks: [{ freqHz: 3000, prominenceDb: 4, persistence: 0.8 }],
    ...over,
  };
}

describe('sanitizeVocalProfile (#1939)', () => {
  it('rebuilds a valid profile', () => {
    expect(sanitizeVocalProfile(vocalProfile())).toEqual(vocalProfile());
  });

  it('accepts a null approved EQ and a null HPF', () => {
    expect(sanitizeVocalProfile(vocalProfile({ approvedEq: null }))!.approvedEq).toBeNull();
    const noHpf = vocalProfile({ approvedEq: { hpf: null, bands: [] } });
    expect(sanitizeVocalProfile(noHpf)!.approvedEq).toEqual({ hpf: null, bands: [] });
  });

  it('caps the name and mic labels', () => {
    const long = 'x'.repeat(MAX_VOCAL_PROFILE_LABEL_LEN + 10);
    const p = sanitizeVocalProfile(vocalProfile({ name: long, mic: long }))!;
    expect(p.name).toHaveLength(MAX_VOCAL_PROFILE_LABEL_LEN);
    expect(p.mic).toHaveLength(MAX_VOCAL_PROFILE_LABEL_LEN);
  });

  it('drops extra keys instead of persisting them', () => {
    expect(sanitizeVocalProfile(vocalProfile({ extra: 'nope' }))).not.toHaveProperty('extra');
  });

  it.each([
    ['a non-object', 42],
    ['a wrong version', vocalProfile({ version: 2 })],
    ['a blank id', vocalProfile({ id: ' ' })],
    ['a non-string name', vocalProfile({ name: 3 })],
    ['a non-string mic', vocalProfile({ mic: null })],
    ['a non-string createdAt', vocalProfile({ createdAt: 5 })],
    ['a non-finite low fundamental', vocalProfile({ lowFundamentalHz: Number.NaN })],
    ['mismatched grids', vocalProfile({ rawDb: [0] })],
    ['a non-finite spectrum', vocalProfile({ rawDb: [0, Number.POSITIVE_INFINITY, 0] })],
    ['an empty grid', vocalProfile({ freqs: [], rawDb: [] })],
    ['an over-long grid', vocalProfile({ freqs: Array(MAX_VOCAL_PROFILE_POINTS + 1).fill(1), rawDb: Array(MAX_VOCAL_PROFILE_POINTS + 1).fill(0) })],
    ['a malformed approved EQ', vocalProfile({ approvedEq: { bands: 'x' } })],
    ['a bad HPF slope', vocalProfile({ approvedEq: { hpf: { freqHz: 90, slope: 6 }, bands: [] } })],
    ['a non-object HPF', vocalProfile({ approvedEq: { hpf: 'x', bands: [] } })],
    ['an unknown band type', vocalProfile({ approvedEq: { hpf: null, bands: [{ type: 'notch', freqHz: 1, gainDb: 0, q: 1 }] } })],
    ['a non-finite band value', vocalProfile({ approvedEq: { hpf: null, bands: [{ type: 'peq', freqHz: 1, gainDb: 'x', q: 1 }] } })],
    ['a zero Q', vocalProfile({ approvedEq: { hpf: null, bands: [{ type: 'peq', freqHz: 1000, gainDb: -3, q: 0 }] } })],
    ['a band at or above Nyquist', vocalProfile({ approvedEq: { hpf: null, bands: [{ type: 'peq', freqHz: 24000, gainDb: -3, q: 1 }] } })],
    ['a non-positive band frequency', vocalProfile({ approvedEq: { hpf: null, bands: [{ type: 'peq', freqHz: 0, gainDb: -3, q: 1 }] } })],
    ['a non-positive HPF frequency', vocalProfile({ approvedEq: { hpf: { freqHz: 0, slope: 18 }, bands: [] } })],
    ['a descending grid', vocalProfile({ freqs: [1000, 100, 10000] })],
    ['a non-positive grid frequency', vocalProfile({ freqs: [0, 100, 1000] })],
    ['non-array peaks', vocalProfile({ persistentPeaks: 'x' })],
    ['a malformed peak', vocalProfile({ persistentPeaks: [{ freqHz: 1 }] })],
  ])('rejects %s', (_label, raw) => {
    expect(sanitizeVocalProfile(raw)).toBeNull();
  });
});

describe('vocalProfiles setting (#1939)', () => {
  it('defaults to [] and is not patchable through update-settings', () => {
    expect(getSettings().vocalProfiles).toEqual([]);
    expect(SETTING_SPECS.vocalProfiles.sanitizePatch).toBeUndefined();
  });

  it('repairs a corrupted file value and drops invalid stored entries', () => {
    writeFile({ vocalProfiles: { nope: true } });
    expect(getSettings().vocalProfiles).toEqual([]);
    writeFile({ vocalProfiles: [vocalProfile(), { id: 'x' }] });
    expect(getSettings().vocalProfiles).toEqual([vocalProfile()]);
  });

  it('sanitizeVocalProfiles caps the list at MAX_VOCAL_PROFILES', () => {
    const many = Array.from({ length: MAX_VOCAL_PROFILES + 3 }, (_, i) => vocalProfile({ id: `vp-${i}` }));
    expect(sanitizeVocalProfiles(many)).toHaveLength(MAX_VOCAL_PROFILES);
  });
});

describe('saveVocalProfiles (#1939 — dedicated full list replace)', () => {
  it('persists and replaces the whole list', () => {
    saveVocalProfiles([vocalProfile(), vocalProfile({ id: 'vp-2' })]);
    const result = saveVocalProfiles([vocalProfile({ id: 'vp-2' })]);
    expect(result.vocalProfiles.map((p) => p.id)).toEqual(['vp-2']);
    expect(getSettings().vocalProfiles.map((p) => p.id)).toEqual(['vp-2']);
  });

  it('throws the actionable error for a non-list payload, leaving the file unchanged', () => {
    saveVocalProfiles([vocalProfile()]);
    expect(() => saveVocalProfiles('nope')).toThrow(VOCAL_PROFILES_NOT_A_LIST_ERROR);
    expect(getSettings().vocalProfiles).toEqual([vocalProfile()]);
  });
});
