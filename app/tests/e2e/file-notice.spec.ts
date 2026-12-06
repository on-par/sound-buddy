// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { test, expect, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchApp, gotoReportCard, FAKE_ANALYSIS } from './e2e-helpers';
import { writeToneWav } from '../tone-wav';

// #1897: a dropped file that is not used, or does not finish analysis, gets a
// notice under the dropzone. The drop goes through each dropzone's real
// onDrop handler with disk-backed File objects (from a file input), so
// webUtils.getPathForFile resolves real paths. analyze-file is stubbed:
// broken.m4a fails with raw tool output, anything else succeeds.

let electronApp: ElectronApplication;
let window: Page;
let dir: string;
let goodWav: string;
let brokenM4a: string;
let notesTxt: string;

async function dropFiles(page: Page, selector: string, files: string[]): Promise<void> {
  await page.evaluate(() => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.id = 'e2e-drop-source';
    input.style.display = 'none';
    document.getElementById('e2e-drop-source')?.remove();
    document.body.appendChild(input);
  });
  if (files.length > 0) await page.setInputFiles('#e2e-drop-source', files);
  await page.evaluate((sel) => {
    const input = document.getElementById('e2e-drop-source') as HTMLInputElement;
    const dt = new DataTransfer();
    for (const f of Array.from(input.files ?? [])) dt.items.add(f);
    document.querySelector(sel)!.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
  }, selector);
}

async function analyzeCalls(): Promise<number> {
  return electronApp.evaluate(() => (globalThis as unknown as { __analyzeCalls: number }).__analyzeCalls);
}

test.describe('#1897 dropped file notice', () => {
  test.beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-1897-'));
    goodWav = writeToneWav(path.join(dir, 'service.wav'));
    brokenM4a = path.join(dir, 'broken.m4a');
    fs.writeFileSync(brokenM4a, 'not audio at all');
    notesTxt = path.join(dir, 'notes.txt');
    fs.writeFileSync(notesTxt, 'order of service');

    ({ electronApp, window } = await launchApp({ SOUND_BUDDY_DISABLE_ONBOARDING: '1' }));
    await electronApp.evaluate(({ ipcMain }, analysis) => {
      const g = globalThis as unknown as { __analyzeCalls: number };
      g.__analyzeCalls = 0;
      ipcMain.removeHandler('analyze-file');
      ipcMain.handle('analyze-file', (_e, opts: { filePath: string }) => {
        g.__analyzeCalls += 1;
        if (opts.filePath.endsWith('broken.m4a')) {
          return { success: false, error: `Error: ffprobe exited 1: ${opts.filePath}: Invalid data found` };
        }
        return { success: true, data: analysis };
      });
    }, FAKE_ANALYSIS);
  });

  test.afterAll(async () => {
    await electronApp.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('Report Card dropzone refuses an unsupported file and an empty drop, and clears on the next good drop', async () => {
    await gotoReportCard(window);
    const notice = window.locator('#rc-empty [role="alert"]');

    await dropFiles(window, '#file-dropzone', [notesTxt]);
    await expect(notice).toBeVisible();
    await expect(notice).toContainText('notes.txt');
    await expect(notice).not.toContainText(dir);
    await expect(window.locator('#analyze-btn')).toBeDisabled();

    await dropFiles(window, '#file-dropzone', []);
    await expect(notice).toBeVisible();

    await dropFiles(window, '#file-dropzone', [goodWav]);
    await expect(notice).toHaveCount(0);
    await expect(window.locator('#analyze-btn')).toBeEnabled();
    expect(await analyzeCalls()).toBe(0);
  });

  test('Analyze dropzone refuses an unsupported file, shows a readable failure with no grade, and clears on the next good drop', async () => {
    await window.locator('#nav-analyze').click();
    await window.locator('#analyze-mode-file').click();
    const notice = window.locator('#analyze-live-island [role="alert"]');

    await dropFiles(window, '#analyze-file-dropzone', [notesTxt]);
    await expect(notice).toBeVisible();
    expect(await analyzeCalls()).toBe(0);

    await dropFiles(window, '#analyze-file-dropzone', [goodWav]);
    await expect(window.locator('#arc-ring')).toBeVisible();
    await expect(notice).toHaveCount(0);

    await dropFiles(window, '#analyze-file-dropzone', [brokenM4a]);
    await expect(notice).toBeVisible();
    await expect(notice).toContainText('broken.m4a');
    await expect(notice).not.toContainText('ffprobe');
    await expect(notice).not.toContainText(dir);
    await expect(window.locator('#arc-ring')).toBeHidden();

    await dropFiles(window, '#analyze-file-dropzone', [goodWav]);
    await expect(window.locator('#arc-ring')).toBeVisible();
    await expect(notice).toHaveCount(0);
  });
});
