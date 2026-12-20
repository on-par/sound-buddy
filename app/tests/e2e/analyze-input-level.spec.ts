import { test, expect, type ElectronApplication, type Page } from '@playwright/test';
import { launchApp } from './e2e-helpers';

// Input level control in Analyze's Live view, in a shipped build
// (SOUND_BUDDY_FEATURES unset: the Session tab shows, default-on since ADR-0173). The
// control sits inline on the Live/File row, drives the room stream's
// software trim for an input with no settable volume, and meters the room
// stream's peak. launchApp() stubs get/set-input-level and set-input-trim
// (logged to globalThis.__sbInputLevelCalls), so CoreAudio is never touched.
// Fully IPC-stubbed, so it runs under SB_E2E_STUBBED_ONLY=1.

type InputLevelCall =
  | { kind: 'get'; deviceName: string }
  | { kind: 'set'; deviceName: string; volume: number }
  | { kind: 'trim'; db: number };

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

  test('the Session tab shows, and the control shows inline to the right of the Live/File toggle', async () => {
    await expect(window.locator('.mode-tab[data-mode="live"]')).toBeVisible();
    const row = window.locator('#analyze-live-island .il-row');
    await expect(row.locator('#input-level')).toBeVisible();
    const toggle = (await row.locator('.analyze-mode-toggle').boundingBox())!;
    const control = (await row.locator('#input-level').boundingBox())!;
    expect(control.x).toBeGreaterThanOrEqual(toggle.x + toggle.width);
    // On the toggle's line, not a row of its own.
    expect(control.y).toBeGreaterThanOrEqual(toggle.y - 1);
    expect(control.y + control.height).toBeLessThanOrEqual(toggle.y + toggle.height + 1);
    await expect(window.locator('#analyze-live-island .eq-pane-primary')).toBeVisible();
  });

  test('an input with no settable volume shows the trim state and pushes its trim to the room stream', async () => {
    await expect(window.locator('#input-level-trim-tag')).toBeVisible();
    await expect(window.locator('#input-level-info')).toBeVisible();
    await expect(window.locator('#input-level-volume')).toHaveCount(0);
    await expect.poll(async () => (await inputLevelCalls(electronApp))
      .some((c) => c.kind === 'trim')).toBe(true);

    await window.locator('#input-level-slider').fill('-6');
    await expect.poll(async () => (await inputLevelCalls(electronApp))
      .some((c) => c.kind === 'trim' && c.db === -6)).toBe(true);
    expect((await inputLevelCalls(electronApp)).some((c) => c.kind === 'set')).toBe(false);
  });

  test('keyboard steps and a double click reset drive the trim', async () => {
    const slider = window.locator('#input-level-slider');
    await expect(slider).toHaveValue('-6');
    await slider.focus();
    await slider.press('ArrowUp');
    await expect.poll(async () => (await inputLevelCalls(electronApp))
      .some((c) => c.kind === 'trim' && c.db === -5.5)).toBe(true);
    await slider.dblclick();
    await expect(slider).toHaveValue('0');
    await expect.poll(async () => (await inputLevelCalls(electronApp)).at(-1)).toEqual({ kind: 'trim', db: 0 });
  });

  test('the trim note is an info tooltip, not an inline paragraph: click opens, Escape and an outside click close', async () => {
    const note = window.getByRole('tooltip');
    await expect(note).toBeHidden();
    await expect(window.locator('p#input-level-trim-note')).toHaveCount(0);
    await window.locator('#input-level-info').click();
    await expect(note).toBeVisible();
    await expect(note).toHaveAttribute('id', 'input-level-trim-note');
    await window.keyboard.press('Escape');
    await expect(note).toBeHidden();
    await window.locator('#input-level-info').click();
    await expect(note).toBeVisible();
    await window.locator('#analyze-live-island .eq-pane-primary').click({ position: { x: 5, y: 5 } });
    await expect(note).toBeHidden();
  });

  test('hovering opens the trim note, a click then pins it past pointer leave, and leaving closes a hover-opened note', async () => {
    const note = window.getByRole('tooltip');
    const info = window.locator('#input-level-info');
    const away = window.locator('#analyze-live-island .eq-pane-primary');
    await info.hover();
    await expect(note).toBeVisible();
    await away.hover({ position: { x: 5, y: 5 } });
    await expect(note).toBeHidden();
    await info.hover();
    await expect(note).toBeVisible();
    await info.click();
    await away.hover({ position: { x: 5, y: 5 } });
    await expect(note).toBeVisible();
    await window.keyboard.press('Escape');
    await expect(note).toBeHidden();
  });

  test('the peak meter follows the room stream', async () => {
    await electronApp.evaluate(({ BrowserWindow }, ch) => {
      BrowserWindow.getAllWindows()[0].webContents.send('measurement-event', { type: 'meter', ts: 0, channels: [ch] });
    }, ROOM_CH);
    await expect(window.locator('#input-level .il-peak')).toContainText('-12.0 dBFS');
    await expect(window.getByRole('meter', { name: 'Input peak' })).not.toHaveAttribute('aria-valuenow', '0');
  });

  test('at a 900 px wide window the row does not overflow and the slider stays visible', async () => {
    await electronApp.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].setContentSize(900, 900); });
    await expect.poll(() => window.evaluate(() => window.innerWidth)).toBe(900);
    await expect(window.locator('#input-level-slider')).toBeVisible();
    await expect(window.locator('#input-level-trim-tag')).toBeVisible();
    const overflow = await window.evaluate(() => {
      const e = document.querySelector('#analyze-live-island .il-row')!;
      return e.scrollWidth - e.clientWidth;
    });
    expect(overflow).toBeLessThanOrEqual(0);
  });
});
