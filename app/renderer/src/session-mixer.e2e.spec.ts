// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// The Session mixer end to end (ADR-0173): turn the mixer on, mix while
// playing (every edit hot-swaps to playback), build a group and an aux with a
// pre-fader send, route outputs, bounce with progress / cancel / reveal, and
// turn the mixer off again. load-session-mix / save-session-mix are the REAL
// main-process handlers on a temp copy of the fixture session (so mix.json is
// really validated and written); device, playback and bounce IPC are stubbed
// because CI has no audio device or Python.

import { test, expect, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchApp, stopCaptureIfRunning } from '../../tests/e2e/e2e-helpers';

const FIXTURE = path.join(__dirname, '..', '..', 'tests', 'fixtures', 'session');

let electronApp: ElectronApplication;
let window: Page;
let sessionDir: string;

interface MainCalls {
  start: { mix?: { tracks: { trackId: string; gainDb: number; mute: boolean }[] } }[];
  setMix: { mix: { tracks: { trackId: string; gainDb: number; mute: boolean }[] } }[];
  bounce: unknown[];
  cancel: number;
  reveal: string[];
}

async function calls(): Promise<MainCalls> {
  return (await electronApp.evaluate(() => (globalThis as Record<string, unknown>).__mixerCalls)) as MainCalls;
}

async function send(channel: string, data: unknown): Promise<void> {
  await electronApp.evaluate(({ BrowserWindow }, { ch, payload }) => {
    BrowserWindow.getAllWindows()[0].webContents.send(ch, payload);
  }, { ch: channel, payload: data });
}

function mixOnDisk(): Record<string, unknown> | null {
  const file = path.join(sessionDir, 'mix.json');
  return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>) : null;
}

test.describe('Session mixer (ADR-0173)', () => {
  test.beforeAll(async () => {
    ({ electronApp, window } = await launchApp());
  });

  test.afterAll(async () => {
    await electronApp?.close();
  });

  test.beforeEach(async () => {
    sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-mixer-e2e-'));
    for (const f of fs.readdirSync(FIXTURE)) fs.copyFileSync(path.join(FIXTURE, f), path.join(sessionDir, f));
    await electronApp.evaluate(({ ipcMain }, dir) => {
      const log = { start: [] as unknown[], setMix: [] as unknown[], bounce: [] as unknown[], cancel: 0, reveal: [] as string[] };
      (globalThis as Record<string, unknown>).__mixerCalls = log;
      const stub = (channel: string, fn: (...a: unknown[]) => unknown) => {
        ipcMain.removeHandler(channel);
        ipcMain.handle(channel, fn);
      };
      stub('list-output-devices', () => ({ devices: [{ index: 1, name: 'MOTU 8ch', channels: 8 }] }));
      stub('open-dir-dialog', () => dir);
      stub('generate-session-peaks', () => ({ success: true, cached: false, peaks: { bucketsPerSecond: 50, tracks: [] } }));
      stub('start-playback', (_e, opts) => { log.start.push(opts); return { success: true }; });
      stub('stop-playback', () => ({ success: true }));
      stub('set-playback-mix', (_e, opts) => { log.setMix.push(opts); return { success: true }; });
      stub('start-bounce', (_e, opts) => { log.bounce.push(opts); return { success: true }; });
      stub('cancel-bounce', () => { log.cancel += 1; return { success: true }; });
      stub('reveal-path', (_e, p) => { log.reveal.push(p as string); return { success: true }; });
    }, sessionDir);
    await window.reload();
    await window.waitForLoadState('domcontentloaded');
    await stopCaptureIfRunning(window);
    await window.locator('.mode-tab[data-mode="live"]').click();
    await window.locator('.daw-session-picker-select').selectOption({ label: 'open session folder…' });
    await window.locator('#daw-session-routing-toggle').click();
    await window.locator('#daw-session-output-device').selectOption({ label: 'MOTU 8ch (8ch)' });
    await window.locator('#daw-session-routing-toggle').click();
  });

  test.afterEach(() => {
    fs.rmSync(sessionDir, { recursive: true, force: true });
  });

  test('turns on, mixes live, builds buses and sends, and persists mix.json', async () => {
    const mixer = window.locator('section[aria-label="Session mixer"]');
    await expect(mixer.getByText('Playback uses Routing')).toBeVisible();
    await mixer.getByRole('button', { name: 'Mix this session' }).click();
    await expect(mixer.getByRole('button', { name: 'Mixer on' })).toBeVisible();
    await expect.poll(() => mixOnDisk()?.version).toBe(1);
    await expect(mixer.locator('.session-mixer-track')).toHaveCount(2);
    await expect(mixer.locator('.session-mixer-inserts')).toHaveCount(3); // Kick, OH, Main

    await window.locator('#daw-session-play').click();
    await expect.poll(async () => (await calls()).start.length).toBe(1);
    expect((await calls()).start[0].mix?.tracks.map((t) => t.trackId)).toEqual(['t1', 't2']);
    await expect(mixer.getByText('Changes play live.')).toBeVisible();
    await expect(mixer.getByRole('button', { name: 'Mixer on' })).toBeDisabled();

    await mixer.getByLabel('Kick fader').fill('-12');
    await expect(mixer.locator('[data-strip="t1"] .session-mixer-fader output')).toHaveText('-12.0');
    await mixer.getByRole('button', { name: 'Mute OH' }).click();
    await expect(mixer.getByRole('button', { name: 'Mute OH' })).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(async () => (await calls()).setMix.at(-1)?.mix.tracks.map((t) => [t.gainDb, t.mute])).toEqual([[-12, false], [0, true]]);

    await mixer.getByRole('button', { name: '+ Group' }).click();
    await mixer.getByLabel('Rename Group 1').fill('Drums');
    await mixer.getByLabel('Rename Group 1').press('Enter');
    await expect(mixer.getByLabel('Rename Drums')).toBeVisible();
    await mixer.getByLabel('OH destination').selectOption({ label: 'Drums' });
    await mixer.getByRole('button', { name: 'Print Drums to its own WAV' }).click();
    await mixer.getByRole('button', { name: '+ Aux' }).click();
    await mixer.getByLabel('Add a send from Kick').selectOption({ label: 'Aux 1' });
    await mixer.getByRole('button', { name: 'Kick send to Aux 1 pre-fader' }).click();
    await mixer.getByLabel('Aux 1 output').selectOption({ label: '3-4' });
    await mixer.getByLabel('Main output').selectOption({ label: '7-8' });

    await send('playback-event', { type: 'level', tracks: [], buses: [{ id: 'main', name: 'Main', rms: -20, peak: -30, clipping: false }] });
    await expect(mixer.locator('[data-strip="main"] .session-mixer-meter-fill')).toHaveAttribute('style', /height: ?50%/);

    await expect.poll(() => mixOnDisk(), { timeout: 5_000 }).toMatchObject({
      tracks: [
        { trackId: 't1', gainDb: -12, sends: [{ busId: 'aux-1', timing: 'pre' }] },
        { trackId: 't2', mute: true, destination: 'group-1' },
      ],
      buses: [
        { id: 'group-1', name: 'Drums', kind: 'group', print: true, output: 'main' },
        { id: 'aux-1', kind: 'aux', output: [2, 3] },
      ],
      main: { output: [6, 7] },
    });

    await window.locator('#daw-session-stop').click();
    await mixer.getByRole('button', { name: 'Mixer on' }).click();
    await expect(mixer.getByRole('button', { name: 'Mix this session' })).toBeVisible();
    await expect.poll(() => mixOnDisk()).toBeNull();
  });

  test('bounces with progress, reveal, and cancel', async () => {
    const mixer = window.locator('section[aria-label="Session mixer"]');
    await mixer.getByRole('button', { name: 'Mix this session' }).click();
    await mixer.getByRole('button', { name: 'Bounce', exact: true }).click();
    await expect.poll(async () => (await calls()).bounce.length).toBe(1);

    await send('bounce-event', { type: 'progress', frames: 24000, totalFrames: 48000, fraction: 0.5 });
    await expect(mixer.getByLabel('Bounce progress')).toHaveAttribute('value', '0.5');
    await expect(mixer.getByRole('button', { name: 'Bounce', exact: true })).toBeDisabled();
    const outDir = path.join(sessionDir, 'bounces', '20261220T120000Z');
    await send('bounce-event', { type: 'done', outDir, files: [{ busId: 'main', name: 'Main', path: path.join(outDir, 'main.wav') }] });
    await expect(mixer.getByText('Bounced 1 file')).toBeVisible();
    await mixer.getByRole('button', { name: 'Show files' }).click();
    await expect.poll(async () => (await calls()).reveal).toEqual([outDir]);

    await mixer.getByRole('button', { name: 'Bounce', exact: true }).click();
    await mixer.getByRole('button', { name: 'Cancel' }).click();
    await expect.poll(async () => (await calls()).cancel).toBe(1);
    await send('bounce-event', { type: 'cancelled' });
    await expect(mixer.getByText('Bounce cancelled')).toBeVisible();
  });
});
