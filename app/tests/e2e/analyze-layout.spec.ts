// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { test, expect, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';
import { launchApp } from './e2e-helpers';

// Analyze text collisions: with a 32 input room mic device the Channel picker
// shows above the room card, and the target legend sits below it. The card
// used to shrink below its own content, so the Room header landed on the
// Channel row and the band labels on the legend. This measures the real
// layout at the window sizes engineers use (main.ts minimum 900x600 up to 13
// and 14 inch laptops). xvfb or the host display may clamp setSize, so the
// size actually reached is read back and only 900x600 and 1200x800 must
// reach their exact size. IPC stubbed (launchApp's start-measurement stub),
// no mic. SB_ANALYZE_SHOTS_DIR=<dir> also saves a screenshot per size.

const SHOTS_DIR = process.env.SB_ANALYZE_SHOTS_DIR;
const DANTE_INDEX = 2;
const DANTE_INPUTS = 32;
const ROOM_GRID_POINTS = 48;
const ROOM_RMS_DB = -30;
// Sub pixel rounding between boxes that touch.
const EPS = 0.5;

interface WindowSize { w: number; h: number; mustReach: boolean }
const SIZES: WindowSize[] = [
  { w: 900, h: 600, mustReach: true },
  { w: 1200, h: 800, mustReach: true },
  { w: 1440, h: 900, mustReach: false },
  { w: 1512, h: 982, mustReach: false },
  // Wide and short: the plot is limited by the card's height, not its width.
  { w: 1440, h: 600, mustReach: false },
];

interface Box { top: number; bottom: number; left: number; right: number }
interface Geometry {
  inner: { w: number; h: number };
  channel: Box;
  header: Box;
  card: Box;
  fit: Box;
  legend: Box;
  labels: Box[];
  settings: Box;
  selectInWrap: boolean;
  appearance: string;
}

async function stubDevices(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ ipcMain }, inputs) => {
    ipcMain.removeHandler('list-devices');
    ipcMain.handle('list-devices', () => ({
      success: true,
      micAccess: 'granted',
      devices: [
        { index: 0, name: 'Board USB', channels: 8, default_sr: 48000 },
        { index: 1, name: 'UMIK-1', channels: 1, default_sr: 48000 },
        { index: 2, name: 'Dante Virtual Soundcard', channels: inputs, default_sr: 48000 },
      ],
    }));
  }, DANTE_INPUTS);
}

// One room meter tick so the card renders the plot, its labels and the legend.
async function sendRoomTick(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ BrowserWindow }, { points, rms }) => {
    BrowserWindow.getAllWindows()[0].webContents.send('measurement-event', {
      type: 'meter', ts: 0, channels: [{
        index: 0, name: 'Room', rms, peak: rms + 18, clipping: false, centroid: 1000, rolloff: 0,
        bands: { sub_bass: -40, bass: -34, low_mid: -28, mid: -24, high_mid: -32, presence: -44, brilliance: -60 },
        curve: new Array(points).fill(rms),
      }],
    });
  }, { points: ROOM_GRID_POINTS, rms: ROOM_RMS_DB });
}

async function resize(app: ElectronApplication, window: Page, size: WindowSize): Promise<{ w: number; h: number }> {
  await app.evaluate(({ BrowserWindow }, [w, h]) => {
    BrowserWindow.getAllWindows()[0].setContentSize(w, h);
  }, [size.w, size.h] as [number, number]);
  if (size.mustReach) {
    await window.waitForFunction(([w, h]) => window.innerWidth === w && window.innerHeight === h, [size.w, size.h]);
  } else {
    // A clamped host never reaches the size; give the resize time to land.
    await window.waitForFunction(([w, h]) => window.innerWidth === w && window.innerHeight === h, [size.w, size.h], { timeout: 2_000 })
      .catch((err: Error) => { console.warn(`analyze-layout: ${size.w}x${size.h} clamped (${err.name})`); });
  }
  // Two frames so layout settles after the resize.
  await window.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  return window.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }));
}

async function measure(window: Page): Promise<Geometry> {
  return window.evaluate(() => {
    const island = document.getElementById('analyze-live-island')!;
    const box = (el: Element | null): { top: number; bottom: number; left: number; right: number } => {
      const r = el!.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, left: r.left, right: r.right };
    };
    const select = island.querySelector('#analyze-listen-channel') as HTMLSelectElement;
    return {
      inner: { w: window.innerWidth, h: window.innerHeight },
      channel: box(island.querySelector('.analyze-listen-channel')),
      header: box(island.querySelector('.eq-pane-primary > .eq-pane-header')),
      card: box(island.querySelector('.eq-pane-primary')),
      fit: box(island.querySelector('.eq-pane-primary .veq-fit')),
      legend: box(island.querySelector('.analyze-live-legend')),
      labels: [...island.querySelectorAll('.eq-pane-primary .veq-label')].map((el) => box(el)),
      settings: box(document.getElementById('settings-btn')),
      selectInWrap: !!select.parentElement?.classList.contains('select-wrap'),
      appearance: getComputedStyle(select).appearance,
    };
  });
}

test.describe('Analyze: no text collisions at laptop window sizes', () => {
  let app: ElectronApplication;
  let window: Page;

  test.beforeAll(async () => {
    ({ electronApp: app, window } = await launchApp());
    await stubDevices(app);
    await window.evaluate(async () => {
      const w = window as unknown as { rendererStores: { liveCapture: { getState(): { loadDevices(): Promise<void> } } } };
      await w.rendererStores.liveCapture.getState().loadDevices();
    });
    await window.locator('#settings-btn').click();
    await window.locator('#settings-tab-btn-audio').click();
    await window.locator('#secondary-measurement-device').selectOption(String(DANTE_INDEX));
    await window.locator('#settings-dialog-done').click();
    await expect(window.locator('#settings-dialog')).toBeHidden();
    await window.locator('#nav-analyze').click();
    await expect(window.locator('#analyze-live-eq-stop')).toBeVisible();
    await expect(window.locator('#analyze-listen-channel option')).toHaveCount(DANTE_INPUTS);
    await sendRoomTick(app);
    await expect(window.locator('#analyze-live-island .eq-pane-primary .veq-fit')).toBeVisible();
    await expect(window.locator('#analyze-live-island .analyze-live-legend')).toBeVisible();
  });

  test.afterAll(async () => {
    await app.close();
  });

  for (const size of SIZES) {
    test(`${size.w}x${size.h}: Channel above the Room header, labels above the legend, content inside the card, header chrome on screen`, async () => {
      const reached = await resize(app, window, size);
      if (size.mustReach) expect(reached).toEqual({ w: size.w, h: size.h });
      if (SHOTS_DIR) {
        fs.mkdirSync(SHOTS_DIR, { recursive: true });
        await window.screenshot({ path: path.join(SHOTS_DIR, `analyze-${size.w}x${size.h}.png`) });
      }
      const g = await measure(window);
      console.log(`analyze-layout ${size.w}x${size.h}: ${JSON.stringify(g)}`);

      expect(g.channel.bottom).toBeLessThanOrEqual(g.header.top + EPS);
      expect(g.labels.length).toBeGreaterThan(0);
      for (const label of g.labels) expect(label.bottom).toBeLessThanOrEqual(g.legend.top + EPS);
      for (const inner of [g.header, g.fit, ...g.labels]) {
        expect(inner.top).toBeGreaterThanOrEqual(g.card.top - EPS);
        expect(inner.bottom).toBeLessThanOrEqual(g.card.bottom + EPS);
        expect(inner.left).toBeGreaterThanOrEqual(g.card.left - EPS);
        expect(inner.right).toBeLessThanOrEqual(g.card.right + EPS);
      }
      expect(g.card.bottom).toBeLessThanOrEqual(g.legend.top + EPS);
      // A crowded tab bar scrolls; the header's right-hand chrome stays on screen.
      expect(g.settings.right).toBeLessThanOrEqual(g.inner.w + EPS);
      expect(g.selectInWrap).toBe(true);
      expect(g.appearance).toBe('none');
    });
  }
});
