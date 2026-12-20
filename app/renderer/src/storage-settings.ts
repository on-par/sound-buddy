// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Pure storage-settings logic for the unified Settings modal (#204). Port of
// inline-app.js's imperative Storage dialog (#91) — module-level mutable
// state (`storagePendingDir` / `storageDefaultPath` / `storageLoadedPath`)
// becomes explicit params/returns so SettingsPanel.tsx can drive it as React
// state instead.

import type { StoreApi, UseBoundStore } from 'zustand';
import type { AppSettings, DialogApi, StorageApi, StorageUsage } from '../../electron/ipc/api';
import type { SettingsState } from './stores/settingsStore';

export type SettingsStoreHandle = UseBoundStore<StoreApi<SettingsState>>;

export const DEFAULT_STORAGE_PATH = '~/Music/Sound Buddy';

// One label for the storageDir row in both Settings > General and Settings >
// Storage: it is the same value, so it carries the same name in both places.
export const RECORDING_FOLDER_LABEL = 'Recording folder';

// Shown when the configured folder is gone or its drive is unplugged. Takes
// then fall back to the platform default (start-record-take's fallback).
export const RECORDING_FOLDER_MISSING_NOTE =
  'Reconnect this folder or choose another. Takes save to the default folder until then.';

export interface StorageSeed {
  defaultPath: string;
  usageText: string;
  // A configured (non default) folder that does not exist on disk right now.
  folderMissing: boolean;
}

const EMPTY_SEED_TEXT = '';

function errorCode(err: unknown): string {
  return err instanceof Error ? err.name : 'unknown';
}

// get-storage-usage reports `exists: false` for a default folder nobody has
// recorded into yet, too, so only a configured folder that is missing counts.
export function shouldShowFolderMissingNote(usage: StorageUsage | null): boolean {
  return !!usage && !usage.isDefault && !usage.exists;
}

export interface RecordingFolderView {
  path: string;
  isDefault: boolean;
  showMissingNote: boolean;
}

// The row view model shared by the General and Storage recording folder rows.
// The path is derived from the persisted setting (so it updates the moment a
// choice commits); the missing note also requires the effective folder to be
// non default, so a usage report that predates a "Use default" never shows it.
export function recordingFolderView(settings: AppSettings | null, seed: StorageSeed): RecordingFolderView {
  const path = storageFolderDisplay(settings, seed.defaultPath);
  const isDefault = path === seed.defaultPath;
  return { path, isDefault, showMissingNote: !isDefault && seed.folderMissing };
}

// The storage folder's displayed path (#1019) — derived from the persisted
// setting, not from a staged value, so it updates as soon as a choice commits.
// An empty/whitespace storageDir means "platform default", the same convention
// LiveSourceSettings.tsx uses.
export function storageFolderDisplay(settings: AppSettings | null, defaultPath: string): string {
  const dir = settings?.storageDir ?? '';
  return dir.trim() ? dir : defaultPath;
}

// Persists a storage-folder choice immediately (#1019) — '' means "use the
// platform default". Same single-key-patch shape as commitInstantSetting.
export function commitStorageDir(store: SettingsStoreHandle, dir: string): Promise<void> {
  return store.getState().updateSettings({ storageDir: dir });
}

// The Change… interaction: open the existing folder picker and, when the user
// picks a folder (rather than cancelling), persist it right away.
export async function chooseStorageFolder(
  api: Pick<DialogApi, 'openDirDialog'>,
  store: SettingsStoreHandle
): Promise<void> {
  const dir = await api.openDirDialog();
  if (!dir) return;
  await commitStorageDir(store, dir);
}

// Port of openStorageSettings()'s try/catch around getStorageUsage().
export async function loadStorageSeed(api: Pick<StorageApi, 'getStorageUsage'>): Promise<StorageSeed> {
  const fallback: StorageSeed = { defaultPath: DEFAULT_STORAGE_PATH, usageText: EMPTY_SEED_TEXT, folderMissing: false };
  try {
    const u = await api.getStorageUsage();
    if (!u) return fallback;
    const defaultPath = u.defaultPath || DEFAULT_STORAGE_PATH;
    const usageText = u.exists
      ? `Using ${u.human} on this Mac — no limit.`
      : 'Nothing recorded yet — no limit on how much you can store.';
    return { defaultPath, usageText, folderMissing: shouldShowFolderMissingNote(u) };
  } catch (err) {
    console.debug('get-storage-usage', { action: 'load', code: errorCode(err) });
    return fallback;
  }
}

export type StorageFolderAction = 'choose' | 'default';

// The Change and Use default buttons of both recording folder rows (General
// and Storage) run through here, so either row commits the same storageDir and
// both then refresh the usage readout (path, bytes, missing note) the same way.
export async function applyStorageFolderAction(
  api: Pick<DialogApi, 'openDirDialog'> & Pick<StorageApi, 'getStorageUsage'>,
  store: SettingsStoreHandle,
  action: StorageFolderAction
): Promise<StorageSeed> {
  try {
    if (action === 'choose') await chooseStorageFolder(api, store);
    else await commitStorageDir(store, '');
  } catch (err) {
    console.warn('storage-folder', { action, code: errorCode(err) });
  }
  return loadStorageSeed(api);
}
