import { test, expect, type ElectronApplication, type Page } from '@playwright/test';
import { launchElectron } from './launch-electron';
import { loadAndAnalyze } from './e2e/e2e-helpers';
import { writeToneWav } from './tone-wav';
import { execSync } from 'child_process';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';

// Launches the REAL packaged .app (extracted from the release zip) with a
// scrubbed PATH — no Homebrew, no system python — to prove the self-contained
// bundle (sox/ffprobe/python) works on a clean machine.
test('packaged app analyzes a file with no external tools on PATH', async () => {
  // Extracting a ~236MB zip + first-run numba JIT is well past the 30s default.
  test.setTimeout(180_000);
  const releaseDir = path.join(__dirname, '..', 'release');
  const zipName = fs.existsSync(releaseDir)
    ? fs
        .readdirSync(releaseDir)
        .filter((f) => f.endsWith('-arm64-mac.zip'))
        .sort((a, b) => fs.statSync(path.join(releaseDir, b)).mtimeMs - fs.statSync(path.join(releaseDir, a)).mtimeMs)[0]
    : undefined;
  test.skip(!zipName, 'release zip not built');
  const zip = path.join(releaseDir, zipName as string);

  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-packaged-'));
  execSync(`ditto -xk "${zip}" "${workdir}"`);
  const exe = path.join(workdir, 'Sound Buddy.app', 'Contents', 'MacOS', 'Sound Buddy');

  const mainOut: string[] = [];
  const app: ElectronApplication = await launchElectron({
    executablePath: exe,
    args: [],
    // Clean-machine PATH: only the OS defaults, nothing from Homebrew. Suppress
    // the first-run onboarding overlay (#69) so its scrim doesn't block the
    // analyze click that proves the bundled sox/ffprobe/python all run.
    env: {
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
      HOME: process.env.HOME || os.homedir(),
      SOUND_BUDDY_DISABLE_ONBOARDING: '1',
    },
  });
  app.process().stdout?.on('data', (d) => mainOut.push(d.toString()));
  app.process().stderr?.on('data', (d) => mainOut.push(d.toString()));

  const win: Page = await app.firstWindow();
  await win.waitForLoadState('domcontentloaded');

  // #analyze-btn lives in the Report Card workspace's #rc-empty, which is not
  // the active view since #1507/#1521 (Analyze is the landing stage), so a
  // click can never land; #1840 hit this the first time CI ran this spec. Use
  // the canonical e2e path instead: loadFile + runFileAnalysis, the same calls
  // File > Open File makes. runFileAnalysis resolves when the real bundled
  // sox/ffprobe/python analysis finishes. Await boot hydration first. A
  // generated tone, not the silent fixture: silence is rejected as
  // no_active_channels (#1867), which would log analyze-file failed.
  const fixture = writeToneWav(path.join(workdir, 'tone.wav'));
  await win.evaluate(() => (window as unknown as { rendererHydration: Promise<unknown> }).rendererHydration);
  await loadAndAnalyze(win, fixture);
  await win.waitForTimeout(1000);

  const joined = mainOut.join('');
  await app.close();
  const pycacheEntries = execSync(`find "${path.join(workdir, 'Sound Buddy.app')}" \\( -name __pycache__ -o -name '*.pyc' \\) -print`, {
    encoding: 'utf8',
  }).trim();
  fs.rmSync(workdir, { recursive: true, force: true });

  expect(joined).toContain('analyze-file ok');
  expect(joined).not.toContain('ENOENT');
  expect(pycacheEntries).toBe('');
});
