import { test, expect, type ElectronApplication, type Page } from '@playwright/test';
import { launchApp } from './e2e-helpers';

// Input level control in Analyze's Live view, in a shipped build
// (SOUND_BUDDY_FEATURES unset, so the flagged Session tab is hidden). The
// control sits inline on the Live/File toggle row, drives the room stream's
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

  test('the Session tab is hidden, and the control shows inline to the right of the Live/File toggle', async () => {
    await expect(window.locator('.mode-tab[data-mode="live"]')).toBeHidden();
    const row = window.locator('#analyze-live-island .analyze-mode-row');
    await expect(row.locator('#input-level')).toBeVisible();
    await expect(row.locator('#analyze-mode-live')).toBeVisible();
    const toggle = (await row.locator('.analyze-mode-toggle').boundingBox())!;
    const control = (await row.locator('#input-level').boundingBox())!;
    expect(control.x).toBeGreaterThanOrEqual(toggle.x + toggle.width);
    // Same line as the toggle, and no taller than it: no separate row.
    expect(control.y).toBeGreaterThanOrEqual(toggle.y);
    expect(control.y + control.height).toBeLessThanOrEqual(toggle.y + toggle.height);
    await expect(window.locator('#analyze-live-island .eq-pane-primary')).toBeVisible();
  });

  test('an input with no settable volume shows the trim state and pushes its trim to the room stream', async () => {
    await expect(window.locator('#input-level-trim-tag')).toBeVisible();
    // The trim note is an info icon whose tooltip and accessible name carry
    // the note, not an inline paragraph.
    const note = window.locator('#input-level-trim-note');
    await expect(note).toBeVisible();
    await expect(note).toHaveAttribute('role', 'img');
    expect(await note.getAttribute('title')).toBe(await note.getAttribute('aria-label'));
    await expect(window.locator('p#input-level-trim-note')).toHaveCount(0);
    await expect(window.locator('#input-level-volume')).toHaveCount(0);
    await expect.poll(async () => (await inputLevelCalls(electronApp))
      .some((c) => c.kind === 'trim')).toBe(true);

    await window.locator('#input-level-slider').fill('-6');
    await expect.poll(async () => (await inputLevelCalls(electronApp))
      .some((c) => c.kind === 'trim' && c.db === -6)).toBe(true);
    expect((await inputLevelCalls(electronApp)).some((c) => c.kind === 'set')).toBe(false);
  });

  test('the peak meter follows the room stream', async () => {
    await electronApp.evaluate(({ BrowserWindow }, ch) => {
      BrowserWindow.getAllWindows()[0].webContents.send('measurement-event', { type: 'meter', ts: 0, channels: [ch] });
    }, ROOM_CH);
    const meter = window.getByRole('meter', { name: 'Input peak' });
    await expect(meter).toHaveAttribute('title', /-12\.0/);
    await expect(meter).not.toHaveAttribute('aria-valuenow', '0');
  });

  test('fits on one line at the 900 px minimum window width with no horizontal overflow', async () => {
    await electronApp.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].setContentSize(900, 700); });
    await expect.poll(() => window.evaluate(() => window.innerWidth)).toBe(900);
    await expect(window.locator('#input-level-slider')).toBeVisible();
    const fit = await window.evaluate(() => {
      const over = (sel: string) => { const e = document.querySelector(sel)!; return e.scrollWidth - e.clientWidth; };
      const toggle = document.querySelector('.analyze-mode-toggle')!.getBoundingClientRect();
      const control = document.querySelector('#input-level')!.getBoundingClientRect();
      return {
        row: over('#analyze-live-island .analyze-mode-row'),
        panel: over('#analyze-live-island .analyze-live-eq'),
        oneLine: control.height <= toggle.height,
      };
    });
    expect(fit).toEqual({ row: 0, panel: 0, oneLine: true });
  });
});
