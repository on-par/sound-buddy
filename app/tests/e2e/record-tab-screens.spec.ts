// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { test, expect, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';
import { launchApp, withRetry } from './e2e-helpers';
import { CLIP_READOUT, METER_TICKS_DB, SILENT_READOUT, cssPercent, dbToPercent, meterFillStyle, peakReadout } from '../../renderer/src/record-meter';

// Record tab screens (PR proof): the DAW style track list on a 32 input
// Dante Virtual Soundcard fixture, idle, full, a mono to stereo flip,
// recording, Save Rig, a partial Recall Rig, and Analyze showing the Record
// tab's rolling dot. IPC stubbed at the main process boundary like
// record-tab.spec.ts (no stream.py, no mic); save-record-rigs is
// the real handler (launchApp seeds a Pro license). Screenshots are written
// only when SB_RECORD_SHOTS_DIR is set (the *-screens.spec.ts precedent);
// the behavior assertions always run. Headless via launchApp.

const SHOTS_DIR = process.env.SB_RECORD_SHOTS_DIR;
const WIDE: [number, number] = [1200, 800];
const NARROW: [number, number] = [900, 600];
const DANTE_INDEX = 2;
const DANTE_INPUTS = 32;
const BOARD_INPUTS = 8;
const RIG_NAME = 'Sunday 9am';
const TAKE_DIR = path.join(__dirname, '..', '..', 'test-results', `record-tab-screens-${process.pid}`, 'sound-buddy-20261220-093000-000');

interface Device { index: number; name: string; channels: number; default_sr: number }
const BOARD: Device = { index: 0, name: 'Board USB', channels: BOARD_INPUTS, default_sr: 48000 };
const UMIK: Device = { index: 1, name: 'UMIK-1', channels: 1, default_sr: 48000 };
const DANTE: Device = { index: DANTE_INDEX, name: 'Dante Virtual Soundcard', channels: DANTE_INPUTS, default_sr: 48000 };

interface Log {
  devices: Device[];
  monitorStarts: { inputs: { device?: string; channels: string; label: string }[]; hear: boolean }[];
  monitorStops: number;
  takeStarts: Record<string, unknown>[];
  takeStops: number;
}

let app: ElectronApplication;
let window: Page;

async function stubIpc(): Promise<void> {
  await withRetry(() => app.evaluate(({ ipcMain }, { takeDir, devices }) => {
    const g = globalThis as unknown as { __rec: Log };
    g.__rec = { devices, monitorStarts: [], monitorStops: 0, takeStarts: [], takeStops: 0 };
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
    ipcMain.handle('start-record-take', (_e, opts: Record<string, unknown>) => {
      g.__rec.takeStarts.push(opts);
      return { success: true, recordDir: '/Users/engineer/Music/Sound Buddy', usedDefaultDir: false };
    });
    ipcMain.removeHandler('stop-record-take');
    ipcMain.handle('stop-record-take', () => {
      g.__rec.takeStops += 1;
      const nodeFs = process.getBuiltinModule('fs');
      const nodePath = process.getBuiltinModule('path');
      nodeFs.mkdirSync(takeDir, { recursive: true });
      const stem = (sub: string, name: string) => nodePath.join(takeDir, sub, name);
      // One stem per track the take started with, so the take reads complete.
      const started = (g.__rec.takeStarts.at(-1)?.armed ?? []) as { label: string }[];
      const slug = (label: string) => label.toLowerCase().replace(/[^a-z0-9]+/g, '-');
      return {
        success: true,
        takeDir,
        files: { main: stem('main', '01-main.wav'), measurement: stem('measurement', '01-measurement.wav') },
        armed: started.map((t, i) => stem('inputs-1', `${String(i + 1).padStart(2, '0')}-${slug(t.label)}.wav`)),
        playable: true,
        playbackSkipped: [],
      };
    });
    ipcMain.removeHandler('start-take-playback');
    ipcMain.handle('start-take-playback', () => ({ success: true }));
    ipcMain.removeHandler('stop-take-playback');
    ipcMain.handle('stop-take-playback', () => ({ success: true }));
  }, { takeDir: TAKE_DIR, devices: [BOARD, UMIK, DANTE] }));
}

const log = () => app.evaluate(() => (globalThis as unknown as { __rec: Log }).__rec);

async function setDevices(devices: Device[]): Promise<void> {
  await app.evaluate((_e, list) => { (globalThis as unknown as { __rec: Log }).__rec.devices = list; }, devices);
  await window.evaluate(async () => {
    const w = window as unknown as { rendererStores: { liveCapture: { getState(): { loadDevices(): Promise<void> } } } };
    await w.rendererStores.liveCapture.getState().loadDevices();
  });
}

async function setSize([w, h]: [number, number]): Promise<void> {
  await app.evaluate(({ BrowserWindow }, [cw, ch]) => { BrowserWindow.getAllWindows()[0].setContentSize(cw, ch); }, [w, h] as [number, number]);
  await window.setViewportSize({ width: w, height: h });
}

async function levels(entries: { channels: string; rms: number; clipping?: boolean }[]): Promise<void> {
  await app.evaluate(({ BrowserWindow }, list) => {
    BrowserWindow.getAllWindows()[0].webContents.send('record-monitor-event', {
      type: 'levels',
      levels: list.map((l) => ({ device: '2', channels: l.channels, rms: l.rms, peak: l.rms + 9, clipping: l.clipping === true })),
    });
  }, entries);
}

async function shot(name: string): Promise<void> {
  if (!SHOTS_DIR) return;
  fs.mkdirSync(SHOTS_DIR, { recursive: true });
  // Let the meter patch (one animation frame) and transitions settle.
  await window.waitForTimeout(250);
  await window.screenshot({ path: path.join(SHOTS_DIR, name) });
}

// Pixel's DAW layout at this window size: a fixed width Track Header (358px,
// 300px at 960px and below with one device), a fluid meter lane, no
// horizontal scroll anywhere, header cells that neither overlap nor spill,
// and one ruler: the scale row's meterbox, every row's meterbox and their
// gridlines and ticks share x positions (within half a pixel).
interface Layout { header: number; lane: number; badgeShown: boolean; problems: string[] }

async function daw(): Promise<Layout> {
  return window.evaluate((tickCount) => {
    const problems: string[] = [];
    // Sub pixel rounding allowance for box edges, and for a tick label's
    // centre against its gridline; the 8px scrollbar gutter; the 24px Remove.
    const EDGE_PX = 0.5;
    const TICK_PX = 1;
    const GUTTER_PX = 8;
    const REMOVE_HIT_PX = 24;
    const near = (a: number, b: number) => Math.abs(a - b) <= EDGE_PX;
    const page = document.documentElement;
    if (page.scrollWidth > page.clientWidth) problems.push('page scrolls sideways');
    const scroller = document.querySelector<HTMLElement>('.record-track-scroll')!;
    if (scroller.scrollWidth !== scroller.clientWidth) problems.push(`track list scrolls sideways (${scroller.scrollWidth} > ${scroller.clientWidth})`);
    const scale = document.querySelector<HTMLElement>('.record-track-scale')!;
    const scaleBox = scale.querySelector<HTMLElement>('.record-meterbox')!.getBoundingClientRect();
    const ticks = [...scale.querySelectorAll<HTMLElement>('.record-scale-tick')];
    if (ticks.length !== tickCount) problems.push(`scale has ${ticks.length} ticks`);
    const rowsEls = [...document.querySelectorAll<HTMLElement>('.record-track-row')];
    const header = rowsEls[0]?.querySelector<HTMLElement>('.record-track-header')!.getBoundingClientRect();
    const lane = rowsEls[0]?.querySelector<HTMLElement>('.record-track-lane')!.getBoundingClientRect();
    rowsEls.slice(0, 4).forEach((row, i) => {
      const r = row.getBoundingClientRect();
      const list = scroller.getBoundingClientRect();
      if (r.right > list.right) problems.push(`row ${i} overflows the list`);
      const head = row.querySelector<HTMLElement>('.record-track-header')!;
      const hb = head.getBoundingClientRect();
      const cells = [...head.children].map((c) => c.getBoundingClientRect()).filter((b) => b.width > 0);
      for (let c = 1; c < cells.length; c++) if (cells[c].left < cells[c - 1].right - TICK_PX) problems.push(`row ${i} header cell ${c} overlaps`);
      if (cells.some((b) => b.right > hb.right + EDGE_PX)) problems.push(`row ${i} header spills into the lane`);
      const box = row.querySelector<HTMLElement>('.record-meterbox')!.getBoundingClientRect();
      if (!near(box.left, scaleBox.left) || !near(box.right, scaleBox.right)) problems.push(`row ${i} meterbox is off the ruler`);
      const lines = [...row.querySelectorAll<HTMLElement>('.record-gridline')];
      if (lines.length !== tickCount) problems.push(`row ${i} has ${lines.length} gridlines`);
      lines.forEach((line, t) => {
        const x = line.getBoundingClientRect();
        const align = line.dataset.align;
        const lineX = align === 'end' ? x.right : x.left;
        const tick = ticks[t]?.getBoundingClientRect();
        if (!tick || tick.width === 0) return;
        let tickX = (tick.left + tick.right) / 2;
        if (align === 'start') tickX = tick.left;
        else if (align === 'end') tickX = tick.right;
        if (Math.abs(lineX - tickX) > TICK_PX) problems.push(`row ${i} gridline ${t} is ${lineX - tickX}px off its tick`);
      });
      const peak = row.querySelector<HTMLElement>('.record-track-peak')!.getBoundingClientRect();
      const remove = row.querySelector<HTMLElement>('.record-track-remove')!.getBoundingClientRect();
      const l = row.querySelector<HTMLElement>('.record-track-lane')!.getBoundingClientRect();
      if (peak.left < box.right - EDGE_PX) problems.push(`row ${i} readout overlaps the meter`);
      if (remove.left < peak.right) problems.push(`row ${i} remove overlaps the readout`);
      if (remove.right > l.right - GUTTER_PX) problems.push(`row ${i} remove has no gutter to its right`);
      if (Math.round(remove.width) !== REMOVE_HIT_PX || Math.round(remove.height) !== REMOVE_HIT_PX) problems.push(`row ${i} remove is not 24x24`);
    });
    const badge = rowsEls[0]?.querySelector<HTMLElement>('.record-track-device');
    return {
      header: header ? Math.round(header.width) : 0,
      lane: lane ? Math.round(lane.width) : 0,
      badgeShown: badge ? badge.getBoundingClientRect().width > 0 : false,
      problems,
    };
  }, METER_TICKS_DB.length);
}

async function expectDaw(expected: { header: number; badgeShown: boolean }): Promise<Layout> {
  const layout = await daw();
  expect(layout.problems).toEqual([]);
  expect(layout.header).toBe(expected.header);
  expect(layout.badgeShown).toBe(expected.badgeShown);
  expect(layout.lane).toBeGreaterThan(layout.header);
  return layout;
}

const HEADER_WIDE = 358;
const HEADER_COMPACT = 300;
const HEADER_COMPACT_MIXED = 340;

const rows = () => window.locator('#record-track-list .record-track-row');
const row = (key: string) => window.locator(`.record-track-row[data-key="${key}"]`);

test.describe.configure({ mode: 'serial' });

test.describe('Record tab screens (32 input Dante fixture)', () => {
  test.beforeAll(async () => {
    fs.rmSync(path.dirname(TAKE_DIR), { recursive: true, force: true });
    ({ electronApp: app, window } = await launchApp());
    await stubIpc();
    await setSize(WIDE);
    await window.evaluate(() => (window as unknown as { rendererHydration: Promise<unknown> }).rendererHydration);
    await setDevices([BOARD, UMIK, DANTE]);
    await window.locator('#nav-record').click();
    await expect(window.locator('#tab-record')).toBeVisible();
  });

  test.afterAll(async () => {
    await app?.close();
  });

  test('idle and empty', async () => {
    await expect(window.locator('#record-track-list')).toBeVisible();
    await expect(rows()).toHaveCount(0);
    await expect(window.locator('#record-transport-toggle')).toBeEnabled();
    await expect(window.locator('#record-add-track')).toBeEnabled();
    await expect(window.locator('#record-rig-recall')).toBeDisabled();
    await shot('record-idle-empty.png');
  });

  test('Add all inputs on the Dante fixture: 32 rows, one monitor start with every input', async () => {
    await window.locator('#record-add-device').selectOption(String(DANTE_INDEX));
    await expect(window.locator('#record-add-input option')).toHaveCount(DANTE_INPUTS);
    await window.locator('#record-add-all').click();
    await expect(rows()).toHaveCount(DANTE_INPUTS);
    await expect(window.locator('#record-add-track')).toBeDisabled();
    expect((await log()).monitorStarts.at(-1)?.inputs).toHaveLength(DANTE_INPUTS);

    const names = ['Kick', 'Snare', 'Hi Hat', 'Tom 1', 'Bass DI', 'Keys L', 'Keys R', 'Pastor'];
    for (const [i, name] of names.entries()) {
      const input = row(`2|${i}`).locator('.record-track-name');
      await input.fill(name);
      await input.press('Enter');
      await expect(input).toHaveValue(name);
    }
    await levels([
      { channels: '0', rms: -14 }, { channels: '1', rms: -9 }, { channels: '2', rms: -30 }, { channels: '3', rms: -40 },
      { channels: '4', rms: -20 }, { channels: '5', rms: -2, clipping: true }, { channels: '6', rms: -24 }, { channels: '7', rms: -11 },
    ]);
    // Fills follow the RMS on the calibrated ruler; the peak tick sits at the held peak.
    const fill = (key: string) => row(key).locator('.record-track-meter-fill');
    await expect(fill('2|1')).toHaveAttribute('style', new RegExp(`width: ${meterFillStyle(dbToPercent(-9)).width}`));
    await expect(fill('2|5')).toHaveAttribute('style', new RegExp(`width: ${meterFillStyle(dbToPercent(-2)).width}`));
    await expect(row('2|0').locator('.record-track-meter-peak')).toHaveAttribute('style', new RegExp(`left: ${cssPercent(dbToPercent(-5))}`));
    // PEAK readouts: the fixture's peak is rms + 9 dB.
    await expect(row('2|0').locator('.record-track-peak')).toHaveText(peakReadout(-5, false).text);
    await expect(row('2|0').locator('.record-track-peak')).toHaveAttribute('data-readout', 'hot');
    await expect(row('2|3').locator('.record-track-peak')).toHaveText(peakReadout(-31, false).text);
    await expect(row('2|5').locator('.record-track-peak')).toHaveText(CLIP_READOUT);
    await expect(row('2|5')).toHaveAttribute('data-clip', 'true');
    await expect(row('2|5').locator('.record-track-meter-clip')).toBeVisible();
    await expect(row('2|20').locator('.record-track-peak')).toHaveText(SILENT_READOUT);
    await expect(row('2|0').locator('.record-track-meter-peak')).toBeVisible();
    await expect(row('2|20').locator('.record-track-meter-peak')).toBeHidden();
    // Default Ch N names are muted; edited names are not.
    await expect(row('2|20').locator('.record-track-name')).toHaveAttribute('data-default', 'true');
    await expect(row('2|0').locator('.record-track-name')).toHaveAttribute('data-default', 'false');
    await expect(row('2|0').locator('.record-track-device')).toHaveText('Dante');
    await expect(row('2|0').locator('.record-track-device')).toHaveAttribute('title', DANTE.name);
    await expect(window.locator('.record-track-scroll')).toHaveCSS('overflow-y', 'auto');
    await expect(window.locator('.record-track-scale')).toHaveCSS('position', 'sticky');
    await expectDaw({ header: HEADER_WIDE, badgeShown: true });
    await shot('record-32-tracks.png');
    await setSize(NARROW);
    await expectDaw({ header: HEADER_COMPACT, badgeShown: false });
    await expect(window.locator('.record-scale-dev')).toBeHidden();
    await shot('record-32-tracks-900x600.png');
    await setSize(WIDE);

    // The scale row stays put while the list scrolls.
    const SCROLL_PX = 300;
    const STICKY_TOLERANCE_PX = 0.5;
    const scaleTop = await window.locator('.record-track-scale').evaluate((el) => el.getBoundingClientRect().top);
    await window.locator('.record-track-scroll').evaluate((el, px) => { el.scrollTop = px; }, SCROLL_PX);
    expect(await window.locator('.record-track-scroll').evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    const scrolledTop = await window.locator('.record-track-scale').evaluate((el) => el.getBoundingClientRect().top);
    expect(Math.abs(scrolledTop - scaleTop)).toBeLessThanOrEqual(STICKY_TOLERANCE_PX);
    await window.locator('.record-track-scroll').evaluate((el) => { el.scrollTop = 0; });
  });

  test('a row flips mono to stereo in place, and the last input cannot', async () => {
    await expect(row('2|8')).toHaveAttribute('data-width', 'mono');
    await shot('record-flip-before.png');
    const before = (await log()).monitorStarts.length;

    await row('2|8').locator('.record-track-flip [data-width="stereo"]').click();

    await expect(row('2|8-9')).toHaveAttribute('data-width', 'stereo');
    await expect(row('2|9')).toHaveCount(0);
    await expect(rows()).toHaveCount(DANTE_INPUTS - 1);
    // Same row position: still the ninth row.
    await expect(rows().nth(8)).toHaveAttribute('data-key', '2|8-9');
    // A stereo row stacks two meter tracks, L over R.
    await expect(row('2|8-9').locator('.record-track-meter')).toHaveCount(2);
    await expect(row('2|8-9').locator('.record-track-input')).toHaveText('Ch 9+10');
    expect((await log()).monitorStarts.length).toBe(before + 1);
    const last = row(`2|${DANTE_INPUTS - 1}`).locator('.record-track-flip [data-width="stereo"]');
    await expect(last).toBeDisabled();
    await expect(last).toHaveAttribute('title', /\S/);
    await shot('record-flip-after.png');
  });

  test('a stereo row flips back to mono in place: one track, the right input freed, no new row', async () => {
    const before = (await log()).monitorStarts.length;

    await row('2|8-9').locator('.record-track-flip [data-width="mono"]').click();

    await expect(row('2|8')).toHaveAttribute('data-width', 'mono');
    await expect(row('2|9')).toHaveCount(0);
    await expect(rows()).toHaveCount(DANTE_INPUTS - 1);
    await expect(rows().nth(8)).toHaveAttribute('data-key', '2|8');
    // Ch 10 left the track and is free to add again.
    await expect(window.locator('#record-add-input option[value="9"]')).toHaveCount(1);
    expect((await log()).monitorStarts.length).toBe(before + 1);

    // Back to stereo for the specs below: Ch 10 is free, so nothing merges.
    await row('2|8').locator('.record-track-flip [data-width="stereo"]').click();
    await expect(row('2|8-9')).toHaveAttribute('data-width', 'stereo');
    await expect(rows()).toHaveCount(DANTE_INPUTS - 1);
  });

  test('recording locks the list; the take keeps rolling on Analyze with the Record tab dot', async () => {
    const before = await log();
    await window.locator('#record-transport-toggle').click();
    await expect(window.locator('#record-transport-toggle')).toHaveAttribute('aria-pressed', 'true');
    await expect(window.locator('#nav-record')).toHaveAttribute('data-recording', 'true');
    await expect(row('2|0').locator('.record-track-name')).toBeDisabled();
    await expect(window.locator('#record-add-all')).toBeDisabled();
    await expect(window.locator('#record-rig-save')).toBeDisabled();
    await expect(row('2|0').locator('.record-track-status')).toHaveAttribute('data-status', 'recording');
    const started = await log();
    expect(started.takeStarts).toHaveLength(before.takeStarts.length + 1);
    expect(started.monitorStops).toBe(before.monitorStops);
    const elapsed = await window.locator('#record-elapsed').textContent();
    await expect(window.locator('#record-elapsed')).not.toHaveText(elapsed ?? '', { timeout: 3_000 });
    await levels([{ channels: '0', rms: -16 }, { channels: '1', rms: -10 }, { channels: '2', rms: -28 }, { channels: '8-9', rms: -21 }]);
    // The monitor status stays up under the take, counting inputs (31 tracks, 32 inputs).
    await expect(window.locator('#record-tracks-status')).toBeVisible();
    await expect(window.locator('#record-tracks-status')).toContainText(String(DANTE_INPUTS));
    await expectDaw({ header: HEADER_WIDE, badgeShown: true });
    await shot('record-recording.png');
    await setSize(NARROW);
    await expectDaw({ header: HEADER_COMPACT, badgeShown: false });
    await shot('record-recording-900x600.png');
    await setSize(WIDE);

    await window.locator('#nav-analyze').click();
    await expect(window.locator('#tab-record')).toBeHidden();
    await expect(window.locator('#nav-record .tab-rec-dot')).toBeVisible();
    await shot('analyze-rolling-dot.png');
    expect((await log()).takeStops).toBe(0);

    await window.locator('#nav-record').click();
    await expect(rows()).toHaveCount(DANTE_INPUTS - 1);
    await window.locator('#record-transport-toggle').click();
    await expect(window.locator('#record-take-play')).toBeEnabled();
    await expect(window.locator('#nav-record')).not.toHaveAttribute('data-recording', 'true');
    const stopped = await log();
    expect(stopped.takeStops).toBe(1);
    expect(stopped.takeStarts).toHaveLength(started.takeStarts.length);
  });

  test('Save Rig names the rig through the shared dialog', async () => {
    // A second device so a later recall can be partial.
    await window.locator('#record-add-device').selectOption(String(BOARD.index));
    await window.locator('#record-add-all').click();
    await expect(rows()).toHaveCount(DANTE_INPUTS - 1 + BOARD_INPUTS);

    await window.locator('#record-rig-save').click();
    await expect(window.locator('#rig-dialog')).toBeVisible();
    await window.locator('#rig-dialog-input').fill(RIG_NAME);
    await window.locator('#rig-dialog-ok').click();
    await expect(window.locator('#rig-dialog')).toBeHidden();
    await expect(window.locator('#record-rig-select option')).toHaveCount(1);
    await expect(window.locator('#record-rig-select')).toBeEnabled();
    await expect(window.locator('#record-rig-recall')).toBeEnabled();
    // Mixed devices: the badge tells them apart at every width.
    await expect(window.locator('.record-tracks')).toHaveAttribute('data-devices', 'mixed');
    await expect(row(`${BOARD.index}|0`).locator('.record-track-device')).toHaveText('Board');
    await expectDaw({ header: HEADER_WIDE, badgeShown: true });
    await setSize(NARROW);
    await expectDaw({ header: HEADER_COMPACT_MIXED, badgeShown: true });
    await setSize(WIDE);
    await shot('record-rig-saved.png');
  });

  test('Recall Rig with the Dante unplugged restores the rest and says what is missing', async () => {
    await setDevices([BOARD, UMIK]);
    await window.locator('#record-rig-recall').click();
    await expect(rows()).toHaveCount(BOARD_INPUTS);
    await expect(window.locator('#record-notice')).toBeVisible();
    await expect(window.locator('#record-notice')).toContainText(DANTE.name);
    await expect(window.locator('#record-rig-select option')).toHaveCount(1);
    await shot('record-rig-recalled-partial.png');

    await window.locator('#record-notice .record-notice-dismiss').click();
    await expect(window.locator('#record-notice')).toHaveCount(0);
  });
});
