// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { test, expect, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';
import { parseChannelStrips, parseChannelSends, parseConsoleSurfaces } from '@sound-buddy/console/dist-cjs/index.js';
import { launchApp, withRetry } from './e2e-helpers';

const SHOTS_DIR = process.env.SB_MIXER_SHOTS_DIR;
const WIDTH = 1440;
const HEIGHT = 900;
const IP = '10.0.0.50';
const CHANNELS = 32;
const FRAME_MS = 250;
const HISTORY_FRAMES = 8;
const SUSTAIN_FRAMES = 24;
const QUIET = 0.08;
const LOUD = 0.5;
const STEADY = 0.2;
const CLIP = 1.4;
const SYNTHETIC_GR_RAW = 0.25;
const CLIPPING_CHANNELS = [2, 5];
const INSPECTED = 2;
const OLD_CALM_LINE = 'Over-compression: off until the GR meter scale is established';
const NEW_CALM_LINE = 'Over-compression: off until a desk capture proves the GR meter direction';
const PEAK_AVG_LABEL = 'Input meter peak-to-average';

const scene = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'packages', 'console', 'src', 'capture-2026-08-16.scn'), 'utf8');

let electronApp: ElectronApplication;
let window: Page;

function channelsEvent() {
  return {
    channels: parseChannelStrips(scene).map((s) => ({ index: s.index, name: s.name, faderDb: s.fader, on: s.on, color: s.color, icon: s.icon, dynamics: s.dynamics })),
    readAt: Date.now(),
  };
}

function slowTierEvents() {
  const now = Date.now();
  const strips = parseChannelStrips(scene);
  const sends = parseChannelSends(scene);
  const surfaces = parseConsoleSurfaces(scene);
  const stripDetail = strips.map((s) => ({
    index: s.index,
    preamp: { value: s.preamp, readAt: now - 4000 },
    gate: { value: s.gate, readAt: now - 4000 },
    eq: { value: s.eq, readAt: now - 6000 },
    sends: { value: sends.filter((x) => x.channel === s.index).map((x) => ({ bus: x.bus, on: x.on, level: x.level })), readAt: now - 21_000 },
  }));
  const main = surfaces.mains.find((m) => m.id === 'st');
  return [
    { stripDetail },
    {
      surfaces: {
        buses: surfaces.buses.map((b) => ({
          kind: 'bus', index: b.index, name: { value: b.name, readAt: now - 3000 }, mix: { value: { on: b.on, faderDb: b.fader }, readAt: now - 3000 },
        })),
        main: { kind: 'main', index: null, name: { value: main?.name ?? '', readAt: now - 5000 }, mix: { value: { on: main?.on ?? true, faderDb: main?.fader ?? 0 }, readAt: now - 5000 } },
      },
    },
  ];
}

function metersEvent(frame: number, opts: { clipping: boolean; grRaw: number }) {
  const inputs = Array.from({ length: CHANNELS }, (_, i) => {
    const channel = i + 1;
    if (opts.clipping && CLIPPING_CHANNELS.includes(channel)) return frame % 2 === 0 ? CLIP : LOUD;
    if (channel === INSPECTED) return frame % 4 === 0 ? LOUD : QUIET;
    return STEADY;
  });
  return { meters: { inputs, gateGainReduction: Array(CHANNELS).fill(0), dynamicsGainReduction: Array(CHANNELS).fill(opts.grRaw) } };
}

async function push(events: unknown[]): Promise<void> {
  await electronApp.evaluate(({ BrowserWindow }, evts) => {
    const wc = BrowserWindow.getAllWindows()[0].webContents;
    for (const e of evts) wc.send('console-live-state', e);
  }, events);
}

async function pushFrames(count: number, opts: { clipping: boolean; grRaw: number }): Promise<void> {
  for (let i = 0; i < count; i++) {
    await push([metersEvent(i, opts)]);
    await window.waitForTimeout(FRAME_MS);
  }
}

async function shot(name: string): Promise<void> {
  if (!SHOTS_DIR) return;
  fs.mkdirSync(SHOTS_DIR, { recursive: true });
  await window.screenshot({ path: path.join(SHOTS_DIR, name) });
}

async function openMixer(features: string): Promise<void> {
  ({ electronApp, window } = await launchApp({ SOUND_BUDDY_FEATURES: features }));
  await withRetry(() =>
    electronApp.evaluate(({ ipcMain, BrowserWindow }, ip) => {
      ipcMain.removeHandler('fetch-console-identity');
      ipcMain.handle('fetch-console-identity', () => ({ success: true, identity: { ip, model: 'X32', firmware: '4.06', name: 'FOH' } }));
      ipcMain.removeHandler('start-console-live-state');
      ipcMain.handle('start-console-live-state', () => ({ success: true }));
      ipcMain.removeHandler('stop-console-live-state');
      ipcMain.handle('stop-console-live-state', () => ({ success: true }));
      BrowserWindow.getAllWindows()[0].setContentSize(1440, 900);
    }, IP)
  );
  await window.setViewportSize({ width: WIDTH, height: HEIGHT });
  await window.evaluate(() => (window as unknown as { rendererHydration: Promise<unknown> }).rendererHydration);
  await window.locator('.mode-tab[data-mode="console"]').click();
  await window.locator('#console-manual-ip').fill(IP);
  await window.locator('#console-manual-submit').click();
  await window.getByRole('button', { name: 'Allow read-only access' }).click();
  await expect(window.locator('#console-identity')).toContainText('X32');
  await window.locator('#console-live-toggle').click();
  await expect(window.locator('#console-live-toggle')).toHaveText('Stop watching');
  await window.locator('.mode-tab[data-mode="mixer"]').click();
  await expect(window.locator('#mixer-root')).toBeVisible();
  await push([channelsEvent(), ...slowTierEvents(), { link: { status: 'online', metersDegraded: false } }, metersEvent(0, { clipping: false, grRaw: 0 })]);
}

async function expectGrOnlyUnavailable(): Promise<void> {
  const grLabels = await window.locator('#mixer-cards .mx-meter-na').allInnerTexts();
  expect(grLabels.length).toBeGreaterThan(0);
  expect(new Set(grLabels)).toEqual(new Set(['GR unavailable']));
  await expect(window.locator('[data-card-key^="over-compression"]')).toHaveCount(0);
  const page = (await window.locator('#mixer-root').innerText()).toLowerCase();
  expect(page).not.toContain('crest');
  expect(page).not.toMatch(/gain reduction\s*[-+]?\d/);
}

test.describe.configure({ mode: 'serial' });

test.describe('Mixer dynamics, flag mixerDynamics off (console,mixer only)', () => {
  test.beforeAll(async () => {
    await openMixer('console,mixer');
  });

  test.afterAll(async () => {
    await electronApp.close();
  });

  test('no peak-to-average chrome, today\'s calm copy, and GR still unavailable on cards', async () => {
    await expect(window.locator('#mixer-calm')).toContainText(OLD_CALM_LINE);
    await expect(window.locator('#mixer-calm')).not.toContainText('peak-to-average');
    await pushFrames(HISTORY_FRAMES, { clipping: true, grRaw: SYNTHETIC_GR_RAW });
    await expect(window.locator('#mixer-cards .mx-card')).toHaveCount(CLIPPING_CHANNELS.length);
    await expect(window.locator('#mixer-inspector')).toBeVisible();
    await expect(window.locator('#mixer-peak-avg')).toHaveCount(0);
    await expect(window.locator('#mixer-root')).not.toContainText(PEAK_AVG_LABEL);
    await expectGrOnlyUnavailable();
    await shot('dynamics-flag-off.png');
  });
});

test.describe('Mixer dynamics, flag mixerDynamics on (console,mixer,mixerDynamics)', () => {
  test.beforeAll(async () => {
    await openMixer('console,mixer,mixerDynamics');
  });

  test.afterAll(async () => {
    await electronApp.close();
  });

  test('calm: over-compression stays off until a desk capture proves GR direction', async () => {
    await expect(window.locator('#mixer-calm')).toContainText(NEW_CALM_LINE);
    await expect(window.locator('#mixer-calm')).toContainText('Input meter peak-to-average: shown per channel in the inspector, not gain reduction');
  });

  test('with enough meter history, the inspector shows the labelled peak-to-average fact', async () => {
    await window.locator('[data-view="all"]').click();
    await window.locator(`.mx-board-grid [data-channel="${INSPECTED}"]`).click();
    await expect(window.locator('#mixer-peak-avg')).toContainText('Unavailable · collecting meter history');
    await pushFrames(HISTORY_FRAMES, { clipping: false, grRaw: SYNTHETIC_GR_RAW });
    const fact = window.locator('#mixer-peak-avg');
    await expect(fact.locator('.mx-fact-k')).toHaveText(PEAK_AVG_LABEL);
    await expect(fact.locator('.mx-fact-v')).toHaveText(/^\d+ dB within a 3 s window$/);
    await expect(fact.locator('.mx-fact-n')).toHaveText('Peak over average of input meter frames. Not gain reduction.');
    expect((await fact.innerText()).toLowerCase()).not.toContain('crest');
    await shot('dynamics-peak-avg.png');
    await window.locator('[data-view="attention"]').click();
  });

  test('GR stays unavailable and no over-compression card fires from live meters, even with a non-zero GR band held past the sustain window', async () => {
    await pushFrames(SUSTAIN_FRAMES, { clipping: true, grRaw: SYNTHETIC_GR_RAW });
    await expect(window.locator('#mixer-cards .mx-card')).toHaveCount(CLIPPING_CHANNELS.length);
    await expect(window.locator('#mixer-peak-avg .mx-fact-v')).toHaveText(/^\d+ dB within a 3 s window$/);
    await window.locator('#mixer-peak-avg').scrollIntoViewIfNeeded();
    await expect(window.locator('#mixer-peak-avg')).toBeInViewport();
    await expectGrOnlyUnavailable();
    await shot('dynamics-gr-unavailable.png');
  });
});
