import { test, expect, type ElectronApplication, type Page } from '@playwright/test';
import { launchApp } from './e2e-helpers';

// Input level control in Analyze's Live view, in a shipped build
// (SOUND_BUDDY_FEATURES unset, so the flagged Session tab is hidden). The
// control sits beside the Room source header, drives the room stream's
// software trim for an input with no settable volume, and meters the room
// stream's peak. launchApp() stubs get/set-input-level and set-input-trim
// (logged to globalThis.__sbInputLevelCalls), so CoreAudio is never touched.
// Fully IPC-stubbed, so it runs under SB_E2E_STUBBED_ONLY=1.

type InputLevelCall =
  | { kind: 'get'; deviceName: string }
  | { kind: 'set'; deviceName: string; volume: number }
  | { kind: 'trim'; stream: string; db: number };

async function inputLevelCalls(app: ElectronApplication): Promise<InputLevelCall[]> {
  return app.evaluate(() => (globalThis as unknown as { __sbInputLevelCalls?: InputLevelCall[] }).__sbInputLevelCalls ?? []);
}

const ROOM_CH = {
  index: 0, name: 'Room', rms: -30, peak: -12, clipping: false, centroid: 1000, rolloff: 0,
  bands: { sub_bass: -40, bass: -34, low_mid: -28, mid: -24, high_mid: -32, presence: -44, brilliance: -60 },
  curve: new Array(48).fill(-30),
};

test.describe('Input level control in Analyze Live (shipped build, no feature flags)', () => {
  let electronApp: ElectronApplication;
  let window: Page;

  test.beforeAll(async () => {
    ({ electronApp, window } = await launchApp({ SOUND_BUDDY_FEATURES: '' }));
    await window.evaluate(() => (window as unknown as { rendererHydration: Promise<unknown> }).rendererHydration);
    // Restart the listen so the control's first read lands on the stubbed
    // handler, never on a boot read that raced the stub install.
    await window.locator('#analyze-mode-file').click();
    await window.locator('#analyze-mode-live').click();
  });

  test.afterAll(async () => {
    await electronApp.close();
  });

  test('the Session tab is hidden, and the control shows in Analyze Live beside the Room header', async () => {
    await expect(window.locator('.mode-tab[data-mode="live"]')).toBeHidden();
    const control = window.locator('#analyze-live-island #input-level');
    await expect(control).toBeVisible();
    await expect(window.locator('#analyze-live-island .eq-pane-primary')).toBeVisible();
  });

  test('an input with no settable volume shows the trim state and pushes its trim to the room stream', async () => {
    await expect(window.locator('#input-level-trim-tag')).toBeVisible();
    await expect(window.locator('#input-level-trim-note')).toBeVisible();
    await expect(window.locator('#input-level-volume')).toHaveCount(0);
    await expect.poll(async () => (await inputLevelCalls(electronApp))
      .some((c) => c.kind === 'trim' && c.stream === 'measurement')).toBe(true);

    await window.locator('#input-level-slider').fill('-6');
    await expect.poll(async () => (await inputLevelCalls(electronApp))
      .some((c) => c.kind === 'trim' && c.stream === 'measurement' && c.db === -6)).toBe(true);
    expect((await inputLevelCalls(electronApp)).some((c) => c.kind === 'set')).toBe(false);
  });

  test('the peak meter follows the room stream', async () => {
    await electronApp.evaluate(({ BrowserWindow }, ch) => {
      BrowserWindow.getAllWindows()[0].webContents.send('measurement-event', { type: 'meter', ts: 0, channels: [ch] });
    }, ROOM_CH);
    await expect(window.locator('#input-level .input-level-peak')).toContainText('-12.0 dBFS');
    await expect(window.locator('#input-level [role="meter"]')).not.toHaveAttribute('aria-valuenow', '0');
  });
});
