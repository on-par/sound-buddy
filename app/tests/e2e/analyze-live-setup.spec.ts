import { test, expect, type ElectronApplication, type Page } from '@playwright/test';
import { launchApp } from './e2e-helpers';

// #1898: a first-time user who opens Analyze live gets a short walkthrough on
// the live empty state (a room mic, the laptop mic, a board connection, then
// what the live grades mean). It can be stepped through with Back/Next and
// yields once a live grade arrives. Fully IPC-stubbed: launchApp() stubs
// start/stop-measurement, and the room stream is faked by sending
// measurement-event ticks straight to the renderer, so no real mic is touched.
// Deliberately NOT in playwright.config.ts's MEDIA_SPECS.

const RTA_GRID_LEN = 48;
const ROOM_CH = {
  index: 0, name: 'Room', rms: -30, peak: -12, clipping: false, centroid: 1000, rolloff: 0,
  bands: { sub_bass: -40, bass: -34, low_mid: -28, mid: -24, high_mid: -32, presence: -44, brilliance: -60 },
  curve: new Array(RTA_GRID_LEN).fill(-30),
};

// One analysis-window tick: the shape liveCaptureStore.bindMeasurementEvents
// buffers into secondaryWindows, which bridge.ts grades into liveSource.
async function sendRoomWindowTick(electronApp: ElectronApplication): Promise<void> {
  await electronApp.evaluate(({ BrowserWindow }, ch) => {
    BrowserWindow.getAllWindows()[0].webContents.send('measurement-event', { type: 'window', window: 1, ts: 0, channels: [ch] });
  }, ROOM_CH);
}

const STEP_IDS = ['room-mic', 'laptop-mic', 'board', 'grades'];

test.describe('Analyze live setup walkthrough (#1898)', () => {
  let electronApp: ElectronApplication;
  let window: Page;

  test.beforeAll(async () => {
    ({ electronApp, window } = await launchApp());
  });

  test.afterAll(async () => {
    await electronApp.close();
  });

  test('shows on the live empty state at its first step', async () => {
    await expect(window.locator('#analyze-mode-live')).toHaveAttribute('aria-pressed', 'true');
    const guide = window.locator('#arc-live-setup');
    await expect(guide).toBeVisible();
    await expect(guide).toHaveAttribute('data-step', STEP_IDS[0]);
    await expect(window.locator('#arc-live-setup-back')).toBeDisabled();
  });

  test('steps forward through every step, then back', async () => {
    const guide = window.locator('#arc-live-setup');
    for (const id of STEP_IDS.slice(1)) {
      await window.locator('#arc-live-setup-next').click();
      await expect(guide).toHaveAttribute('data-step', id);
    }
    await expect(window.locator('#arc-live-setup-next')).toBeDisabled();

    await window.locator('#arc-live-setup-back').click();
    await expect(guide).toHaveAttribute('data-step', STEP_IDS[STEP_IDS.length - 2]);
  });

  test('is not shown in File mode', async () => {
    await window.locator('#analyze-mode-file').click();
    await expect(window.locator('#analyze-file-dropzone')).toBeVisible();
    await expect(window.locator('#arc-live-setup')).toBeHidden();
    await window.locator('#analyze-mode-live').click();
    await expect(window.locator('#arc-live-setup')).toBeVisible();
  });

  test('yields once a live grade arrives', async () => {
    await sendRoomWindowTick(electronApp);
    await expect(window.locator('#arc-ring')).toBeVisible();
    await expect(window.locator('#arc-live-setup')).toBeHidden();
  });
});
