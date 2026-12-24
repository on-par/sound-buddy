import { test, expect, type ElectronApplication, type Page } from '@playwright/test';
import { launchElectron } from './launch-electron';
import * as path from 'path';
import * as fs from 'fs';
import { LICENSE_ENV, makeLicenseKey, seedTrial, seedTrialResetMarker } from './license-fixture';
import { gotoReportCard, captureSnapshot } from './e2e/e2e-helpers';

// Trial expiry end to end (#1899), run for REAL against an isolated
// license.json: the 14-day trial (#61) is seeded so it ended at a fixed
// offset before launch (day 0, +1, +7, +30), then the spec records what the
// app actually shows and asserts state, ids, and flags (never copy). The
// observed values are printed as one JSON line per checkpoint so the PR can
// quote the real output.

const MAIN = path.join(__dirname, '..', 'dist', 'electron', 'main.js');
const USER_DATA = path.join(__dirname, '..', 'test-results', 'trial-expiry-userdata');
const DAY_MS = 24 * 60 * 60 * 1000;
const TRIAL_DAYS = 14; // mirrors TRIAL_DAYS in electron/license.ts

let app: ElectronApplication;
let win: Page;

async function launch(): Promise<void> {
  app = await launchElectron({
    args: [MAIN, `--user-data-dir=${USER_DATA}`],
    env: { ...process.env, ...LICENSE_ENV },
  });
  win = await app.firstWindow();
  await win.waitForLoadState('domcontentloaded');
  await expect(win.locator('#license-badge')).toHaveText(/\S/);
  // Never reach Stripe or a browser from a spec: record checkout calls instead.
  await app.evaluate(({ ipcMain }) => {
    const g = globalThis as unknown as { __sbCheckoutCalls: string[] };
    g.__sbCheckoutCalls = [];
    ipcMain.removeHandler('open-checkout');
    ipcMain.handle('open-checkout', (_e, plan: string) => {
      g.__sbCheckoutCalls.push(String(plan));
      return { success: true };
    });
  });
}

async function checkoutCalls(): Promise<string[]> {
  return app.evaluate(() => (globalThis as unknown as { __sbCheckoutCalls: string[] }).__sbCheckoutCalls);
}

async function licensingSnapshot(): Promise<{ tier?: string; status?: string; trialEndsAt?: string }> {
  return win.evaluate(() => {
    const w = window as unknown as {
      rendererStores: { licensing: { getState(): { licenseStatus: { tier?: string; status?: string; trialEndsAt?: string } | null } } };
    };
    return w.rendererStores.licensing.getState().licenseStatus ?? {};
  });
}

const CHECKPOINTS = [
  { name: 'day 0', daysAfterExpiry: 0 },
  { name: 'day +1', daysAfterExpiry: 1 },
  { name: 'day +7', daysAfterExpiry: 7 },
  { name: 'day +30', daysAfterExpiry: 30 },
];

test.describe.serial('Trial expiry end to end (#1899)', () => {
  test.afterEach(async () => {
    await app?.close();
  });

  for (const cp of CHECKPOINTS) {
    test(`${cp.name}: Pro locks, the report card stays free, Upgrade and paste a key are reachable`, async () => {
      fs.rmSync(USER_DATA, { recursive: true, force: true });
      seedTrial(USER_DATA, TRIAL_DAYS + cp.daysAfterExpiry);
      await launch();

      const lic = await licensingSnapshot();
      expect(lic).toMatchObject({ tier: 'free', status: 'trial-expired' });
      await expect(win.locator('body')).toHaveClass(/not-pro/);
      await expect(win.locator('#license-badge')).not.toHaveClass(/\bpro\b/);
      await expect(win.locator('#trial-banner')).toBeVisible();
      await expect(win.locator('#trial-banner')).toHaveAttribute('data-dismiss-id', 'expired');

      // Live is locked behind its pro-gate, with both ways out visible.
      await win.locator('.mode-tab[data-mode="live"]').click();
      await expect(win.locator('.mode-tab[data-mode="live"] .tab-lock')).toBeVisible();
      await expect(win.locator('#tab-live .pro-gate')).toBeVisible();
      await expect(win.locator('#tab-live [data-checkout-open]')).toBeVisible();
      await expect(win.locator('#tab-live [data-license-open]')).toBeVisible();
      await expect(win.locator('#live-island')).toBeHidden();
      // ADR-0170: Free users see no Record tab (and the title bar has no Record button).
      await expect(win.locator('.mode-tab[data-mode="record"]')).toBeHidden();
      await expect(win.locator('#record-button')).toHaveCount(0);

      // Upgrade opens checkout (stubbed: no browser, no network).
      await win.locator('#tab-live [data-checkout-open]').click();
      await expect.poll(checkoutCalls).toEqual(['monthly']);

      // Settings → About shows the plan line with an Upgrade button.
      await win.locator('#settings-btn').click();
      await win.locator('#settings-tab-btn-about').click();
      await expect(win.locator('#settings-plan-upgrade')).toBeVisible();
      const planLabel = await win.locator('#settings-plan-label').innerText();
      await win.locator('#settings-plan-upgrade').click();
      await expect.poll(checkoutCalls).toEqual(['monthly', 'monthly']);
      await win.locator('#settings-dialog-done').click();

      // The trial banner's button opens the license dialog with the key field.
      const bannerText = await win.locator('#trial-banner-text').innerText();
      const badgeText = await win.locator('#license-badge').innerText();
      await win.locator('#trial-banner-start').click();
      await expect(win.locator('#license-dialog')).toBeVisible();
      await expect(win.locator('#license-key-input')).toBeVisible();
      await expect(win.locator('#license-activate-btn')).toBeVisible();
      await expect(win.locator('#license-remove-btn')).toBeHidden();
      await expect(win.locator('#license-refresh-btn')).toBeHidden();
      const dialogStatus = await win.locator('#license-dialog-status').innerText();
      await win.locator('#license-close-btn').click();

      // The free report card is untouched.
      await gotoReportCard(win);
      await expect(win.locator('#reportcard-view')).toBeVisible();

      // Relaunch never restarts the trial clock.
      const stored = JSON.parse(fs.readFileSync(path.join(USER_DATA, 'license.json'), 'utf8'));
      expect(Date.parse(stored.trialStartedAt)).toBeLessThanOrEqual(Date.now() - TRIAL_DAYS * DAY_MS);

      console.log(
        `[trial-expiry] ${cp.name} ` +
          JSON.stringify({ license: lic, badgeText, bannerText, planLabel, dialogStatus, checkout: await checkoutCalls() }),
      );
    });
  }

  test('a key pasted after expiry unlocks Pro without a restart (subscription and tester keys)', async () => {
    for (const payload of [
      { kind: 'subscription', email: 'e2e@test.local', expiresAt: new Date(Date.now() + 30 * DAY_MS).toISOString() },
      { kind: 'subscription', typ: 'tester', email: 'tester@test.local', expiresAt: new Date(Date.now() + 30 * DAY_MS).toISOString() },
    ]) {
      fs.rmSync(USER_DATA, { recursive: true, force: true });
      seedTrial(USER_DATA, TRIAL_DAYS + 7);
      await launch();
      await expect(win.locator('body')).toHaveClass(/not-pro/);

      await win.locator('#license-badge').click();
      await win.locator('#license-key-input').fill(makeLicenseKey(payload));
      await win.locator('#license-activate-btn').click();

      await expect(win.locator('#license-dialog')).toBeHidden();
      await expect(win.locator('body')).not.toHaveClass(/not-pro/);
      await expect(win.locator('#trial-banner')).toBeHidden();
      const lic = await licensingSnapshot();
      expect(lic).toMatchObject({ tier: 'pro', status: 'valid' });
      await win.locator('.mode-tab[data-mode="live"]').click();
      await expect(win.locator('#tab-live .pro-gate')).toBeHidden();

      const stored = JSON.parse(fs.readFileSync(path.join(USER_DATA, 'license.json'), 'utf8'));
      expect(typeof stored.key).toBe('string');
      expect(typeof stored.trialStartedAt).toBe('string');
      console.log(`[trial-expiry] paste ${payload.typ ?? 'subscription'} key after expiry ` + JSON.stringify({ license: lic }));
      await app.close();
    }
  });

  test('a bad key pasted after expiry is refused with a reason and changes nothing', async () => {
    fs.rmSync(USER_DATA, { recursive: true, force: true });
    seedTrial(USER_DATA, TRIAL_DAYS + 1);
    await launch();

    await win.locator('#license-badge').click();
    await win.locator('#license-key-input').fill('SB1.not-a-real.key');
    await win.locator('#license-activate-btn').click();
    await expect(win.locator('#license-dialog-error')).toBeVisible();
    await expect(win.locator('#license-dialog')).toBeVisible();
    await expect(win.locator('body')).toHaveClass(/not-pro/);
    // The main process still resolves the expired trial (nothing was stored).
    const mainState = await win.evaluate(() =>
      (window as unknown as { soundBuddy: { getLicense(): Promise<{ tier: string; status: string }> } }).soundBuddy.getLicense(),
    );
    expect(mainState).toMatchObject({ tier: 'free', status: 'trial-expired' });
    const stored = JSON.parse(fs.readFileSync(path.join(USER_DATA, 'license.json'), 'utf8'));
    expect(stored.key).toBeUndefined();
    console.log(
      `[trial-expiry] bad key after expiry ` +
        JSON.stringify({
          error: await win.locator('#license-dialog-error').innerText(),
          rendererState: await licensingSnapshot(),
          mainState,
        }),
    );
  });

  test('a trial that lapses mid-recording keeps Stop reachable, hands back the take, then locks Pro', async () => {
    test.setTimeout(60_000);
    const LEFT_MS = 8_000;
    fs.rmSync(USER_DATA, { recursive: true, force: true });
    fs.mkdirSync(USER_DATA, { recursive: true });
    fs.writeFileSync(
      path.join(USER_DATA, 'license.json'),
      JSON.stringify({ trialStartedAt: new Date(Date.now() - TRIAL_DAYS * DAY_MS + LEFT_MS).toISOString() }),
    );
    seedTrialResetMarker(USER_DATA);
    await launch();
    // No real mic or capture: stub the capture IPC. start-live mirrors the
    // main-process entitlement gate (refuses once Pro has lapsed) so the
    // post-stop monitor resume behaves as it would for real.
    await app.evaluate(({ ipcMain }, trialEndsMs) => {
      const g = globalThis as unknown as { __sbStopCalls: number };
      g.__sbStopCalls = 0;
      ipcMain.removeHandler('list-devices');
      ipcMain.handle('list-devices', () => ({
        success: true,
        micAccess: 'granted',
        devices: [{ index: 0, name: 'Fake 8ch Interface', channels: 8, default_sr: 48000 }],
      }));
      ipcMain.removeHandler('start-live');
      ipcMain.handle('start-live', () =>
        Date.now() < trialEndsMs ? { success: true } : { success: false, error: 'not entitled' },
      );
      ipcMain.removeHandler('stop-live');
      ipcMain.handle('stop-live', () => {
        g.__sbStopCalls += 1;
        return { success: true, sessionDir: '/tmp/sound-buddy-trial-expiry-e2e' };
      });
      ipcMain.removeHandler('start-measurement');
      ipcMain.handle('start-measurement', () => ({ success: true, micAccess: 'granted' }));
      ipcMain.removeHandler('stop-measurement');
      ipcMain.handle('stop-measurement', () => ({ success: true }));
    }, Date.now() + LEFT_MS);
    await expect(win.locator('body')).not.toHaveClass(/not-pro/);

    await win.locator('#settings-btn').click();
    await win.locator('#settings-tab-btn-audio').click();
    await win.locator('#device-refresh-btn').click();
    await win.locator('#settings-dialog-done').click();
    await win.locator('.mode-tab[data-mode="live"]').click();
    await win.locator('#daw-session-record').click();
    await expect.poll(async () => (await captureSnapshot(win)).phase).toBe('recording');

    // Let the trial lapse for real, then run the renderer's license poll now
    // instead of waiting up to 60 s for its interval.
    await new Promise((resolve) => setTimeout(resolve, LEFT_MS + 500));
    await win.evaluate(() =>
      (window as unknown as { rendererStores: { licensing: { getState(): { checkLicense(): Promise<void> } } } })
        .rendererStores.licensing.getState().checkLicense(),
    );
    const lapsed = await licensingSnapshot();
    expect(lapsed).toMatchObject({ tier: 'free', status: 'trial-expired' });

    // Still recording, and Stop is still on screen.
    expect((await captureSnapshot(win)).phase).toBe('recording');
    await expect(win.locator('body')).not.toHaveClass(/not-pro/);
    await expect(win.locator('#daw-session-record')).toBeVisible();
    const during = { license: lapsed, capture: await captureSnapshot(win), notPro: false, stopVisible: true };

    // Stop it: the take is handed back, and only then does Pro lock.
    await win.locator('#daw-session-record').click();
    await expect.poll(() => app.evaluate(() => (globalThis as unknown as { __sbStopCalls: number }).__sbStopCalls)).toBeGreaterThan(0);
    await expect.poll(async () => (await captureSnapshot(win)).phase).not.toBe('recording');
    await expect(win.locator('body')).toHaveClass(/not-pro/);
    await expect(win.locator('#tab-live .pro-gate')).toBeVisible();
    await expect(win.locator('#tab-live [data-checkout-open]')).toBeVisible();
    await expect(win.locator('#tab-live [data-license-open]')).toBeVisible();

    console.log(
      `[trial-expiry] lapse mid-recording ` +
        JSON.stringify({ during, afterStop: { capture: await captureSnapshot(win), notPro: true } }),
    );
  });
});
