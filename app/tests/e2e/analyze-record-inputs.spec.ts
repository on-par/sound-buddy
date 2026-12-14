import { test, expect, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';
import { launchApp } from './e2e-helpers';
import { defaultTrackName } from '../../renderer/src/record-take';

// #1844: on Analyze (no Session tab), arm inputs beyond Main + Measurement,
// monitor them (meters + Hear), record them with the header Record, then play
// the finished take back as one — while the Analyze Listen / RTA keeps
// running. Launched with SOUND_BUDDY_FEATURES='record' (record is behind its
// flag, default off; every other flag stays off) so Session is really absent.
// IPC-stubbed at the main
// process boundary: the monitor, record and take-playback handlers only log
// their payloads (no stream.py, no playback.py, no mic). start-measurement /
// stop-measurement are launchApp's logging stubs, so the spec can prove none
// of this restarts or stops Listen. Runs under SB_E2E_STUBBED_ONLY=1 CI.

const TAKE_DIR = path.join(__dirname, '..', '..', 'test-results', `record-inputs-${process.pid}`, 'sound-buddy-20261129-150000-000');

interface Log {
  monitorStarts: { inputs: { device?: string; channels: string; label: string }[]; hear: boolean }[];
  monitorStops: number;
  takeStarts: Record<string, unknown>[];
  takeStops: number;
  playbackStarts: string[];
  playbackStops: number;
  startLive: number;
}

type MeasurementCall = { kind: 'start' | 'stop' };

async function stubIpc(electronApp: ElectronApplication): Promise<void> {
  await electronApp.evaluate(({ ipcMain }, takeDir) => {
    const g = globalThis as unknown as { __log: Log };
    g.__log = { monitorStarts: [], monitorStops: 0, takeStarts: [], takeStops: 0, playbackStarts: [], playbackStops: 0, startLive: 0 };
    ipcMain.removeHandler('list-devices');
    ipcMain.handle('list-devices', () => ({
      success: true,
      micAccess: 'granted',
      devices: [
        { index: 0, name: 'Board USB', channels: 8, default_sr: 48000 },
        { index: 1, name: 'UMIK-1', channels: 1, default_sr: 48000 },
        { index: 2, name: 'Dante Virtual Soundcard', channels: 32, default_sr: 48000 },
      ],
    }));
    ipcMain.removeHandler('start-record-monitor');
    ipcMain.handle('start-record-monitor', (_e, opts: Log['monitorStarts'][number]) => {
      g.__log.monitorStarts.push(opts);
      return { success: true };
    });
    ipcMain.removeHandler('stop-record-monitor');
    ipcMain.handle('stop-record-monitor', () => { g.__log.monitorStops += 1; return { success: true }; });
    ipcMain.removeHandler('start-record-take');
    ipcMain.handle('start-record-take', (_e, opts: Record<string, unknown>) => {
      g.__log.takeStarts.push(opts);
      return { success: true };
    });
    ipcMain.removeHandler('stop-record-take');
    ipcMain.handle('stop-record-take', () => {
      g.__log.takeStops += 1;
      const nodeFs = process.getBuiltinModule('fs');
      const nodePath = process.getBuiltinModule('path');
      nodeFs.mkdirSync(takeDir, { recursive: true });
      const stem = (sub: string, name: string) => nodePath.join(takeDir, sub, name);
      return {
        success: true,
        takeDir,
        files: { main: stem('main', '01-main.wav'), measurement: stem('measurement', '01-measurement.wav') },
        armed: [stem('inputs-1', '01-board-usb-ch-3.wav'), stem('inputs-1', '02-board-usb-ch-5-6.wav')],
        playable: true,
        playbackSkipped: [],
      };
    });
    ipcMain.removeHandler('start-take-playback');
    ipcMain.handle('start-take-playback', (_e, dir: string) => { g.__log.playbackStarts.push(dir); return { success: true }; });
    ipcMain.removeHandler('stop-take-playback');
    ipcMain.handle('stop-take-playback', () => { g.__log.playbackStops += 1; return { success: true }; });
    ipcMain.removeHandler('start-live');
    ipcMain.handle('start-live', () => { g.__log.startLive += 1; return { success: true }; });
  }, TAKE_DIR);
}

const ipcLog = (app: ElectronApplication) => app.evaluate(() => (globalThis as unknown as { __log: Log }).__log);
const measurementCalls = (app: ElectronApplication) => app.evaluate(
  () => (globalThis as unknown as { __sbMeasurementCalls?: MeasurementCall[] }).__sbMeasurementCalls ?? [],
);

async function send(app: ElectronApplication, channel: string, payload: unknown): Promise<void> {
  await app.evaluate(({ BrowserWindow }, { ch, data }) => {
    BrowserWindow.getAllWindows()[0].webContents.send(ch, data);
  }, { ch: channel, data: payload });
}

// The Analyze RTA is listening and paints a fresh room tick.
async function expectListenLive(app: ElectronApplication, window: Page, rms: number): Promise<void> {
  await expect(window.locator('body')).toHaveClass(/analyze-listening/);
  await send(app, 'measurement-event', {
    type: 'meter', ts: 0, channels: [{
      index: 0, name: 'Room', rms, peak: rms + 18, clipping: false, centroid: 1000, rolloff: 0,
      bands: { sub_bass: -40, bass: -34, low_mid: -28, mid: -24, high_mid: -32, presence: -44, brilliance: -60 },
      curve: new Array(48).fill(rms),
    }],
  });
  await expect(window.locator('#analyze-live-island .eq-pane-primary')).toContainText('Room —');
}

test.describe('Analyze: arm, monitor, record and play back a take without Session (#1844)', () => {
  let app: ElectronApplication;
  let window: Page;
  const inputs = () => window.locator('section[aria-label="Record inputs"]');

  test.beforeAll(async () => {
    fs.rmSync(path.dirname(TAKE_DIR), { recursive: true, force: true });
    ({ electronApp: app, window } = await launchApp({ SOUND_BUDDY_FEATURES: 'record' }));
    await stubIpc(app);
    await window.evaluate(async () => {
      const w = window as unknown as { rendererStores: { liveCapture: { getState(): { loadDevices(): Promise<void> } } } };
      await w.rendererStores.liveCapture.getState().loadDevices();
    });
  });

  test.afterAll(async () => {
    await app.close();
  });

  test('arming starts a meters-only monitor and the armed input shows a live level; Listen is untouched', async () => {
    await expect(window.locator('.mode-tab[data-mode="live"]:visible')).toHaveCount(0);
    await expectListenLive(app, window, -30);
    const listenBefore = await measurementCalls(app);

    await window.locator('#analyze-arm-device').selectOption('0');
    await window.locator('#analyze-arm-channels').selectOption('2');
    await window.locator('#analyze-arm-add').click();
    await window.locator('#analyze-arm-channels').selectOption('4-5');
    await window.locator('#analyze-arm-add').click();

    await expect(inputs().locator('.analyze-armed-row')).toHaveCount(2);
    await expect(inputs()).toContainText(`${defaultTrackName('2')} · Board USB`);
    await expect(inputs()).toContainText(`${defaultTrackName('4-5')} · Board USB`);
    const kickName = inputs().locator('[data-armed-key="0|2"] .analyze-armed-name');
    await expect(kickName).toHaveValue(defaultTrackName('2'));
    await kickName.fill('Kick In');
    await kickName.press('Enter');
    await expect(kickName).toHaveValue('Kick In');
    await expect(window.locator('#analyze-record-inputs-status')).toHaveText('Monitoring 2 inputs · Hear off');
    const log = await ipcLog(app);
    expect(log.monitorStarts.at(-1)).toMatchObject({ hear: false, inputs: [{ device: '0', channels: '2' }, { device: '0', channels: '4-5' }] });

    await send(app, 'record-monitor-event', { type: 'levels', levels: [{ device: '0', channels: '2', rms: -12, peak: -3, clipping: false }] });
    await expect(inputs().locator('[data-armed-key="0|2"] .analyze-armed-meter-fill')).toHaveAttribute('style', /width: 80%/);

    await expectListenLive(app, window, -24);
    expect(await measurementCalls(app)).toEqual(listenBefore);
  });

  test('Hear restarts the monitor with speaker output', async () => {
    await window.locator('#analyze-record-hear').click();
    await expect(window.locator('#analyze-record-hear')).toHaveAttribute('aria-pressed', 'true');
    expect((await ipcLog(app)).monitorStarts.at(-1)?.hear).toBe(true);
  });

  test('header Record records the armed inputs with Main + Measurement; monitoring and Listen keep running', async () => {
    const before = await ipcLog(app);
    const listenBefore = await measurementCalls(app);
    const record = window.locator('#record-button');
    await expect(record).toHaveAttribute('aria-label', 'Record Main + Measurement + 2 armed inputs — press to start');

    await record.click();

    await expect(record).toHaveAttribute('aria-pressed', 'true');
    await expect(window.locator('#analyze-record-inputs-status')).toHaveText('Recording — Analyze keeps listening');
    await expect(window.locator('#analyze-arm-add')).toBeDisabled();
    const started = await ipcLog(app);
    expect(started.takeStarts).toHaveLength(1);
    expect(started.takeStarts[0].armed).toEqual([
      { device: '0', channels: '2', label: 'Kick In' },
      { device: '0', channels: '4-5', label: defaultTrackName('4-5') },
    ]);
    expect(started.monitorStarts).toHaveLength(before.monitorStarts.length);
    expect(started.monitorStops).toBe(before.monitorStops);
    expect(started.startLive).toBe(0);
    await expectListenLive(app, window, -18);

    await record.click();

    await expect(record).toHaveAttribute('aria-pressed', 'false');
    await expect(window.locator('#analyze-take-play')).toHaveText('Play take');
    await expect(inputs()).toContainText('sound-buddy-20261129-150000-000');
    expect(await measurementCalls(app)).toEqual(listenBefore);
    await expect(window.locator('.mode-tab[data-mode="live"]:visible')).toHaveCount(0);
  });

  test('Play plays the take as one (Hear turns off, no new recording); Stop and the end both return to Play', async () => {
    const before = await ipcLog(app);

    await window.locator('#analyze-take-play').click();

    await expect(window.locator('#analyze-take-play')).toHaveText('Play from start');
    await expect(window.locator('#analyze-record-inputs-status')).toHaveText('Playing the take');
    await expect(window.locator('#analyze-record-hear')).toHaveAttribute('aria-pressed', 'false');
    const playing = await ipcLog(app);
    expect(playing.playbackStarts).toEqual([TAKE_DIR]);
    expect(playing.monitorStarts.at(-1)?.hear).toBe(false);
    expect(playing.takeStarts).toHaveLength(before.takeStarts.length);
    await expect(window.locator('#record-button')).toHaveAttribute('aria-pressed', 'false');

    await window.locator('#analyze-take-stop').click();
    await expect(window.locator('#analyze-take-play')).toHaveText('Play take');
    expect((await ipcLog(app)).playbackStops).toBe(1);

    await window.locator('#analyze-take-play').click();
    await expect(window.locator('#analyze-take-play')).toHaveText('Play from start');
    await send(app, 'take-playback-event', { type: 'ended' });
    await expect(window.locator('#analyze-take-play')).toHaveText('Play take');
    await expect(window.locator('#analyze-record-inputs-status')).toHaveText('Monitoring 2 inputs · Hear off');
  });

  test('Add all inputs adds a mono track for each input no track records yet, never more than the device has', async () => {
    // Board USB (8 inputs) already has Ch 3 and the Ch 5–6 pair: Add all
    // inputs fills the other 6 inputs, ending with the last one.
    const tracks = 7;
    await window.locator('#analyze-arm-device').selectOption('0');
    await window.locator('#analyze-arm-all').click();
    await expect(inputs().locator('.analyze-armed-row')).toHaveCount(tracks);
    await expect(inputs().locator('[data-armed-key="0|7"]')).toHaveCount(1);
    await expect(inputs().locator('[data-armed-key="0|4"]')).toHaveCount(0);
    expect((await ipcLog(app)).monitorStarts.at(-1)?.inputs).toHaveLength(tracks);
    await window.locator('#analyze-arm-all').click();
    await expect(inputs().locator('.analyze-armed-row')).toHaveCount(tracks);
  });

  test('Add all inputs on a 32-input Dante fixture adds 32 tracks named Ch 1 to Ch 32', async () => {
    await window.locator('#analyze-arm-device').selectOption('2');
    await expect(window.locator('#analyze-arm-channels option')).toHaveCount(48);
    await window.locator('#analyze-arm-all').click();
    const dante = inputs().locator('.analyze-armed-row[data-armed-key^="2|"]');
    await expect(dante).toHaveCount(32);
    const names = await dante.locator('.analyze-armed-name').evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value));
    expect(new Set(names).size).toBe(32);
    expect(names.at(-1)).toBe(defaultTrackName('31'));
    await expect(inputs().locator('.analyze-armed-list')).toHaveCSS('overflow-y', 'auto');
    while (await dante.count() > 0) await dante.locator('.analyze-armed-remove').first().click();
  });

  test('removing every track stops the monitor', async () => {
    const before = await ipcLog(app);
    await inputs().locator('[data-armed-key="0|4-5"] .analyze-armed-remove').click();
    await expect(inputs().locator('.analyze-armed-row')).toHaveCount(6);
    while (await inputs().locator('.analyze-armed-remove').count() > 0) {
      await inputs().locator('.analyze-armed-remove').first().click();
    }
    await expect(inputs().locator('.analyze-armed-row')).toHaveCount(0);
    expect((await ipcLog(app)).monitorStops).toBe(before.monitorStops + 1);
  });
});
