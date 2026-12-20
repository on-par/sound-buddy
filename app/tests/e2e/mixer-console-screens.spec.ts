// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// The Mixer's Console view (mixer/MixerConsole.tsx), fed from the captured
// scene through the same console-live-state channel the real read uses. The
// Mixer is reached through its own connect path with only the `mixer` flag on,
// so the smart mixing rail stays off. Assertions use structure (ids, data-*
// attributes, classes and counts), never copy. Set SB_MIXER_CONSOLE_SHOTS_DIR
// to also write the review screenshots at 1200x800 and 1440x900.

import { test, expect, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';
import { parseChannelStrips, parseChannelSends, parseConsoleSurfaces } from '@sound-buddy/console/dist-cjs/index.js';
import { launchApp, withRetry } from './e2e-helpers';

const SHOTS_DIR = process.env.SB_MIXER_CONSOLE_SHOTS_DIR;
const IP = '10.0.0.51';
const CHANNELS = 32;
const BANK = 16;
const BANDS = 4;
const SIZES = [
  { width: 1200, height: 800 },
  { width: 1440, height: 900 },
] as const;
// A plausible service mix: vocals and band up, spares quiet. Linear 0..1.
const LEVELS: Record<number, number> = {
  1: 0.42, 2: 0.36, 3: 0.3, 4: 0.28, 5: 0.5, 6: 0.22, 7: 0.33, 8: 0.31,
  9: 0.18, 10: 0.2, 11: 0.12, 12: 0.62, 13: 0.08, 14: 0.05, 15: 0.15, 16: 0.1,
};

const scene = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'packages', 'console', 'src', 'capture-2026-08-16.scn'), 'utf8');

let electronApp: ElectronApplication;
let window: Page;

function liveEvents() {
  const now = Date.now();
  const strips = parseChannelStrips(scene);
  const sends = parseChannelSends(scene);
  const surfaces = parseConsoleSurfaces(scene);
  const main = surfaces.mains.find((m) => m.id === 'st');
  return [
    {
      channels: strips.map((s) => ({ index: s.index, name: s.name, faderDb: s.fader, on: s.on, color: s.color, icon: s.icon, dynamics: s.dynamics })),
      readAt: now,
    },
    {
      stripDetail: strips.map((s) => ({
        index: s.index,
        preamp: { value: s.preamp, readAt: now - 4000 },
        gate: { value: s.gate, readAt: now - 4000 },
        eq: { value: s.eq, readAt: now - 6000 },
        sends: { value: sends.filter((x) => x.channel === s.index).map((x) => ({ bus: x.bus, on: x.on, level: x.level })), readAt: now - 21_000 },
      })),
    },
    {
      surfaces: {
        buses: surfaces.buses.map((b) => ({
          kind: 'bus', index: b.index, name: { value: b.name, readAt: now - 3000 }, mix: { value: { on: b.on, faderDb: b.fader }, readAt: now - 3000 },
        })),
        main: { kind: 'main', index: null, name: { value: main?.name ?? '', readAt: now - 5000 }, mix: { value: { on: main?.on ?? true, faderDb: main?.fader ?? 0 }, readAt: now - 5000 } },
      },
    },
    { link: { status: 'online', metersDegraded: false } },
    {
      meters: {
        inputs: Array.from({ length: CHANNELS }, (_, i) => LEVELS[i + 1] ?? 0.01),
        gateGainReduction: Array(CHANNELS).fill(0),
        dynamicsGainReduction: Array(CHANNELS).fill(0),
      },
    },
  ];
}

async function push(events: unknown[]): Promise<void> {
  await electronApp.evaluate(({ BrowserWindow }, evts) => {
    const wc = BrowserWindow.getAllWindows()[0].webContents;
    for (const e of evts) wc.send('console-live-state', e);
  }, events);
}

async function resize(width: number, height: number): Promise<void> {
  await electronApp.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(size.width, size.height), { width, height });
  await window.setViewportSize({ width, height });
}

const consoleView = () => window.locator('#mixer-console');
const inputStrips = () => consoleView().locator('.mxc-strips [data-strip^="ch-"]');
const detail = () => window.locator('#mixer-console-detail');

test.describe.configure({ mode: 'serial' });

test.describe('Mixer Console view (read-only, fixture-fed)', () => {
  test.beforeAll(async () => {
    ({ electronApp, window } = await launchApp({ SOUND_BUDDY_FEATURES: 'mixer' }));
    await withRetry(() =>
      electronApp.evaluate(({ ipcMain }, ip) => {
        ipcMain.removeHandler('fetch-console-identity');
        ipcMain.handle('fetch-console-identity', () => ({ success: true, identity: { ip, model: 'X32', firmware: '4.06', name: 'FOH' } }));
        ipcMain.removeHandler('start-console-live-state');
        ipcMain.handle('start-console-live-state', () => ({ success: true }));
        ipcMain.removeHandler('stop-console-live-state');
        ipcMain.handle('stop-console-live-state', () => ({ success: true }));
      }, IP)
    );
    await resize(SIZES[1].width, SIZES[1].height);
    await window.evaluate(() => (window as unknown as { rendererHydration: Promise<unknown> }).rendererHydration);
    await window.locator('.mode-tab[data-mode="mixer"]').click();
    await window.locator('#mixer-manual-ip').fill(IP);
    await window.locator('#mixer-manual-submit').click();
    await window.locator('#console-network-consent-allow').click();
    await expect(window.locator('#mixer-root')).toBeVisible();
    await window.locator('#mixer-start-watching').click();
    await push(liveEvents());
    await window.locator('[data-view="console"]').click();
    await expect(consoleView()).toBeVisible();
  });

  test.afterAll(async () => {
    await electronApp.close();
  });

  test('the Console segment is pressed and the first input bank shows sixteen strips plus Main', async () => {
    await expect(window.locator('[data-view="console"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(consoleView().locator('[data-bank="inputs-1"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(consoleView().locator('[data-bank]')).toHaveCount(3);
    await expect(inputStrips()).toHaveCount(BANK);
    await expect(consoleView().locator('[data-strip="main"]')).toBeVisible();
    await expect(inputStrips().first().locator('.mxc-seg.mxc-lit').first()).toBeAttached();
    await expect(inputStrips().first().locator('.mxc-thumb')).toBeVisible();
  });

  test('every strip fits on screen at both review sizes, with the Main strip pinned on the right', async () => {
    for (const size of SIZES) {
      await resize(size.width, size.height);
      const strips = consoleView().locator('.mxc-strips');
      const overflow = await strips.evaluate((el) => el.scrollWidth - el.clientWidth);
      expect(overflow).toBeLessThanOrEqual(1);
      const main = await consoleView().locator('[data-strip="main"]').boundingBox();
      const last = await inputStrips().last().boundingBox();
      expect(main && last && main.x > last.x + last.width).toBe(true);
    }
  });

  test('selecting a strip opens its detail deck; arrow keys step the selection', async () => {
    await inputStrips().nth(4).click();
    await expect(inputStrips().nth(4)).toHaveClass(/mxc-sel/);
    await expect(detail()).toHaveAttribute('data-channel', '5');
    await inputStrips().nth(4).locator('button.mxc-top').focus();
    await window.keyboard.press('ArrowRight');
    await expect(detail()).toHaveAttribute('data-channel', '6');
    await expect(inputStrips().nth(5).locator('button.mxc-top')).toBeFocused();
    await expect(inputStrips().nth(5)).toHaveClass(/mxc-sel/);
  });

  test('the EQ deck shows four numbered nodes and four band cards; a node or a card selects its band', async () => {
    await expect(detail().locator('.mxc-node')).toHaveCount(BANDS);
    await expect(detail().locator('.mxc-band')).toHaveCount(BANDS);
    await detail().locator('.mxc-node[data-band="4"]').click();
    await expect(detail().locator('.mxc-band[data-band="4"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(detail().locator('.mxc-node[data-band="4"]')).toHaveClass(/mxc-node-sel/);
    await detail().locator('.mxc-band[data-band="1"]').click();
    await expect(detail().locator('.mxc-node[data-band="1"]')).toHaveAttribute('aria-pressed', 'true');
    await window.keyboard.press('ArrowRight');
    await expect(detail().locator('.mxc-band[data-band="2"]')).toHaveAttribute('aria-pressed', 'true');
  });

  test('the second input bank pages to channels 17 to 32', async () => {
    await consoleView().locator('[data-bank="inputs-17"]').click();
    await expect(inputStrips()).toHaveCount(BANK);
    await expect(inputStrips().first()).toHaveAttribute('data-strip', 'ch-17');
    await expect(inputStrips().last()).toHaveAttribute('data-strip', 'ch-32');
  });

  test('the Buses bank shows bus strips with no meters and no detail deck', async () => {
    await consoleView().locator('[data-bank="buses"]').click();
    await expect(consoleView().locator('.mxc-strips [data-strip^="bus-"]')).toHaveCount(16);
    await expect(consoleView().locator('.mxc-strips .mxc-meter')).toHaveCount(0);
    await expect(detail()).toHaveCount(0);
    await consoleView().locator('[data-bank="inputs-1"]').click();
  });

  test('the other Mixer views still work after the Console view', async () => {
    await window.locator('[data-view="all"]').click();
    await expect(window.locator('#mixer-board')).toBeVisible();
    await expect(consoleView()).toHaveCount(0);
    await window.locator('[data-view="console"]').click();
    await expect(consoleView()).toBeVisible();
  });

  test('review screenshots: populated console with the selected channel EQ deck', async () => {
    await inputStrips().first().click();
    await detail().locator('.mxc-band[data-band="2"]').click();
    for (const size of SIZES) {
      await resize(size.width, size.height);
      // The whole surface and deck fit without scrolling: bank bar, strips and band cards all on screen.
      await expect(consoleView().locator('.mxc-banks')).toBeInViewport({ ratio: 1 });
      await expect(consoleView().locator('[data-strip="main"]')).toBeInViewport({ ratio: 1 });
      await expect(detail().locator('.mxc-bands')).toBeInViewport({ ratio: 1 });
      if (SHOTS_DIR) {
        fs.mkdirSync(SHOTS_DIR, { recursive: true });
        await window.screenshot({ path: path.join(SHOTS_DIR, `mixer-${size.width}x${size.height}.png`) });
      }
    }
  });
});
