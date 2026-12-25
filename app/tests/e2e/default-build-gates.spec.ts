import { test, expect, type ElectronApplication, type Page } from '@playwright/test';
import { launchApp } from './e2e-helpers';

// The default build (SOUND_BUDDY_FEATURES unset) is the v0.9.17 Analyze
// experience plus the Session tab (its `session` flag is default-on since
// ADR-0173) and the Mixer tab (its `mixer` flag is default-on since v0.10.2):
// no Record tab. SOUND_BUDDY_FEATURES=-mixer still removes the Mixer tab and
// its Settings toggle (the second describe below). Record (the Record tab,
// Settings ▸ Audio ▸ Record, and the record / monitor / take playback IPC) is
// behind the `record` flag. The title bar has no Record button at all
// (ADR-0170), and Analyze renders no record inputs. The flag-on paths are
// covered by mixer-screens.spec.ts,
// record-without-session.spec.ts and record-tab.spec.ts. The record IPC here
// is the REAL main-process handler (launchApp does not stub it): with the
// flag off it refuses before any license, mic, folder or spawn work. Runs
// under SB_E2E_STUBBED_ONLY=1 CI.

async function send(app: ElectronApplication, channel: string, payload: unknown): Promise<void> {
  await app.evaluate(({ BrowserWindow }, { ch, data }) => {
    BrowserWindow.getAllWindows()[0].webContents.send(ch, data);
  }, { ch: channel, data: payload });
}

test.describe('Default build: Mixer is on, record stays behind its flag', () => {
  let electronApp: ElectronApplication;
  let window: Page;

  test.beforeAll(async () => {
    ({ electronApp, window } = await launchApp({ SOUND_BUDDY_FEATURES: '' }));
    await window.evaluate(() => (window as unknown as { rendererHydration: Promise<unknown> }).rendererHydration);
    await window.evaluate(async () => {
      const w = window as unknown as { rendererStores: { liveCapture: { getState(): { loadDevices(): Promise<void> } } } };
      await w.rendererStores.liveCapture.getState().loadDevices();
    });
  });

  test.afterAll(async () => {
    await electronApp.close();
  });

  test('the header shows the Mixer tab, no Record or Soundcheck tab and no Record button', async () => {
    await expect(window.locator('#nav-analyze')).toHaveClass(/\bactive\b/);
    await expect(window.locator('.mode-tab[data-mode="mixer"]')).toBeVisible();
    await expect(window.locator('.mode-tab[data-mode="record"]')).toBeHidden();
    // ADR-0176: the virtualSoundcheck flag is off by default.
    await expect(window.locator('.mode-tab[data-mode="soundcheck"]')).toBeHidden();
    await expect(window.locator('#record-button')).toHaveCount(0);
    await expect(window.locator('#record-button-island')).toHaveCount(0);
    await expect(window.locator('#header-center')).toHaveCount(0);
  });

  test('the Session tab is on by default (ADR-0173 promoted the session flag)', async () => {
    await expect(window.locator('.mode-tab[data-mode="live"]')).toBeVisible();
  });

  for (const mode of ['record', 'soundcheck']) {
    test(`a programmatic switch to ${mode} lands on Analyze instead`, async () => {
      await window.evaluate((m) => {
        (window as unknown as { modeSwitch: { switchMode(mode: string): void } }).modeSwitch.switchMode(m);
      }, mode);
      const appMode = await window.evaluate(() => {
        const w = window as unknown as { rendererStores: { liveCapture: { getState(): { appMode: string } } } };
        return w.rendererStores.liveCapture.getState().appMode;
      });
      expect(appMode).toBe('analyze');
      await expect(window.locator('body')).not.toHaveClass(new RegExp(`\\b${mode}-active\\b`));
      await expect(window.locator(`#tab-${mode}`)).toBeHidden();
    });
  }

  test('Analyze listens with no record inputs and no track list', async () => {
    await expect(window.locator('body')).toHaveClass(/analyze-listening/);
    await send(electronApp, 'measurement-event', {
      type: 'meter', ts: 0, channels: [{
        index: 0, name: 'Room', rms: -30, peak: -12, clipping: false, centroid: 1000, rolloff: 0,
        bands: { sub_bass: -40, bass: -34, low_mid: -28, mid: -24, high_mid: -32, presence: -44, brilliance: -60 },
        curve: new Array(48).fill(-30),
      }],
    });
    await expect(window.locator('#analyze-live-island .eq-pane-primary')).toContainText('Room —');
    await expect(window.locator('#workspace .record-tracks, #workspace #record-track-list')).toHaveCount(0);
    await expect(window.locator('#analyze-arm-device, #analyze-record-inputs-status')).toHaveCount(0);
    await expect(window.locator('#tab-record')).toBeHidden();
  });

  test('Settings has the Mixer tab toggle checked, no Recording folder row and no Audio ▸ Record picker', async () => {
    await window.locator('#settings-btn').click();
    await expect(window.locator('#settings-pane-general')).toBeVisible();
    await expect(window.locator('#mixer-tab-toggle')).toBeChecked();
    await expect(window.locator('#general-recording-folder')).toHaveCount(0);
    await window.locator('#settings-tab-btn-audio').click();
    await expect(window.locator('#settings-pane-audio')).toBeVisible();
    await expect(window.locator('#settings-pane-audio select[id^="record-"]')).toHaveCount(0);
    await window.keyboard.press('Escape');
  });

  test('the record, monitor and take playback IPC refuse with how to turn record on', async () => {
    const results = await window.evaluate(async () => {
      const sb = (window as unknown as {
        soundBuddy: {
          startRecordTake(opts: unknown): Promise<{ success: boolean; error?: string }>;
          startRecordMonitor(opts: unknown): Promise<{ success: boolean; error?: string }>;
          startTakePlayback(dir: string): Promise<{ success: boolean; error?: string }>;
        };
      }).soundBuddy;
      const source = { device: '0', channels: '0' };
      return Promise.all([
        sb.startRecordTake({ main: source, measurement: source, windowSecs: 5, intervalSecs: 0.1 }),
        sb.startRecordMonitor({ inputs: [{ ...source, label: 'In 1' }], hear: false, windowSecs: 5, intervalSecs: 0.1 }),
        sb.startTakePlayback('/nonexistent-take'),
      ]);
    });
    for (const result of results) {
      expect(result.success).toBe(false);
      expect(result.error).toBeTruthy();
    }
  });
});

test.describe('SOUND_BUDDY_FEATURES=-mixer: the Mixer tab and its toggle are gone', () => {
  let electronApp: ElectronApplication;
  let window: Page;

  test.beforeAll(async () => {
    ({ electronApp, window } = await launchApp({ SOUND_BUDDY_FEATURES: '-mixer' }));
    await window.evaluate(() => (window as unknown as { rendererHydration: Promise<unknown> }).rendererHydration);
  });

  test.afterAll(async () => {
    await electronApp.close();
  });

  test('no Mixer tab, and a programmatic switch to mixer lands on Analyze', async () => {
    await expect(window.locator('.mode-tab[data-mode="mixer"]')).toBeHidden();
    await window.evaluate(() => {
      (window as unknown as { modeSwitch: { switchMode(mode: string): void } }).modeSwitch.switchMode('mixer');
    });
    const appMode = await window.evaluate(() => {
      const w = window as unknown as { rendererStores: { liveCapture: { getState(): { appMode: string } } } };
      return w.rendererStores.liveCapture.getState().appMode;
    });
    expect(appMode).toBe('analyze');
    await expect(window.locator('#tab-mixer')).toBeHidden();
  });

  test('Settings has no Mixer tab toggle, and Labs shows the mixer flag unchecked', async () => {
    await window.locator('#settings-btn').click();
    await expect(window.locator('#settings-pane-general')).toBeVisible();
    await expect(window.locator('#mixer-tab-toggle')).toHaveCount(0);
    await window.locator('#settings-tab-btn-labs').click();
    await expect(window.locator('#feature-flag-mixer-toggle')).not.toBeChecked();
    await window.keyboard.press('Escape');
  });
});

test.describe('Settings ▸ Labs ▸ Feature flags apply without a relaunch', () => {
  let electronApp: ElectronApplication;
  let window: Page;

  test.beforeAll(async () => {
    ({ electronApp, window } = await launchApp({ SOUND_BUDDY_FEATURES: '' }));
    await window.evaluate(() => (window as unknown as { rendererHydration: Promise<unknown> }).rendererHydration);
  });

  test.afterAll(async () => {
    await electronApp.close();
  });

  test('unchecking the mixer flag hides the Mixer tab; checking it shows the tab again', async () => {
    await expect(window.locator('.mode-tab[data-mode="mixer"]')).toBeVisible();
    await window.locator('#settings-btn').click();
    await window.locator('#settings-tab-btn-labs').click();
    const toggle = window.locator('#feature-flag-mixer-toggle');
    await expect(toggle).toBeChecked();
    await toggle.uncheck();
    await expect(toggle).not.toBeChecked();
    await expect(window.locator('.mode-tab[data-mode="mixer"]')).toBeHidden();
    await toggle.check();
    await expect(window.locator('.mode-tab[data-mode="mixer"]')).toBeVisible();
    await window.keyboard.press('Escape');
  });
});
