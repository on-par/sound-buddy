// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { test, expect, type ElectronApplication, type Page } from '@playwright/test';
import * as path from 'path';
import { launchApp, withRetry } from './e2e-helpers';
import type { RecordPrintOpts, UpdateSettingsPatch } from '../../electron/ipc/api';

// Print processed mix on the Record tab (ADR-0174). IPC is stubbed at the
// main process boundary like record-tab.spec.ts (no stream.py, no native
// engine, no mic): start-record-take records its payload, stop-record-take
// returns a take with a print, set-record-print-mix records its mixes, and
// the spec pushes record-print-event the way the live engine's runner does.
// Assertions are on IPC payloads, state and attributes. Headless via launchApp.
//
// SB_RECORD_SHOTS_DIR=<dir> also writes the Record tab screenshot for the PR.

const SHOTS_DIR = process.env.SB_RECORD_SHOTS_DIR;
const TAKE_DIR = '/tmp/sb-e2e-print/sound-buddy-20261220-110000-000';
interface Device { index: number; name: string; channels: number; default_sr: number }
const BOARD: Device = { index: 0, name: 'Board USB', channels: 8, default_sr: 48000 };
const UMIK: Device = { index: 1, name: 'UMIK-1', channels: 1, default_sr: 48000 };
const M32: Device = { index: 2, name: 'M32 Card', channels: 32, default_sr: 48000 };
const M32_KEY = String(M32.index);
const M32_TRACKS = 32;
const PLAY_OUT_PAIR = '2';
const HOT_SWAP_PAIR = '30';

interface Log {
  takeStarts: { armed?: unknown[]; print?: RecordPrintOpts }[];
  printMixes: { main: { output: number[] } }[];
}

async function stubIpc(app: ElectronApplication): Promise<void> {
  await withRetry(() => app.evaluate(({ ipcMain }, { devices, takeDir }) => {
    const g = globalThis as unknown as { __print: Log };
    g.__print = { takeStarts: [], printMixes: [] };
    const handle = (ch: string, fn: (...a: unknown[]) => unknown) => {
      ipcMain.removeHandler(ch);
      ipcMain.handle(ch, fn);
    };
    handle('list-devices', () => ({ success: true, micAccess: 'granted', devices }));
    handle('start-record-monitor', () => ({ success: true }));
    handle('stop-record-monitor', () => ({ success: true }));
    handle('start-record-take', (_e, opts) => {
      g.__print.takeStarts.push(opts as Log['takeStarts'][number]);
      return { success: true, recordDir: '/tmp/sb-e2e-print', usedDefaultDir: false };
    });
    handle('stop-record-take', () => {
      const printed = g.__print.takeStarts.at(-1)?.print !== undefined;
      return {
        success: true, takeDir,
        files: { main: `${takeDir}/main/01-main.wav`, measurement: `${takeDir}/measurement/01-measurement.wav` },
        armed: Array.from({ length: 32 }, (_v, i) => `${takeDir}/inputs-1/${String(i + 1).padStart(2, '0')}-ch.wav`),
        playable: true, playbackSkipped: [],
        ...(printed ? { prints: [`${takeDir}/print/main.wav`] } : {}),
      };
    });
    handle('set-record-print-mix', (_e, mix) => {
      g.__print.printMixes.push(mix as Log['printMixes'][number]);
      return { success: true };
    });
  }, { devices: [BOARD, UMIK, M32], takeDir: TAKE_DIR }));
}

const log = (app: ElectronApplication) => app.evaluate(() => (globalThis as unknown as { __print: Log }).__print);

async function sendPrintEvent(app: ElectronApplication, event: object): Promise<void> {
  await app.evaluate(({ BrowserWindow }, e) => {
    for (const w of BrowserWindow.getAllWindows()) w.webContents.send('record-print-event', e);
  }, event);
}

async function setup(window: Page): Promise<void> {
  await window.evaluate(() => (window as unknown as { rendererHydration: Promise<unknown> }).rendererHydration);
  await window.evaluate(async (patch: UpdateSettingsPatch) => {
    const w = window as unknown as {
      rendererStores: {
        liveCapture: { getState(): { loadDevices(): Promise<void> } };
        settings: { getState(): { updateSettings(p: object): Promise<void> } };
      };
    };
    await w.rendererStores.liveCapture.getState().loadDevices();
    await w.rendererStores.settings.getState().updateSettings(patch);
  }, { measurementDeviceName: UMIK.name });
  await window.locator('#nav-record').click();
  await expect(window.locator('#tab-record')).toBeVisible();
}

async function record(window: Page): Promise<void> {
  await window.locator('#record-transport-toggle').click();
  await expect(window.locator('#record-transport-toggle')).toHaveAttribute('aria-pressed', 'true');
}

async function stop(window: Page): Promise<void> {
  await window.locator('#record-transport-toggle').click();
  await expect(window.locator('#record-transport-toggle')).toHaveAttribute('aria-pressed', 'false');
}

test.describe('Record tab: Print processed mix (ADR-0174)', () => {
  let app: ElectronApplication;
  let window: Page;

  test.beforeAll(async () => {
    ({ electronApp: app, window } = await launchApp());
    await stubIpc(app);
    await setup(window);
    await window.locator('#record-add-device').selectOption(M32_KEY);
    await window.locator('#record-add-all').click();
    await expect(window.locator('#record-track-list .record-track-row')).toHaveCount(M32_TRACKS);
  });

  test.afterAll(async () => {
    await app?.close();
  });

  test('off by default: the take records exactly as before, with no print', async () => {
    await expect(window.locator('#record-print-toggle')).not.toBeChecked();
    await expect(window.locator('#record-print-dry-note')).toBeVisible();
    await expect(window.locator('#record-print-output')).toHaveCount(0);
    await record(window);
    await stop(window);
    const l = await log(app);
    expect(l.takeStarts).toHaveLength(1);
    expect(l.takeStarts[0]).not.toHaveProperty('print');
    await expect(window.locator('#record-take-files')).not.toContainText('print/');
  });

  test('on: the take sends the default mix for every track, Main to the chosen pair', async () => {
    await window.locator('#record-print-toggle').check();
    await window.locator('#record-print-output').selectOption(PLAY_OUT_PAIR);
    await record(window);
    const print = (await log(app)).takeStarts[1].print;
    expect(print?.deviceName).toBe(M32.name);
    expect(print?.playOut).toBe(true);
    expect(print?.mix.tracks).toHaveLength(M32_TRACKS);
    expect(print?.mix.tracks.map((t) => t.trackId).slice(0, 2)).toEqual(['t1', 't2']);
    expect(print?.mix.tracks.every((t) => t.destination === 'main')).toBe(true);
    expect(print?.mix.main.output).toEqual([2, 3]);
    await expect(window.locator('#record-print-toggle')).toBeDisabled();

    await sendPrintEvent(app, {
      type: 'started', device: M32.name, sampleRate: 48000, bufferFrames: 256, playOut: true, stems: [],
      prints: [{ id: 'main', path: `${TAKE_DIR}/print/main.wav` }], latency: { inputMs: 6, outputMs: 6, pluginMs: 0, roundTripMs: 12 },
    });
    await expect(window.locator('#record-print-status')).toHaveAttribute('aria-live', 'polite');
    await expect(window.locator('#record-print-status')).toContainText('12.0 ms');
    if (SHOTS_DIR) await window.screenshot({ path: path.join(SHOTS_DIR, 'record-print-recording.png') });
  });

  test('changing Play out while printing hot-swaps the mix; Stop lists the print', async () => {
    await window.locator('#record-print-output').selectOption(HOT_SWAP_PAIR);
    await expect.poll(async () => (await log(app)).printMixes.at(-1)?.main.output).toEqual([30, 31]);
    await sendPrintEvent(app, {
      type: 'stopped', stems: [], prints: [], sessionJson: '', frames: 1, seconds: 1,
      xruns: { overloads: 0, renderErrors: 0, droppedFrames: 0 }, load: { average: 0, peak: 0 }, cpuPercent: 0,
    });
    await stop(window);
    await expect(window.locator('#record-print-status')).toHaveCount(0);
    await expect(window.locator('#record-take-files')).toContainText('print/main.wav');
    await expect(window.locator('#record-print-toggle')).toBeEnabled();
  });
});
