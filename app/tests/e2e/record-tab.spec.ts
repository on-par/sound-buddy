// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { test, expect, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';
import { launchApp, withRetry } from './e2e-helpers';
import { defaultTrackName } from '../../renderer/src/record-take';
import type { AppSettings, SettingsApi, UpdateSettingsPatch } from '../../electron/ipc/api';

// The Record tab (ADR-0170, amending ADR-0160): multitrack recording lives in
// its own mode tab, a take keeps rolling across tab switches, the tab follows
// the record flag (env or setting) and hides for Free users, rigs and the
// active track list survive a relaunch with Hear off, and Settings ▸ General
// sets the recording folder (the same storageDir as Settings ▸ Storage).
//
// IPC is stubbed at the main process boundary like record-tab-screens.spec.ts
// (no stream.py, no playback.py, no mic): list-devices serves a mutable
// fixture with the 32 input Dante Virtual Soundcard, and the record monitor,
// take and take playback handlers only count their calls. start-measurement
// and stop-measurement are launchApp's logging stubs, so a spec can prove the
// Analyze Listen stream is never touched. save-record-rigs, get-settings,
// update-settings and get-storage-usage are the REAL handlers. Assertions are
// on state, attributes, counts and IPC payloads, never on copy. Headless via
// launchApp. Runs under SB_E2E_STUBBED_ONLY=1 CI.
//
// SB_RECORD_SHOTS_DIR=<dir> also writes the Settings ▸ General Recording
// folder screenshot for the PR (the *-screens.spec.ts convention).

const SHOTS_DIR = process.env.SB_RECORD_SHOTS_DIR;
const RESULTS_DIR = path.join(__dirname, '..', '..', 'test-results', `record-tab-${process.pid}`);
const TAKE_DIR = path.join(RESULTS_DIR, 'takes', 'sound-buddy-20261220-100000-000');
const DEFAULT_TAKE_PARENT = '/Users/engineer/Music/Sound Buddy';
// A folder that cannot be created: a volume that is not mounted.
const UNCREATABLE_DIR = '/Volumes/sb-e2e-missing/rec';

interface Device { index: number; name: string; channels: number; default_sr: number }
const BOARD_INPUTS = 8;
const DANTE_INPUTS = 32;
const SMALL_DANTE_INPUTS = 16;
const BOARD: Device = { index: 0, name: 'Board USB', channels: BOARD_INPUTS, default_sr: 48000 };
const UMIK: Device = { index: 1, name: 'UMIK-1', channels: 1, default_sr: 48000 };
const DANTE: Device = { index: 2, name: 'Dante Virtual Soundcard', channels: DANTE_INPUTS, default_sr: 48000 };
const DANTE_KEY = String(DANTE.index);
const BOARD_KEY = String(BOARD.index);

// Tab round trips for the continuity test, and how long each stays on Analyze
// (long enough for the elapsed readout to tick at least once per trip).
const ROUND_TRIPS = 3;
const ANALYZE_DWELL_MS = 1_200;
const MS_PER_SECOND = 1_000;
// The readout floors to whole seconds and repaints once a second.
const ELAPSED_TOLERANCE_SECS = 1;

interface Log {
  devices: Device[];
  monitorStarts: { inputs: { device?: string; channels: string; label: string }[]; hear: boolean }[];
  monitorStops: number;
  takeStarts: { armed?: { device: string; channels: string; label: string }[] }[];
  takeStops: number;
  playbackStarts: number;
  startLive: number;
  usedDefaultDir: boolean;
}

type MeasurementCall = { kind: 'start' | 'stop' };

async function stubRecordIpc(app: ElectronApplication, devices: Device[]): Promise<void> {
  await withRetry(() => app.evaluate(({ ipcMain }, { takeDir, list, defaultParent }) => {
    const g = globalThis as unknown as { __rec: Log };
    g.__rec = {
      devices: list, monitorStarts: [], monitorStops: 0, takeStarts: [], takeStops: 0,
      playbackStarts: 0, startLive: 0, usedDefaultDir: false,
    };
    ipcMain.removeHandler('list-devices');
    ipcMain.handle('list-devices', () => ({ success: true, micAccess: 'granted', devices: g.__rec.devices }));
    ipcMain.removeHandler('start-record-monitor');
    ipcMain.handle('start-record-monitor', (_e, opts: Log['monitorStarts'][number]) => {
      g.__rec.monitorStarts.push(opts);
      return { success: true };
    });
    ipcMain.removeHandler('stop-record-monitor');
    ipcMain.handle('stop-record-monitor', () => { g.__rec.monitorStops += 1; return { success: true }; });
    ipcMain.removeHandler('start-record-take');
    ipcMain.handle('start-record-take', (_e, opts: Log['takeStarts'][number]) => {
      g.__rec.takeStarts.push(opts);
      // What main returns when the configured folder could (or could not) be created.
      return { success: true, recordDir: defaultParent, usedDefaultDir: g.__rec.usedDefaultDir };
    });
    ipcMain.removeHandler('stop-record-take');
    ipcMain.handle('stop-record-take', () => {
      g.__rec.takeStops += 1;
      const nodeFs = process.getBuiltinModule('fs');
      const nodePath = process.getBuiltinModule('path');
      nodeFs.mkdirSync(takeDir, { recursive: true });
      const stem = (sub: string, name: string) => nodePath.join(takeDir, sub, name);
      // One stem per track the take started with, so the take reads complete.
      const started = g.__rec.takeStarts.at(-1)?.armed ?? [];
      return {
        success: true,
        takeDir,
        files: { main: stem('main', '01-main.wav'), measurement: stem('measurement', '01-measurement.wav') },
        armed: started.map((_t, i) => stem('inputs-1', `${String(i + 1).padStart(2, '0')}-track.wav`)),
        playable: true,
        playbackSkipped: [],
      };
    });
    ipcMain.removeHandler('start-take-playback');
    ipcMain.handle('start-take-playback', () => { g.__rec.playbackStarts += 1; return { success: true }; });
    ipcMain.removeHandler('stop-take-playback');
    ipcMain.handle('stop-take-playback', () => ({ success: true }));
    ipcMain.removeHandler('start-live');
    ipcMain.handle('start-live', () => { g.__rec.startLive += 1; return { success: true }; });
  }, { takeDir: TAKE_DIR, list: devices, defaultParent: DEFAULT_TAKE_PARENT }));
}

const recLog = (app: ElectronApplication) => app.evaluate(() => (globalThis as unknown as { __rec: Log }).__rec);
const measurementCalls = (app: ElectronApplication) => app.evaluate(
  () => (globalThis as unknown as { __sbMeasurementCalls?: MeasurementCall[] }).__sbMeasurementCalls ?? [],
);

async function hydrated(window: Page): Promise<void> {
  await window.evaluate(() => (window as unknown as { rendererHydration: Promise<unknown> }).rendererHydration);
}

// Serve a device list and have the renderer read it (a replug, as far as the
// renderer can tell).
async function setDevices(app: ElectronApplication, window: Page, devices: Device[]): Promise<void> {
  await app.evaluate((_e, list) => { (globalThis as unknown as { __rec: Log }).__rec.devices = list; }, devices);
  await window.evaluate(async () => {
    const w = window as unknown as { rendererStores: { liveCapture: { getState(): { loadDevices(): Promise<void> } } } };
    await w.rendererStores.liveCapture.getState().loadDevices();
  });
}

async function appMode(window: Page): Promise<string> {
  return window.evaluate(() => {
    const w = window as unknown as { rendererStores: { liveCapture: { getState(): { appMode: string } } } };
    return w.rendererStores.liveCapture.getState().appMode;
  });
}

async function switchMode(window: Page, mode: string): Promise<void> {
  await window.evaluate((m) => {
    (window as unknown as { modeSwitch: { switchMode(mode: string): void } }).modeSwitch.switchMode(m);
  }, mode);
}

async function persistedSetting<K extends keyof AppSettings>(window: Page, key: K): Promise<AppSettings[K]> {
  return window.evaluate(
    async (k) => (await (window as unknown as { soundBuddy: SettingsApi }).soundBuddy.getSettings())[k],
    key,
  ) as Promise<AppSettings[K]>;
}

// Through the renderer's settings store, so the UI sees the patch too.
async function patchSettings(window: Page, patch: UpdateSettingsPatch): Promise<void> {
  await window.evaluate(async (p) => {
    const w = window as unknown as { rendererStores: { settings: { getState(): { updateSettings(p: object): Promise<void> } } } };
    await w.rendererStores.settings.getState().updateSettings(p);
  }, patch);
}

function readSettingsFile(userDataDir: string): Partial<AppSettings> {
  return JSON.parse(fs.readFileSync(path.join(userDataDir, 'settings.json'), 'utf8')) as Partial<AppSettings>;
}

function seedSettingsFile(userDataDir: string, settings: Partial<AppSettings>): void {
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.writeFileSync(path.join(userDataDir, 'settings.json'), JSON.stringify(settings, null, 2));
}

// Settings ▸ General ▸ Multitrack recording (the setting half of the record flag).
async function setMultitrackSetting(window: Page, on: boolean): Promise<void> {
  await window.locator('#settings-btn').click();
  await window.locator('#settings-tab-btn-general').click();
  await expect(window.locator('#settings-pane-general')).toBeVisible();
  const toggle = window.locator('#multitrack-record-toggle');
  if ((await toggle.isChecked()) !== on) await toggle.click();
  await expect.poll(() => persistedSetting(window, 'multitrackRecordEnabled')).toBe(on);
  await window.locator('#settings-dialog-done').click();
  await expect(window.locator('#settings-dialog')).toBeHidden();
}

const recordTab = (window: Page) => window.locator('.mode-tab[data-mode="record"]');
const rows = (window: Page) => window.locator('#record-track-list .record-track-row');
const row = (window: Page, key: string) => window.locator(`.record-track-row[data-key="${key}"]`);

async function openRecordTab(window: Page): Promise<void> {
  await window.locator('#nav-record').click();
  await expect(window.locator('#tab-record')).toBeVisible();
  await expect(window.locator('body')).toHaveClass(/\brecord-active\b/);
}

async function openAnalyze(window: Page): Promise<void> {
  await window.locator('#nav-analyze').click();
  await expect(window.locator('#nav-analyze')).toHaveClass(/\bactive\b/);
  await expect(window.locator('#tab-record')).toBeHidden();
}

async function renameTrack(window: Page, key: string, name: string): Promise<void> {
  const input = row(window, key).locator('.record-track-name');
  await input.fill(name);
  await input.press('Enter');
  await expect(input).toHaveValue(name);
}

interface RowSnapshot { device: string; channels: string; name: string; width: string }

// Every row in order, by device NAME (indexes shift on replug).
async function rowSnapshot(window: Page): Promise<RowSnapshot[]> {
  return rows(window).evaluateAll((els) => els.map((el) => ({
    // The badge is short ("Dante"); its tooltip is the full device name.
    device: el.querySelector('.record-track-device')?.getAttribute('title') ?? '',
    channels: (el.getAttribute('data-key') ?? '').split('|')[1] ?? '',
    name: (el.querySelector('.record-track-name') as HTMLInputElement | null)?.value ?? '',
    width: el.getAttribute('data-width') ?? '',
  })));
}

function elapsedSecs(text: string | null): number {
  const [mins, secs] = (text ?? '').trim().split(':').map(Number);
  return mins * 60 + secs;
}

async function rendererNow(window: Page): Promise<number> {
  return window.evaluate(() => Date.now());
}

// A python interpreter that exits at once, so the REAL list-devices handler a
// boot races ahead of the stubs reports no devices instead of this Mac's own
// interfaces. Every other python path is stubbed in this file.
const FAILING_PYTHON = ['/usr/bin/false', '/bin/false'].find((p) => fs.existsSync(p)) ?? '/usr/bin/false';

test.describe.configure({ mode: 'serial' });

test.beforeAll(() => {
  fs.rmSync(RESULTS_DIR, { recursive: true, force: true });
});

test.describe('Record tab: a take keeps rolling across tab switches (DONE_WHEN 4)', () => {
  let app: ElectronApplication;
  let window: Page;

  test.beforeAll(async () => {
    ({ electronApp: app, window } = await launchApp());
    await stubRecordIpc(app, [BOARD, UMIK, DANTE]);
    await hydrated(window);
    await setDevices(app, window, [BOARD, UMIK, DANTE]);
  });

  test.afterAll(async () => {
    await app?.close();
  });

  test('flag on by env in Advanced mode: the Record tab is the second tab and opens', async () => {
    await expect(recordTab(window)).toBeVisible();
    const order = await window.locator('.mode-tab:visible').evaluateAll((els) => els.map((e) => e.getAttribute('data-mode')));
    expect(order.slice(0, 2)).toEqual(['analyze', 'record']);
    await openRecordTab(window);
    expect(await appMode(window)).toBe('record');
  });

  test('32 Dante tracks record across Record, Analyze, Record three times; Stop saves the take', async () => {
    await window.locator('#record-add-device').selectOption(DANTE_KEY);
    await window.locator('#record-add-all').click();
    await expect(rows(window)).toHaveCount(DANTE_INPUTS);
    for (const [i, name] of ['Kick', 'Snare', 'Hi Hat', 'Pastor'].entries()) await renameTrack(window, `${DANTE_KEY}|${i}`, name);
    const names = await rowSnapshot(window);
    expect(new Set(names.map((r) => r.name)).size).toBe(DANTE_INPUTS);

    // A configured Measurement Input, so Analyze's Listen survives leaving
    // Analyze (#1646: a system default input listen stops on any tab switch,
    // whatever the tab). Listen starts on it with one Analyze visit.
    await patchSettings(window, { measurementDeviceName: UMIK.name });
    await openAnalyze(window);
    await expect(window.locator('body')).toHaveClass(/analyze-listening/);
    await openRecordTab(window);

    const listenBefore = await measurementCalls(app);
    expect(listenBefore.at(-1)?.kind).toBe('start');
    const before = await recLog(app);
    const clickedAt = await rendererNow(window);
    await window.locator('#record-transport-toggle').click();
    await expect(window.locator('#record-transport-toggle')).toHaveAttribute('aria-pressed', 'true');
    const startedBy = await rendererNow(window);

    const started = await recLog(app);
    expect(started.takeStarts).toHaveLength(1);
    expect(started.takeStarts[0].armed).toHaveLength(DANTE_INPUTS);
    expect(started.takeStarts[0].armed?.slice(0, 2)).toEqual([
      { device: DANTE_KEY, channels: '0', label: 'Kick' },
      { device: DANTE_KEY, channels: '1', label: 'Snare' },
    ]);
    expect(started.monitorStarts).toHaveLength(before.monitorStarts.length);
    expect(started.monitorStops).toBe(before.monitorStops);

    let lastElapsed = elapsedSecs(await window.locator('#record-elapsed').textContent());
    for (let trip = 0; trip < ROUND_TRIPS; trip++) {
      await openAnalyze(window);
      await expect(recordTab(window)).toHaveAttribute('data-recording', 'true');
      await expect(recordTab(window).locator('.tab-rec-dot')).toBeVisible();
      await window.waitForTimeout(ANALYZE_DWELL_MS);
      await expect(recordTab(window)).toHaveAttribute('data-recording', 'true');

      await openRecordTab(window);
      await expect(window.locator('#record-transport-toggle')).toHaveAttribute('aria-pressed', 'true');
      await expect(rows(window)).toHaveCount(DANTE_INPUTS);
      expect(await rowSnapshot(window)).toEqual(names);

      // Elapsed only grows, and still counts from the original start (a
      // restarted take would read near 0:00 again).
      const shown = elapsedSecs(await window.locator('#record-elapsed').textContent());
      const now = await rendererNow(window);
      expect(shown).toBeGreaterThanOrEqual(lastElapsed);
      expect(shown).toBeGreaterThanOrEqual(Math.floor((now - startedBy) / MS_PER_SECOND) - ELAPSED_TOLERANCE_SECS);
      expect(shown).toBeLessThanOrEqual(Math.ceil((now - clickedAt) / MS_PER_SECOND) + ELAPSED_TOLERANCE_SECS);
      lastElapsed = shown;

      const during = await recLog(app);
      expect(during.takeStarts).toHaveLength(1);
      expect(during.takeStops).toBe(0);
      expect(during.monitorStarts).toHaveLength(started.monitorStarts.length);
      expect(during.monitorStops).toBe(started.monitorStops);
      expect(during.startLive).toBe(0);
      expect(await measurementCalls(app)).toEqual(listenBefore);
    }
    expect(lastElapsed).toBeGreaterThanOrEqual(Math.floor((ROUND_TRIPS * ANALYZE_DWELL_MS) / MS_PER_SECOND));

    await window.locator('#record-transport-toggle').click();
    await expect(window.locator('#record-transport-toggle')).toHaveAttribute('aria-pressed', 'false');
    await expect(window.locator('#record-take-play')).toBeEnabled();
    await expect(window.locator('#record-take-reveal')).toBeVisible();
    await expect(recordTab(window)).not.toHaveAttribute('data-recording', 'true');
    await expect(recordTab(window).locator('.tab-rec-dot')).toHaveCount(0);
    const stopped = await recLog(app);
    expect(stopped.takeStops).toBe(1);
    expect(stopped.takeStarts).toHaveLength(1);
    expect(stopped.monitorStops).toBe(started.monitorStops);
    await expect(rows(window)).toHaveCount(DANTE_INPUTS);
    expect(await measurementCalls(app)).toEqual(listenBefore);
  });

  test('the saved take plays back as one and Stop returns it to idle', async () => {
    const before = await recLog(app);
    await window.locator('#record-take-play').click();
    await expect(window.locator('#record-take-stop')).toBeEnabled();
    expect((await recLog(app)).playbackStarts).toBe(before.playbackStarts + 1);
    await window.locator('#record-take-stop').click();
    await expect(window.locator('#record-take-stop')).toBeDisabled();
    expect((await recLog(app)).takeStarts).toHaveLength(before.takeStarts.length);
  });

  test('Hear restarts the monitor with speaker output; removing every track stops it', async () => {
    await window.locator('#record-hear').click();
    await expect(window.locator('#record-hear')).toHaveAttribute('aria-pressed', 'true');
    expect((await recLog(app)).monitorStarts.at(-1)?.hear).toBe(true);
    await window.locator('#record-hear').click();
    await expect(window.locator('#record-hear')).toHaveAttribute('aria-pressed', 'false');

    const before = await recLog(app);
    while (await rows(window).count() > 0) await rows(window).first().locator('.record-track-remove').click();
    await expect(rows(window)).toHaveCount(0);
    expect((await recLog(app)).monitorStops).toBe(before.monitorStops + 1);
  });
});

test.describe('Record tab: turning the setting off mid take keeps Stop working (DONE_WHEN 5)', () => {
  let app: ElectronApplication;
  let window: Page;

  test.beforeAll(async () => {
    ({ electronApp: app, window } = await launchApp({ SOUND_BUDDY_FEATURES: '' }));
    await stubRecordIpc(app, [BOARD, UMIK, DANTE]);
    await hydrated(window);
    await setDevices(app, window, [BOARD, UMIK, DANTE]);
  });

  test.afterAll(async () => {
    await app?.close();
  });

  test('the setting turns the tab on; off during a take, the tab and Stop stay; after Stop it lands on Analyze', async () => {
    await expect(recordTab(window)).toBeHidden();
    await setMultitrackSetting(window, true);
    await expect(recordTab(window)).toBeVisible();

    await openRecordTab(window);
    await window.locator('#record-add-device').selectOption(BOARD_KEY);
    await window.locator('#record-add-all').click();
    await expect(rows(window)).toHaveCount(BOARD_INPUTS);
    await window.locator('#record-transport-toggle').click();
    await expect(window.locator('#record-transport-toggle')).toHaveAttribute('aria-pressed', 'true');
    const started = await recLog(app);
    expect(started.takeStarts).toHaveLength(1);

    await setMultitrackSetting(window, false);

    // Still on the Record tab with the take rolling, and Stop reachable.
    expect(await appMode(window)).toBe('record');
    await expect(recordTab(window)).toBeVisible();
    await expect(recordTab(window)).toHaveAttribute('data-recording', 'true');
    await expect(window.locator('#tab-record')).toBeVisible();
    await expect(window.locator('#record-transport-toggle')).toBeEnabled();
    // The tab still works both ways while the take runs.
    await openAnalyze(window);
    await expect(recordTab(window)).toBeVisible();
    await openRecordTab(window);
    expect((await recLog(app)).takeStops).toBe(0);

    await window.locator('#record-transport-toggle').click();

    await expect.poll(() => appMode(window)).toBe('analyze');
    await expect(window.locator('#nav-analyze')).toHaveClass(/\bactive\b/);
    await expect(window.locator('body')).not.toHaveClass(/\brecord-active\b/);
    await expect(window.locator('#tab-record')).toBeHidden();
    await expect(recordTab(window)).toBeHidden();
    const stopped = await recLog(app);
    expect(stopped.takeStops).toBe(1);
    // The track monitor is suspended with the tab (its restart would be refused).
    expect(stopped.monitorStops).toBe(started.monitorStops + 1);
  });
});

test.describe('Record tab visibility (DONE_WHEN 3)', () => {
  let app: ElectronApplication | undefined;

  test.afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  test('flag off: no Record tab; a restored lastAppMode and switchMode both land on Analyze; the setting shows it', async () => {
    const userDataDir = path.join(RESULTS_DIR, 'flag-off-userdata');
    seedSettingsFile(userDataDir, { lastAppMode: 'record' });
    let window: Page;
    ({ electronApp: app, window } = await launchApp({ SOUND_BUDDY_FEATURES: '' }, { userDataDir }));
    await hydrated(window);

    await expect(window.locator('#nav-analyze')).toHaveClass(/\bactive\b/);
    expect(await appMode(window)).toBe('analyze');
    await expect(recordTab(window)).toBeHidden();
    await switchMode(window, 'record');
    expect(await appMode(window)).toBe('analyze');
    await expect(window.locator('body')).not.toHaveClass(/\brecord-active\b/);
    await expect(window.locator('#tab-record')).toBeHidden();

    // Flag on by setting, Advanced mode (launchApp forces it).
    await setMultitrackSetting(window, true);
    await expect(recordTab(window)).toBeVisible();
    await switchMode(window, 'record');
    expect(await appMode(window)).toBe('record');
    await expect(window.locator('#tab-record')).toBeVisible();
  });

  test('flag on by env in Simple mode: the tab shows and a restored lastAppMode opens it', async () => {
    const userDataDir = path.join(RESULTS_DIR, 'simple-env-userdata');
    seedSettingsFile(userDataDir, { lastAppMode: 'record' });
    let window: Page;
    ({ electronApp: app, window } = await launchApp({ SOUND_BUDDY_FEATURES: 'record', SOUND_BUDDY_ADVANCED_FEATURES: '0' }, { userDataDir }));
    await hydrated(window);

    expect(await persistedSetting(window, 'advancedFeaturesEnabled')).toBe(false);
    await expect(recordTab(window)).toBeVisible();
    await expect.poll(() => appMode(window)).toBe('record');
    await expect(window.locator('#tab-record')).toBeVisible();
  });

  test('flag on by setting in Simple mode: the tab shows', async () => {
    let window: Page;
    ({ electronApp: app, window } = await launchApp({ SOUND_BUDDY_FEATURES: '', SOUND_BUDDY_ADVANCED_FEATURES: '0' }));
    await hydrated(window);

    expect(await persistedSetting(window, 'advancedFeaturesEnabled')).toBe(false);
    await expect(recordTab(window)).toBeHidden();
    await setMultitrackSetting(window, true);
    await expect(recordTab(window)).toBeVisible();
    await openRecordTab(window);
  });

  test('a Free user sees no Record tab even with the flag on, and switchMode lands on Analyze', async () => {
    let window: Page;
    ({ electronApp: app, window } = await launchApp({ SOUND_BUDDY_FEATURES: 'record' }, { license: 'free' }));
    await hydrated(window);

    await expect(window.locator('body')).toHaveClass(/\bnot-pro\b/);
    await expect(recordTab(window)).toBeHidden();
    await switchMode(window, 'record');
    expect(await appMode(window)).toBe('analyze');
    await expect(window.locator('#tab-record')).toBeHidden();
  });
});

test.describe('Record rigs and the track list across relaunches (DONE_WHEN 7, 8)', () => {
  const userDataDir = path.join(RESULTS_DIR, 'rigs-userdata');
  const RIG_NAME = 'Sunday 9am';
  // Boot races the stubs to list-devices; a failing interpreter keeps that
  // first answer empty, so the restore waits for the fixture below.
  const env = { SOUND_BUDDY_FEATURES: 'record', SOUND_BUDDY_PYTHON: FAILING_PYTHON };
  let app: ElectronApplication | undefined;
  let window: Page;
  let saved: RowSnapshot[];
  let savedRigs: AppSettings['recordRigs'];

  async function relaunch(devices: Device[]): Promise<void> {
    ({ electronApp: app, window } = await launchApp(env, { userDataDir }));
    await stubRecordIpc(app, devices);
    await hydrated(window);
    await setDevices(app, window, devices);
  }

  test.afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  test('Save Rig names and saves the list with Hear', async () => {
    fs.rmSync(userDataDir, { recursive: true, force: true });
    await relaunch([BOARD, UMIK, DANTE]);
    await openRecordTab(window);

    await window.locator('#record-add-device').selectOption(BOARD_KEY);
    await window.locator('#record-add-all').click();
    await window.locator('#record-add-device').selectOption(DANTE_KEY);
    await window.locator('#record-add-all').click();
    await expect(rows(window)).toHaveCount(BOARD_INPUTS + DANTE_INPUTS);
    await renameTrack(window, `${BOARD_KEY}|0`, 'Kick');
    await renameTrack(window, `${DANTE_KEY}|0`, 'Choir L');
    // Dante Ch 5 to stereo: merges Ch 6, keeps its row.
    await row(window, `${DANTE_KEY}|4`).locator('.record-track-flip [data-width="stereo"]').click();
    await expect(row(window, `${DANTE_KEY}|4-5`)).toHaveAttribute('data-width', 'stereo');
    await expect(row(window, `${DANTE_KEY}|4-5`).locator('.record-track-name')).toHaveValue(defaultTrackName('4-5'));
    await expect(rows(window)).toHaveCount(BOARD_INPUTS + DANTE_INPUTS - 1);
    await window.locator('#record-hear').click();
    await expect(window.locator('#record-hear')).toHaveAttribute('aria-pressed', 'true');
    saved = await rowSnapshot(window);

    await window.locator('#record-rig-save').click();
    await expect(window.locator('#rig-dialog')).toBeVisible();
    await window.locator('#rig-dialog-input').fill(RIG_NAME);
    await window.locator('#rig-dialog-ok').click();
    await expect(window.locator('#rig-dialog')).toBeHidden();
    await expect(window.locator('#record-rig-select option')).toHaveCount(1);
    await expect(window.locator('#record-rig-recall')).toBeEnabled();

    savedRigs = await persistedSetting(window, 'recordRigs');
    expect(savedRigs).toHaveLength(1);
    expect(savedRigs[0]).toMatchObject({ name: RIG_NAME, hear: true });
    expect(savedRigs[0].tracks.map((t) => [t.deviceName, t.channels, t.label]))
      .toEqual(saved.map((r) => [r.device, r.channels, r.name]));
    await expect.poll(async () => (await persistedSetting(window, 'recordTracks')).tracks.length).toBe(saved.length);
  });

  test('relaunch with the devices in another order restores the list by name with Hear off; Recall Rig keeps Hear off', async () => {
    // Dante first: every device index differs from the first launch.
    const dante = { ...DANTE, index: 0 };
    const board = { ...BOARD, index: 2 };
    await relaunch([dante, UMIK, board]);
    await openRecordTab(window);

    await expect(rows(window)).toHaveCount(saved.length);
    expect(await rowSnapshot(window)).toEqual(saved);
    await expect(window.locator('#record-hear')).toHaveAttribute('aria-pressed', 'false');
    await expect(window.locator('#record-notice')).toHaveCount(0);
    await expect.poll(async () => (await recLog(app!)).monitorStarts.length).toBeGreaterThan(0);
    const restoredMonitor = (await recLog(app!)).monitorStarts.at(-1)!;
    expect(restoredMonitor.hear).toBe(false);
    expect(restoredMonitor.inputs).toHaveLength(saved.length);
    // The armed device is today's index for that name.
    expect(restoredMonitor.inputs[0]).toMatchObject({ device: String(board.index), channels: '0', label: 'Kick' });

    // Scramble the list, then recall the rig.
    await rows(window).first().locator('.record-track-remove').click();
    await expect(rows(window)).toHaveCount(saved.length - 1);
    await window.locator('#record-rig-recall').click();
    await expect(rows(window)).toHaveCount(saved.length);
    expect(await rowSnapshot(window)).toEqual(saved);
    await expect(window.locator('#record-hear')).toHaveAttribute('aria-pressed', 'false');
    expect((await recLog(app!)).monitorStarts.at(-1)?.hear).toBe(false);
    expect(await persistedSetting(window, 'recordRigs')).toEqual(savedRigs);
  });

  test('relaunch with one device missing and the Dante smaller skips those tracks with a notice and never rewrites the rig', async () => {
    const small = { ...DANTE, index: 0, channels: SMALL_DANTE_INPUTS };
    const fileBefore = readSettingsFile(userDataDir);
    await relaunch([small, UMIK]);
    await openRecordTab(window);

    const kept = saved.filter((r) => r.device === DANTE.name
      && r.channels.split('-').every((c) => Number(c) < SMALL_DANTE_INPUTS));
    await expect(rows(window)).toHaveCount(kept.length);
    expect(await rowSnapshot(window)).toEqual(kept);
    await expect(window.locator('#record-notice')).toBeVisible();
    await expect(window.locator('#record-notice')).toContainText(BOARD.name);
    await expect(window.locator('#record-notice')).toContainText(DANTE.name);
    await expect(window.locator('#record-hear')).toHaveAttribute('aria-pressed', 'false');

    await window.locator('#record-notice .record-notice-dismiss').click();
    await expect(window.locator('#record-notice')).toHaveCount(0);
    await window.locator('#record-rig-recall').click();
    await expect(rows(window)).toHaveCount(kept.length);
    await expect(window.locator('#record-notice')).toBeVisible();
    await expect(window.locator('#record-hear')).toHaveAttribute('aria-pressed', 'false');

    // Neither the partial restore nor the partial recall shrank what is saved.
    expect(await persistedSetting(window, 'recordRigs')).toEqual(savedRigs);
    await app!.close();
    app = undefined;
    const fileAfter = readSettingsFile(userDataDir);
    expect(fileAfter.recordRigs).toEqual(fileBefore.recordRigs);
    expect(fileAfter.recordTracks?.tracks).toHaveLength(saved.length);
    expect(fileAfter.recordTracks?.tracks).toEqual(fileBefore.recordTracks?.tracks);
  });
});

test.describe('Recording folder in Settings ▸ General (DONE_WHEN 9)', () => {
  let app: ElectronApplication;
  let window: Page;
  // A short neutral path (it shows in the PR screenshot), created so the
  // missing folder note stays off for it.
  const chosen = '/tmp/sb-e2e-recordings';

  test.beforeAll(async () => {
    fs.mkdirSync(chosen, { recursive: true });
    ({ electronApp: app, window } = await launchApp({ SOUND_BUDDY_FEATURES: 'record' }));
    await stubRecordIpc(app, [BOARD, UMIK, DANTE]);
    await hydrated(window);
    await setDevices(app, window, [BOARD, UMIK, DANTE]);
    await patchSettings(window, { storageDir: '' });
    await app.evaluate(({ ipcMain }, dir) => {
      ipcMain.removeHandler('open-dir-dialog');
      ipcMain.handle('open-dir-dialog', () => dir);
    }, chosen);
  });

  test.afterAll(async () => {
    await app?.close();
  });

  test('General shows the folder; Change uses the native picker, Use default clears it; Storage shows the same value', async () => {
    await window.locator('#settings-btn').click();
    await window.locator('#settings-tab-btn-general').click();
    await expect(window.locator('#settings-pane-general')).toBeVisible();
    await expect(window.locator('#general-recording-folder')).toBeVisible();
    const defaultPath = (await window.locator('#general-recording-folder-path').textContent()) ?? '';
    expect(defaultPath).not.toBe('');
    await expect(window.locator('#general-recording-folder-default')).toHaveCount(0);
    await expect(window.locator('#general-recording-folder-missing')).toHaveCount(0);

    await window.locator('#general-recording-folder-change').click();
    await expect(window.locator('#general-recording-folder-path')).toHaveText(chosen);
    await expect.poll(() => persistedSetting(window, 'storageDir')).toBe(chosen);
    await expect(window.locator('#general-recording-folder-default')).toBeVisible();
    await expect(window.locator('#general-recording-folder-missing')).toHaveCount(0);
    if (SHOTS_DIR) {
      fs.mkdirSync(SHOTS_DIR, { recursive: true });
      await window.locator('#general-recording-folder').scrollIntoViewIfNeeded();
      await window.waitForTimeout(250);
      await window.screenshot({ path: path.join(SHOTS_DIR, 'settings-general-recording-folder.png') });
    }

    await window.locator('#settings-tab-btn-storage').click();
    await expect(window.locator('#storage-path')).toHaveText(chosen);
    await window.locator('#settings-tab-btn-general').click();

    await window.locator('#general-recording-folder-default').click();
    await expect(window.locator('#general-recording-folder-path')).toHaveText(defaultPath);
    await expect.poll(() => persistedSetting(window, 'storageDir')).toBe('');
    await expect(window.locator('#general-recording-folder-default')).toHaveCount(0);
    await window.locator('#settings-tab-btn-storage').click();
    await expect(window.locator('#storage-path')).toHaveText(defaultPath);
    await window.locator('#settings-dialog-done').click();
    await expect(window.locator('#settings-dialog')).toBeHidden();
  });

  test('a folder that cannot be created is flagged in both panes, and a take that fell back says so on the Record tab', async () => {
    await patchSettings(window, { storageDir: UNCREATABLE_DIR });
    await window.locator('#settings-btn').click();
    await window.locator('#settings-tab-btn-general').click();
    await expect(window.locator('#general-recording-folder-path')).toHaveText(UNCREATABLE_DIR);
    await expect(window.locator('#general-recording-folder-missing')).toBeVisible();
    await window.locator('#settings-tab-btn-storage').click();
    await expect(window.locator('#storage-folder-missing')).toBeVisible();
    await window.locator('#settings-dialog-done').click();
    await expect(window.locator('#settings-dialog')).toBeHidden();

    // start-record-take is stubbed (the real one opens the mic and spawns
    // stream.py): it answers as main does when the folder cannot be created.
    await app.evaluate(() => { (globalThis as unknown as { __rec: Log }).__rec.usedDefaultDir = true; });
    await openRecordTab(window);
    await expect(window.locator('#record-default-dir-note')).toHaveCount(0);
    await window.locator('#record-transport-toggle').click();
    await expect(window.locator('#record-transport-toggle')).toHaveAttribute('aria-pressed', 'true');
    await expect(window.locator('#record-default-dir-note')).toBeVisible();
    await expect(window.locator('#record-default-dir-note')).toHaveAttribute('title', DEFAULT_TAKE_PARENT);
    // No recordDir in the request: main owns the folder choice.
    expect((await recLog(app)).takeStarts.at(-1)).not.toHaveProperty('recordDir');
    await window.locator('#record-transport-toggle').click();
    await expect(window.locator('#record-transport-toggle')).toHaveAttribute('aria-pressed', 'false');
    await patchSettings(window, { storageDir: '' });
  });
});
