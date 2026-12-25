// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  DEFAULT_STORAGE_PATH,
  RECORDING_FOLDER_LABEL,
  RECORDING_FOLDER_MISSING_NOTE,
  loadStorageSeed,
  storageFolderDisplay,
  commitStorageDir,
  chooseStorageFolder,
  shouldShowFolderMissingNote,
  recordingFolderView,
  applyStorageFolderAction,
  type StorageSeed,
} from './storage-settings';
import { createSettingsStore } from './stores/settingsStore';
import { createMockSoundBuddy } from './mock-sound-buddy';
import type { AppSettings, StorageUsage } from '../../electron/ipc/api';

const LOADED_SETTINGS: AppSettings = {
  idealProfile: '',
  customIdealProfiles: [],
  storageDir: '',
  rigs: [],
  activeRigId: null,
  usageSignalEnabled: false,
  channelLabels: {},
  channelGroups: {},
  inputInstrumentProfiles: {},
  crashReportingEnabled: false,
  liveAdjustmentsEnabled: false,
  vocalAutoEqEnabled: false,
  vocalAutoEqConsoleWriteEnabled: false,
  virtualSoundcheckApplyEnabled: false,
  vocalProfiles: [],
  advancedFeaturesEnabled: true,
  lineCheckCalibrationEnabled: false,
  shareChurchName: '',
  weeklyReminderEnabled: false,
  weeklyReminderServiceDay: 0,
  liveEqPaneWidth: 360,
  measurementDeviceName: '',
  gradingProfile: 'casual', gradingRubric: {},
  consoleNetworkConsentGranted: false,
  soundcheckBuses: [],
  splCalibrationOffsetDb: null, mixerAttentionCap: 3, mixerCloudAssistEnabled: false, mixerLocalAssistEnabled: false, mixerCloudAssistBinaryPath: '', mixerLocalAssistEndpoint: '', mixerLocalAssistModel: '', mixerTabEnabled: true, multitrackRecordEnabled: false, featureFlagOverrides: {}, recordRigs: [], recordTracks: { tracks: [], rigId: null }, lastAppMode: '',
};

describe('storageFolderDisplay', () => {
  it('returns defaultPath when settings is null', () => {
    expect(storageFolderDisplay(null, '/default')).toBe('/default');
  });

  it('returns defaultPath when storageDir is empty', () => {
    expect(storageFolderDisplay({ ...LOADED_SETTINGS, storageDir: '' }, '/default')).toBe('/default');
  });

  it('returns defaultPath when storageDir is whitespace-only', () => {
    expect(storageFolderDisplay({ ...LOADED_SETTINGS, storageDir: '   ' }, '/default')).toBe('/default');
  });

  it('returns the configured folder verbatim when storageDir is set', () => {
    expect(storageFolderDisplay({ ...LOADED_SETTINGS, storageDir: '/Volumes/Audio' }, '/default')).toBe(
      '/Volumes/Audio'
    );
  });
});

describe('commitStorageDir', () => {
  it('sends the chosen path to updateSettings', async () => {
    const mock = createMockSoundBuddy({
      updateSettings: async (patch) => {
        mock.calls.push({ method: 'updateSettings', args: [patch] });
        return { ...LOADED_SETTINGS, storageDir: '/tmp/chosen' };
      },
    });
    const store = createSettingsStore(() => mock.api);

    await commitStorageDir(store, '/tmp/chosen');

    expect(mock.calls).toContainEqual({ method: 'updateSettings', args: [{ storageDir: '/tmp/chosen' }] });
    expect(store.getState().settings?.storageDir).toBe('/tmp/chosen');
  });

  it('sends an empty string when resetting to default', async () => {
    const mock = createMockSoundBuddy({
      updateSettings: async (patch) => {
        mock.calls.push({ method: 'updateSettings', args: [patch] });
        return { ...LOADED_SETTINGS, storageDir: '' };
      },
    });
    const store = createSettingsStore(() => mock.api);

    await commitStorageDir(store, '');

    expect(mock.calls).toContainEqual({ method: 'updateSettings', args: [{ storageDir: '' }] });
    expect(store.getState().settings?.storageDir).toBe('');
  });
});

describe('chooseStorageFolder', () => {
  it('persists the picked path when the dialog resolves a folder', async () => {
    const mock = createMockSoundBuddy({
      updateSettings: async (patch) => {
        mock.calls.push({ method: 'updateSettings', args: [patch] });
        return { ...LOADED_SETTINGS, storageDir: '/picked/folder' };
      },
    });
    const store = createSettingsStore(() => mock.api);

    await chooseStorageFolder({ openDirDialog: async () => '/picked/folder' }, store);

    const calls = mock.calls.filter((c) => c.method === 'updateSettings');
    expect(calls).toEqual([{ method: 'updateSettings', args: [{ storageDir: '/picked/folder' }] }]);
  });

  it('does nothing when the dialog is cancelled (resolves null)', async () => {
    const mock = createMockSoundBuddy({
      updateSettings: async (patch) => {
        mock.calls.push({ method: 'updateSettings', args: [patch] });
        return LOADED_SETTINGS;
      },
    });
    const store = createSettingsStore(() => mock.api);

    await chooseStorageFolder({ openDirDialog: async () => null }, store);

    expect(mock.calls.some((c) => c.method === 'updateSettings')).toBe(false);
  });
});

describe('loadStorageSeed', () => {
  it('reports usage when the storage folder exists', async () => {
    const usage: StorageUsage = { path: '/loaded', isDefault: false, defaultPath: '/default', bytes: 123, human: '123 B', exists: true };
    const seed = await loadStorageSeed({ getStorageUsage: async () => usage });
    expect(seed).toEqual({ defaultPath: '/default', usageText: 'Using 123 B on this Mac — no limit.', folderMissing: false });
  });

  it('reports the nothing-recorded copy when the folder does not exist yet', async () => {
    const usage: StorageUsage = { path: '/loaded', isDefault: true, defaultPath: '/default', bytes: 0, human: '0 B', exists: false };
    const seed = await loadStorageSeed({ getStorageUsage: async () => usage });
    expect(seed.usageText).toBe('Nothing recorded yet — no limit on how much you can store.');
  });

  it('falls back to DEFAULT_STORAGE_PATH when defaultPath is empty', async () => {
    const usage: StorageUsage = { path: '', isDefault: true, defaultPath: '', bytes: 0, human: '0 B', exists: false };
    const seed = await loadStorageSeed({ getStorageUsage: async () => usage });
    expect(seed.defaultPath).toBe(DEFAULT_STORAGE_PATH);
  });

  it('returns empty usage text when the API resolves falsy', async () => {
    const seed = await loadStorageSeed({ getStorageUsage: async () => undefined as unknown as StorageUsage });
    expect(seed).toEqual({ defaultPath: DEFAULT_STORAGE_PATH, usageText: '', folderMissing: false });
  });

  it('returns empty usage text when the API throws, and logs the failure', async () => {
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const seed = await loadStorageSeed({
      getStorageUsage: async () => {
        throw new TypeError('disk read failed');
      },
    });
    expect(seed).toEqual({ defaultPath: DEFAULT_STORAGE_PATH, usageText: '', folderMissing: false });
    expect(debug).toHaveBeenCalledWith('get-storage-usage', { action: 'load', code: 'TypeError' });
    debug.mockRestore();
  });

  it('flags a configured folder that is gone (not default, does not exist)', async () => {
    const usage: StorageUsage = { path: '/Volumes/Gone', isDefault: false, defaultPath: '/default', bytes: 0, human: '0 B', exists: false };
    const seed = await loadStorageSeed({ getStorageUsage: async () => usage });
    expect(seed.folderMissing).toBe(true);
  });

  it('does not flag a never used default folder', async () => {
    const usage: StorageUsage = { path: '/default', isDefault: true, defaultPath: '/default', bytes: 0, human: '0 B', exists: false };
    const seed = await loadStorageSeed({ getStorageUsage: async () => usage });
    expect(seed.folderMissing).toBe(false);
  });
});

function usageOf(overrides: Partial<StorageUsage>): StorageUsage {
  return { path: '/p', isDefault: false, defaultPath: '/default', bytes: 0, human: '0 B', exists: true, ...overrides };
}

describe('shouldShowFolderMissingNote', () => {
  it('is false with no usage report', () => {
    expect(shouldShowFolderMissingNote(null)).toBe(false);
  });

  it('is true only for a configured folder that does not exist', () => {
    expect(shouldShowFolderMissingNote(usageOf({ isDefault: false, exists: false }))).toBe(true);
  });

  it('is false for a configured folder that exists', () => {
    expect(shouldShowFolderMissingNote(usageOf({ isDefault: false, exists: true }))).toBe(false);
  });

  it('is false for the default folder whether or not it exists yet', () => {
    expect(shouldShowFolderMissingNote(usageOf({ isDefault: true, exists: false }))).toBe(false);
    expect(shouldShowFolderMissingNote(usageOf({ isDefault: true, exists: true }))).toBe(false);
  });
});

describe('recordingFolderView', () => {
  const seed = (folderMissing: boolean): StorageSeed => ({ defaultPath: '/default', usageText: '', folderMissing });

  it('shows the default folder as default with no note when nothing is configured', () => {
    expect(recordingFolderView(null, seed(false))).toEqual({ path: '/default', isDefault: true, showMissingNote: false });
  });

  it('never shows the missing note while the effective folder is the default (stale usage report)', () => {
    expect(recordingFolderView({ ...LOADED_SETTINGS, storageDir: '' }, seed(true)).showMissingNote).toBe(false);
  });

  it('shows a configured folder as not default', () => {
    const view = recordingFolderView({ ...LOADED_SETTINGS, storageDir: '/Volumes/Audio' }, seed(false));
    expect(view).toEqual({ path: '/Volumes/Audio', isDefault: false, showMissingNote: false });
  });

  it('shows the missing note for a configured folder the usage report says is gone', () => {
    const view = recordingFolderView({ ...LOADED_SETTINGS, storageDir: '/Volumes/Audio' }, seed(true));
    expect(view.showMissingNote).toBe(true);
  });

  it('treats a configured folder equal to the default path as default', () => {
    const view = recordingFolderView({ ...LOADED_SETTINGS, storageDir: '/default' }, seed(true));
    expect(view).toEqual({ path: '/default', isDefault: true, showMissingNote: false });
  });
});

describe('applyStorageFolderAction', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const MISSING_USAGE: StorageUsage = { path: '/Volumes/Gone', isDefault: false, defaultPath: '/default', bytes: 0, human: '0 B', exists: false };

  function setup(openDirDialog: () => Promise<string | null>) {
    const order: string[] = [];
    const mock = createMockSoundBuddy({
      updateSettings: async (patch) => {
        order.push('updateSettings');
        mock.calls.push({ method: 'updateSettings', args: [patch] });
        return { ...LOADED_SETTINGS, ...patch } as AppSettings;
      },
      getStorageUsage: async () => {
        order.push('getStorageUsage');
        return MISSING_USAGE;
      },
    });
    const store = createSettingsStore(() => mock.api);
    const api = { openDirDialog, getStorageUsage: mock.api.getStorageUsage };
    return { mock, store, api, order };
  }

  it('choose: persists the picked folder, then reloads the usage readout', async () => {
    const { mock, store, api, order } = setup(async () => '/picked');
    const seed = await applyStorageFolderAction(api, store, 'choose');
    expect(mock.calls).toContainEqual({ method: 'updateSettings', args: [{ storageDir: '/picked' }] });
    expect(store.getState().settings?.storageDir).toBe('/picked');
    expect(order).toEqual(['updateSettings', 'getStorageUsage']);
    expect(seed.folderMissing).toBe(true);
  });

  it('choose: a cancelled picker writes nothing but still reloads the readout', async () => {
    const { mock, store, api, order } = setup(async () => null);
    await applyStorageFolderAction(api, store, 'choose');
    expect(mock.calls.some((c) => c.method === 'updateSettings')).toBe(false);
    expect(order).toEqual(['getStorageUsage']);
  });

  it('default: clears storageDir, then reloads the readout', async () => {
    const { mock, store, api, order } = setup(async () => '/unused');
    await applyStorageFolderAction(api, store, 'default');
    expect(mock.calls).toContainEqual({ method: 'updateSettings', args: [{ storageDir: '' }] });
    expect(order).toEqual(['updateSettings', 'getStorageUsage']);
  });

  it('choose: a failing picker logs, writes nothing, and still reloads the readout', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { mock, store, api, order } = setup(async () => {
      throw new RangeError('dialog failed');
    });
    const seed = await applyStorageFolderAction(api, store, 'choose');
    expect(warn).toHaveBeenCalledWith('storage-folder', { action: 'choose', code: 'RangeError' });
    expect(mock.calls.some((c) => c.method === 'updateSettings')).toBe(false);
    expect(order).toEqual(['getStorageUsage']);
    expect(seed.defaultPath).toBe('/default');
  });

  it('logs a non Error rejection with an unknown code', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { api, store } = setup(() => Promise.reject('nope'));
    await applyStorageFolderAction(api, store, 'choose');
    expect(warn).toHaveBeenCalledWith('storage-folder', { action: 'choose', code: 'unknown' });
  });
});

describe('recording folder copy', () => {
  const DASHES = /[-\u2013\u2014]/;

  it('keeps the shared label and the missing note free of dashes', () => {
    for (const copy of [RECORDING_FOLDER_LABEL, RECORDING_FOLDER_MISSING_NOTE]) {
      expect(copy.trim().length).toBeGreaterThan(0);
      expect(copy).not.toMatch(DASHES);
    }
  });
});
