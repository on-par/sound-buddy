import { test, expect, type ElectronApplication, type Page } from '@playwright/test';
import { launchElectron } from './launch-electron';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { NO_TRIAL_ENV } from './license-fixture';
import { gotoReportCard, dropFiles } from './e2e/e2e-helpers';
import { writeToneWav } from './tone-wav';

// Cancel button + coarse stage progress during file analysis (#125). Runs for
// REAL against an isolated --user-data-dir (NO_TRIAL_ENV), with the
// analyze-file/cancel-analysis IPC stubbed so the renderer wiring can be
// driven without sox/ffprobe/python: analyze-file hangs until cancel-analysis
// resolves it (mirroring the real handler's cancellable-in-flight shape),
// and separately a normal stub proves completion dismisses the affordance.

const MAIN = path.join(__dirname, '..', 'dist', 'electron', 'main.js');
const USER_DATA = path.join(__dirname, '..', 'test-results', 'cancel-progress-userdata');
const FAKE_FILE = '/fake/cancel-progress.wav';

const FAKE_ANALYSIS = {
  filePath: FAKE_FILE,
  sox: { rmsDbfs: -18, peakDbfs: -0.5, dynamicRangeDb: 12, clipping: false },
  ffprobe: { format: { filename: FAKE_FILE } },
  spectrum: {
    bands: { subBass: -20, bass: -18, lowMid: -22, mid: -16, highMid: -25, presence: -30, brilliance: -35 },
    spectralCentroid: 1200,
    curve: null,
    frames: [],
    contentType: 'speech',
  },
};

let app: ElectronApplication;
let win: Page;

async function launch(): Promise<void> {
  app = await launchElectron({
    args: [MAIN, `--user-data-dir=${USER_DATA}`],
    env: { ...process.env, ...NO_TRIAL_ENV },
  });
  win = await app.firstWindow();
  await win.waitForLoadState('domcontentloaded');
  await expect(win.locator('#license-badge')).toHaveText(/FREE|PRO/);
}

async function loadFakeFile(): Promise<void> {
  await gotoReportCard(win);
  await win.evaluate((fp) => {
    (window as unknown as { loadFile: (p: string) => void }).loadFile(fp);
  }, FAKE_FILE);
  await expect(win.locator('#analyze-btn')).toBeEnabled();
}

async function stubHangingAnalysis(): Promise<void> {
  // Stub analyze-file so it hangs (never resolves) until cancel-analysis
  // fires — the resolver + sender live on globalThis in the main process so
  // the cancel-analysis stub can reach back into the pending run.
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('analyze-file');
    ipcMain.removeHandler('cancel-analysis');
    ipcMain.handle('analyze-file', (event) => {
      const wc = event.sender;
      (globalThis as Record<string, unknown>).__cancelProgressSender = wc;
      wc.send('analysis-progress', { stage: 'reading', status: 'start' });
      wc.send('analysis-progress', { stage: 'levels', status: 'start' });
      wc.send('analysis-progress', { stage: 'spectrum', status: 'start' });
      return new Promise((resolve) => {
        (globalThis as Record<string, unknown>).__resolveAnalyze = resolve;
      });
    });
    ipcMain.handle('cancel-analysis', () => {
      const resolve = (globalThis as Record<string, unknown>).__resolveAnalyze as
        | ((v: unknown) => void)
        | undefined;
      const wc = (globalThis as Record<string, unknown>).__cancelProgressSender as
        | { send: (ch: string, d: unknown) => void }
        | undefined;
      if (!resolve) return { success: false };
      wc?.send('analysis-progress', { status: 'cancelled' });
      resolve({ success: false, cancelled: true });
      (globalThis as Record<string, unknown>).__resolveAnalyze = undefined;
      return { success: true };
    });
  });
}

test.describe.serial('Cancel + stage progress during analysis (#125)', () => {
  test.beforeAll(() => {
    fs.rmSync(USER_DATA, { recursive: true, force: true });
  });

  test.afterAll(async () => {
    await app?.close();
  });

  test('stage labels + Cancel appear during analysis; Cancel returns the UI to idle', async () => {
    await launch();

    await stubHangingAnalysis();

    await loadFakeFile();
    await win.locator('#analyze-btn').click();

    // AC: stage labels + Cancel visible while analysis is in flight.
    await expect(win.locator('#spectrum-body .stage-row[data-stage="reading"]')).toContainText('Reading file');
    await expect(win.locator('#spectrum-body .stage-row[data-stage="levels"]')).toContainText('Measuring levels');
    await expect(win.locator('#spectrum-body .stage-row[data-stage="spectrum"]')).toContainText('Analyzing spectrum');
    await expect(win.locator('#analysis-cancel-btn')).toBeVisible();
    await expect(win.locator('#analyze-btn')).toBeDisabled();

    // AC: clicking Cancel returns the UI to idle — spinner/stepper gone,
    // Analyze re-enabled, no report card rendered.
    await win.locator('#analysis-cancel-btn').click();
    await expect(win.locator('#analysis-cancel-btn')).toBeHidden();
    await expect(win.locator('#analyze-btn')).toBeEnabled();
    await expect(win.locator('#analyze-btn')).toHaveText(/^Analyze$/);
    await expect(win.locator('#rc-content')).toBeHidden();
    // !currentAnalysis proxy — the Clear button only enables once an analysis lands.
    await expect(win.locator('#reportcard-clear-btn')).toBeDisabled();
  });

  test('a normal completion dismisses the progress affordance and renders the card', async () => {
    await app.evaluate(({ ipcMain }, analysis) => {
      ipcMain.removeHandler('analyze-file');
      ipcMain.handle('analyze-file', () => ({ success: true, data: analysis }));
    }, FAKE_ANALYSIS);

    await win.locator('#analyze-btn').click();
    await expect(win.locator('#rc-content')).toBeVisible();
    await expect(win.locator('#analysis-cancel-btn')).toBeHidden();
  });

  // #1895: Analyze hides the spectrum panel, so the progress and Cancel
  // above must also show beside its own dropzone.
  test('Analyze shows progress and Cancel at its dropzone, then points to the results', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-1895-'));
    const wav = writeToneWav(path.join(dir, 'service.wav'));
    const working = win.locator('#analyze-live-island .dz-working [role="status"]');
    try {
      await stubHangingAnalysis();
      await win.locator('#nav-analyze').click();
      await win.locator('#analyze-mode-file').click();
      await dropFiles(win, '#analyze-file-dropzone', [wav]);
      await expect(working.locator('.stage-row')).toHaveCount(3);
      await expect(working.locator('.stage-row').first()).toBeVisible();

      await win.locator('#analyze-live-island .dz-working button').click();
      await expect(working).toBeEmpty();
      await expect(win.locator('#analyze-live-island .dz-working button')).toHaveCount(0);

      await app.evaluate(({ ipcMain }, analysis) => {
        ipcMain.removeHandler('analyze-file');
        ipcMain.handle('analyze-file', () => ({ success: true, data: analysis }));
      }, FAKE_ANALYSIS);
      await dropFiles(win, '#analyze-file-dropzone', [wav]);
      await expect(win.locator('#arc-ring')).toBeVisible();
      await expect(working.locator('.stage-row')).toHaveCount(0);
      await expect(working).not.toBeEmpty();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // #1895: a second drop while the first is still running starts over, so
  // the first file's finished stages must not show as done for the second.
  test('a second drop mid run starts its stage progress over', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-1895-'));
    const wav = writeToneWav(path.join(dir, 'service.wav'));
    const working = win.locator('#analyze-live-island .dz-working [role="status"]');
    try {
      await stubHangingAnalysis();
      await app.evaluate(({ ipcMain }) => {
        ipcMain.removeHandler('analyze-file');
        let calls = 0;
        ipcMain.handle('analyze-file', (event) => {
          (globalThis as Record<string, unknown>).__cancelProgressSender = event.sender;
          for (const stage of ['reading', 'levels', 'spectrum']) event.sender.send('analysis-progress', { stage, status: 'start' });
          if (++calls === 1) event.sender.send('analysis-progress', { stage: 'reading', status: 'done' });
          return new Promise((resolve) => {
            (globalThis as Record<string, unknown>).__resolveAnalyze = resolve;
          });
        });
      });
      await dropFiles(win, '#analyze-file-dropzone', [wav]);
      await expect(working.locator('.stage-row.done')).toHaveCount(1);

      await dropFiles(win, '#analyze-file-dropzone', [wav]);
      await expect(working.locator('.stage-row')).toHaveCount(3);
      await expect(working.locator('.stage-row.done')).toHaveCount(0);

      await win.locator('#analyze-live-island .dz-working button').click();
      await expect(working).toBeEmpty();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
