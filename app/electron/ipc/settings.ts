// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// App-settings domain (#225 split of the former monolithic ipc.ts): behavior
// flags, storage location, capture rigs, native file/dir dialogs, and the
// file:// URL bridge the sandboxed preload needs for the playback transport.

import { ipcMain, dialog, BrowserWindow } from 'electron';
import * as fs from 'fs';
import { pathToFileURL } from 'url';
import { resolveAppVersion } from '../app-version';
import { resolveAppFeatureFlags } from '../feature-flags';
import { logWarn } from '../logger';
import { recordTelemetryEvent, clearTelemetryState } from '../telemetry';
import { scheduleWeeklyReminder } from '../weekly-reminder';
import {
  getSettings,
  updateSettings,
  listRigs,
  upsertRig,
  deleteRig,
  setActiveRig,
  saveCustomIdealProfiles,
  saveVocalProfiles,
  saveRecordRigs,
  SETTING_SPECS,
  grantConsoleNetworkConsent,
  type AppSettings,
  type CaptureRig,
} from '../settings';
import { isEntitled } from '../license';
import { dirSizeBytes, formatBytes } from '../storage';
import { APP_ROOT, defaultRecordDir, platformDefaultStorageDir } from './shared';
import { OPEN_FILE_FILTERS } from '../audio-types';

const DEFAULT_EXPORT_FILENAME = 'report.png';

/** Thrown by save-record-rigs without the saved-rigs entitlement. */
export const RECORD_RIGS_NOT_ENTITLED_ERROR =
  'Saving record rigs needs a Pro license. Start a trial or enter a license key in Settings.';
const PNG_EXTENSION = '.png';

// The per-field sanitizers moved into settings.ts with SETTING_SPECS (#747);
// re-exported here so existing importers of './settings' (the IPC module) —
// e.g. ipc/settings.test.ts — keep their import path.
export {
  sanitizeChannelLabels,
  sanitizeChannelGroups,
  sanitizeInputInstrumentProfiles,
  sanitizeShareChurchName,
} from '../settings';

// Pure helper behind the save-report-image handler (#368): basename-strips a
// suggested filename (defense-in-depth against a tampered IPC argument — the
// renderer already sanitizes it via report-export.ts's sanitizeCardFilename/
// buildExportFilename) and forces a .png extension so the save dialog always
// offers a valid PNG name, even given a blank or extension-less suggestion.
export function safeExportFilename(name: string): string {
  const parts = name.split(/[\\/]/);
  const basename = parts[parts.length - 1].trim();
  if (basename === '') return DEFAULT_EXPORT_FILENAME;
  return basename.toLowerCase().endsWith(PNG_EXTENSION) ? basename : `${basename}${PNG_EXTENSION}`;
}

export function registerSettingsHandlers(): void {
  // get-app-version — the installed app version, shown in the AI Engineer
  // dialog (#202). Reads package.json directly via resolveAppVersion rather
  // than Electron's own app.getVersion() — see app-version.ts for why.
  ipcMain.handle('get-app-version', () => resolveAppVersion(APP_ROOT));

  // get-settings — read app-behavior flags (ideal profile, storage location,
  // ...). The renderer reads this at boot to hydrate its initial state.
  ipcMain.handle('get-settings', () => getSettings());

  // update-settings — persist a partial settings patch (e.g. the ideal EQ
  // profile the user picks in the spectrum header, PRD 05). The whitelist is
  // generic: a patch key is accepted only if its SETTING_SPECS entry declares
  // sanitizePatch and that sanitizer returns a non-undefined value, so a
  // stray patch can't pollute settings.json. Returns the merged settings so
  // the renderer stays in sync.
  ipcMain.handle('update-settings', (_event, patch: Record<string, unknown>) => {
    const clean: Partial<ReturnType<typeof getSettings>> = {};
    if (patch && typeof patch === 'object') {
      for (const key of Object.keys(patch)) {
        const spec = SETTING_SPECS[key as keyof AppSettings];
        if (!spec?.sanitizePatch) continue;
        // Cast keeps the heterogeneous mapped-type union (one SettingSpec per
        // field) callable under tsc --noEmit; the assignment cast on `clean`
        // below is required because the union's return type isn't a single
        // AppSettings[K].
        const sanitized = (spec.sanitizePatch as (v: unknown) => unknown)(patch[key]);
        if (sanitized !== undefined) (clean as Record<string, unknown>)[key] = sanitized;
      }
    }
    const result = updateSettings(clean);
    // Opting out of telemetry (#474) clears the pending queue and the
    // install id, so a later opt-in starts with a fresh anonymous identity.
    if (clean.usageSignalEnabled === false) clearTelemetryState();
    // Re-arm (or cancel) the local weekly reminder whenever either of its two
    // keys changes — turning the toggle off clears the pending timer (#268).
    if (clean.weeklyReminderEnabled !== undefined || clean.weeklyReminderServiceDay !== undefined) {
      scheduleWeeklyReminder();
    }
    return result;
  });

  // get-feature-flags — #1520: the non-hedgehog workspace gate
  // (Directory/Session/Console/Build Guide/Ring Out/Report Card/Mixer/...).
  // Resolved fresh on every call from DEFAULT_FEATURE_FLAGS, the persisted
  // featureFlagOverrides (Settings ▸ Labs) and multitrackRecordEnabled, then
  // a launch-time SOUND_BUDDY_FEATURES override, which wins.
  ipcMain.handle('get-feature-flags', () => resolveAppFeatureFlags(process.env, getSettings()));

  // grant-console-network-consent — the ONLY main-side path that writes
  // consoleNetworkConsentGranted=true (ADR-0006 / #747). The generic
  // update-settings patch path above rejects true (the spec's sanitizePatch
  // drops it), so the first-run consent modal's Allow click routes here.
  ipcMain.handle('grant-console-network-consent', () => grantConsoleNetworkConsent());

  // get-storage-usage — where recordings live and how much disk they use (#91).
  // Purely informational: the byte count is shown in Settings, never compared
  // against a quota or used to gate recording. Reports the effective folder
  // (configured storageDir or the ~/Music/Sound Buddy default) so the UI can
  // show the real path even before the user has chosen one.
  ipcMain.handle('get-storage-usage', async () => {
    const dir = defaultRecordDir();
    const isDefault = !getSettings().storageDir?.trim();
    let bytes = 0;
    try {
      bytes = await dirSizeBytes(dir);
    } catch (err) {
      logWarn(`get-storage-usage: ${String(err)}`);
    }
    return {
      path: dir,
      isDefault,
      defaultPath: platformDefaultStorageDir(),
      bytes,
      human: formatBytes(bytes),
      exists: fs.existsSync(dir),
    };
  });

  // Capture rigs (#36) — thin wrappers over the pure CRUD helpers in settings.ts,
  // which own validation and the layered-persistence discipline. Reads stay
  // ungated so a lapsed license keeps saved rigs accessible (#54: user data is
  // never locked); writes are Pro, matching the renderer's gate.
  ipcMain.handle('list-rigs', () => listRigs());
  ipcMain.handle('save-rig', (_event, rig: CaptureRig) => {
    if (!isEntitled('saved-rigs')) throw new Error('Saving rigs requires a Pro license');
    return upsertRig(rig);
  });
  ipcMain.handle('delete-rig', (_event, id: string) => {
    if (!isEntitled('saved-rigs')) throw new Error('Editing rigs requires a Pro license');
    return deleteRig(id);
  });
  ipcMain.handle('set-active-rig', (_event, id: string | null) => setActiveRig(id));

  // Custom ideal EQ curves (#1523) — dedicated CRUD surface, same reads-
  // ungated/writes-Pro split as saved rigs above. Reading/selecting a
  // previously saved curve happens through get-settings (ungated); only
  // authoring goes through this handler.
  ipcMain.handle('save-custom-ideal-profiles', (_event, profiles: unknown) => {
    if (!isEntitled('custom-eq-curves')) {
      throw new Error('Saving custom EQ curves requires a Pro license — start a trial or enter a license key in Settings.');
    }
    return saveCustomIdealProfiles(profiles);
  });

  // Record tab rigs: dedicated full list replace, same reads-ungated /
  // writes-Pro split. Saved rigs are read through get-settings (ungated, so a
  // lapsed license keeps them); only saving goes through here. The generic
  // update-settings path always drops recordRigs.
  ipcMain.handle('save-record-rigs', (_event, rigs: unknown) => {
    if (!isEntitled('saved-rigs')) throw new Error(RECORD_RIGS_NOT_ENTITLED_ERROR);
    return saveRecordRigs(rigs);
  });

  // Vocal profiles (#1939): dedicated full-list replace, validated and capped
  // in settings.ts. Ungated — the vocal EQ coach is a Labs experiment.
  ipcMain.handle('save-vocal-profiles', (_event, profiles: unknown) => saveVocalProfiles(profiles));

  // get-demo-audio lives in ipc/analysis.ts (file-analysis domain); onboarding
  // just needs the dev/e2e switch here alongside the other misc app settings.
  // onboarding-disabled — dev/e2e switch (SOUND_BUDDY_DISABLE_ONBOARDING) that
  // suppresses the first-run welcome overlay (#69) so the e2e harness can drive a
  // deterministic UI without the modal scrim intercepting clicks. Mirrors the
  // SOUND_BUDDY_DISABLE_TRIAL switch honored by license.ts. The overlay stays
  // hidden until this resolves at boot, so there's no scrim flash either way.
  ipcMain.handle('onboarding-disabled', () => process.env.SOUND_BUDDY_DISABLE_ONBOARDING === '1');

  // test-hooks-enabled — dev/e2e switch (SOUND_BUDDY_TEST_HOOKS) gating renderer
  // test hooks (currently window.__soundBuddyTimelineScale, #1294). Same shape as
  // onboarding-disabled above; never set in a shipped build.
  ipcMain.handle('test-hooks-enabled', () => process.env.SOUND_BUDDY_TEST_HOOKS === '1');

  // open-file-dialog
  ipcMain.handle('open-file-dialog', async () => {
    const win = BrowserWindow.getFocusedWindow();
    if (!win) return null;
    const { filePaths } = await dialog.showOpenDialog(win, {
      properties: ['openFile'],
      filters: OPEN_FILE_FILTERS,
    });
    return filePaths[0] ?? null;
  });

  // open-dir-dialog
  ipcMain.handle('open-dir-dialog', async () => {
    const win = BrowserWindow.getFocusedWindow();
    if (!win) return null;
    const { filePaths } = await dialog.showOpenDialog(win, {
      properties: ['openDirectory'],
    });
    return filePaths[0] ?? null;
  });

  // save-report-image (#368) — local-only save of the Export PNG button's
  // rasterized report card. No network anywhere: a native save dialog, then a
  // direct file write of the bytes the renderer already produced.
  ipcMain.handle('save-report-image', async (_event, bytes: Uint8Array, suggestedName: string) => {
    const win = BrowserWindow.getFocusedWindow();
    if (!win) return { saved: false };
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      defaultPath: safeExportFilename(suggestedName),
      filters: [{ name: 'PNG Image', extensions: ['png'] }],
    });
    if (canceled || !filePath) return { saved: false };
    await fs.promises.writeFile(filePath, Buffer.from(bytes));
    recordTelemetryEvent('report_exported');
    return { saved: true, filePath };
  });

  // Playback transport (#180) — a file:// URL an <audio> element can load
  // directly. The sandboxed preload's `url` polyfill lacks pathToFileURL, so
  // this goes through the main process (which has the real Node module). Null
  // when the file is gone (moved/deleted since analysis) so the renderer never
  // points <audio> at a dead path and logs a resource-load error.
  ipcMain.handle('to-file-url', (_event, filePath: string) =>
    fs.existsSync(filePath) ? pathToFileURL(filePath).href : null);
}
