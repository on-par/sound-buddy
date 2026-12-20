import { expect } from '@playwright/test';
import type { ElectronApplication, Page, Locator } from '@playwright/test';
import * as path from 'path';
import { LICENSE_ENV, NO_TRIAL_ENV, seedProLicense } from '../license-fixture';
import { launchElectron } from '../launch-electron';
import { getProfile } from '@sound-buddy/audio-engine/dist/profiles/index.js';

// Shared fixtures + launch helper for the e2e.spec.ts split (#225 — the
// original 1693-line file was split by user flow into app/tests/e2e/*.spec.ts).
// Every split file launches its OWN Electron instance (mirroring every other
// spec file in app/tests/) rather than sharing one continuous session, so each
// file re-establishes the same stubs the original single beforeAll installed.

// A 48-point log-spaced frequency-response curve (20 Hz–20 kHz), tilted bass-heavy
// so the acceptance "curve is higher at low frequencies" holds. Mirrors the shape
// spectrum.py emits so the renderer is exercised the same way as in production.
//
// The tilt is capped at 16 dB end-to-end (not steeper) so this fixture stays
// tonally "clean" under packages/audio-engine's RULE_TABLE (#1246): a steeper
// tilt pushes the 60–250 Hz band more than 6 dB over the 500 Hz–2 kHz
// reference band, which crosses the "muddy" rule's minExcessDb and makes
// every report-card test built on this curve carry an unintended "Tonal
// symptom: Muddy" deduction. At 16 dB the excess is ~4.5 dB — comfortably
// under every RULE_TABLE threshold (verified against harsh/edgy/muddy/cymbal)
// while the curve is still visibly bass-heavy for the bar/overlay tests.
// Fixture fine curves FOLLOW the ideal curve Auto picks for their content
// type (level-shifted), so a "clean" fixture fires no tonal symptom against
// the baseline the grade actually uses (ADR-0138: symptoms and band balance
// are judged against the active ideal curve, not a flat reference). The old
// synthetic slope passed a flat reference but read as Muddy against the
// speech-podcast target and as Harsh against the worship target. The 7-band
// tables stay hand-authored (mid loudest, nothing dimmed — the spectrum
// specs key off that) and sit inside the band-balance tolerance either way.
function curveFollowing(profileId: string, levelDb: number): { freqs: number[]; db: number[] } {
  const profile = getProfile(profileId)!;
  return { freqs: profile.freqs.map((f) => Math.round(f)), db: profile.dbOffsets.map((v) => v + levelDb) };
}

export const CURVE = curveFollowing('speech-podcast', -30);
const WORSHIP_CURVE = curveFollowing('worship-service', -45);

// Six time-sampled frames on the same 48-point grid as CURVE (PRD 03), so the
// heatmap renders >1 column and the scrubber has frames to select.
export const FRAMES = Array.from({ length: 6 }, (_, i) => ({
  t: i * 2,
  // A per-frame ripple whose phase shifts with i, so each frame has a distinct
  // spectral *shape* (not just a uniform dB offset the auto-ranged curve would
  // normalize away) — the scrubber redraw is then observable in the path data.
  db: CURVE.db.map((d, k) => d + Math.sin(k / 4 + i) * 6),
  rms: -18 + i,
  class: i % 2 === 0 ? 'music' : 'speech',
}));

export const FAKE_ANALYSIS = {
  filePath: '/fake/test-fixtures/silence.wav',
  sox: {
    samplesRead: 96000,
    lengthSeconds: 1,
    scaledBy: 2147483647,
    maximumAmplitude: 0.5,
    minimumAmplitude: -0.5,
    midlineAmplitude: 0,
    meanNorm: 0.1,
    meanAmplitude: 0,
    rmsAmplitude: 0.1,
    maximumDelta: 0.01,
    minimumDelta: -0.01,
    meanDelta: 0,
    rmsDelta: 0.005,
    roughFrequency: 440,
    volumeAdjustment: 1,
    rmsDbfs: -18,
    peakDbfs: -6,
    dynamicRangeDb: 12,
    clipping: false,
  },
  ffprobe: {
    format: {
      filename: '/fake/test-fixtures/silence.wav',
      formatName: 'wav',
      formatLongName: 'WAV / WAVE (Waveform Audio)',
      durationSeconds: 1,
      sizeBytes: 192044,
      bitRate: 1536000,
      tags: {},
    },
    stream: {
      codecName: 'pcm_s16le',
      codecLongName: 'PCM signed 16-bit little-endian',
      channels: 2,
      channelLayout: 'stereo',
      sampleRate: 48000,
      bitDepth: 16,
      bitRate: 1536000,
      durationSeconds: 1,
    },
  },
  spectrum: {
    bands: {
      subBass: -20,
      bass: -18,
      lowMid: -22,
      mid: -16,
      highMid: -25,
      presence: -30,
      brilliance: -35,
    },
    spectralCentroid: 1200,
    spectralRolloff85: 4000,
    dynamicRange: 12,
    curve: CURVE,
    frames: FRAMES,
    // Classification (PRD 04) so the ideal-profile overlay + comparison (PRD 05)
    // default from content type.
    contentType: 'speech',
  },
};

export const WORSHIP_SERVICE_ANALYSIS = {
  ...FAKE_ANALYSIS,
  sox: {
    ...FAKE_ANALYSIS.sox,
    rmsDbfs: -26.76,
    peakDbfs: -6.21,
    dynamicRangeDb: 20.55,
  },
  spectrum: {
    ...FAKE_ANALYSIS.spectrum,
    curve: WORSHIP_CURVE,
    contentType: 'mixed',
  },
};

export const WORSHIP_MUSIC_ANALYSIS = {
  ...WORSHIP_SERVICE_ANALYSIS,
  sox: {
    ...WORSHIP_SERVICE_ANALYSIS.sox,
    rmsDbfs: -27.8,
    peakDbfs: -11.5,
    dynamicRangeDb: 16.3,
  },
  spectrum: {
    ...WORSHIP_SERVICE_ANALYSIS.spectrum,
    contentType: 'music',
  },
};

// A source that violates exactly the RMS and DR rules (#133): whole-file RMS
// below the acceptable band and a compressed dynamic range, everything else
// clean. Grades a C with a two-item "Why this grade" breakdown.
export const DEDUCTING_ANALYSIS = {
  ...FAKE_ANALYSIS,
  sox: { ...FAKE_ANALYSIS.sox, rmsDbfs: -26, dynamicRangeDb: 4 },
};

// A single-frame analysis (short file): the heatmap collapses to one column and
// the report card shows a single representative frame, without error.
export const SHORT_ANALYSIS = {
  ...FAKE_ANALYSIS,
  spectrum: { ...FAKE_ANALYSIS.spectrum, frames: [{ t: 0, db: CURVE.db, rms: -18, class: 'music' }] },
};

// #1484 — the recording-type branch with the longest copy grading.js can emit
// ("Low Recording Gain — Mix is fine but USB record level is low. Raise console
// USB output toward -18 dBFS RMS."). analyzeRecordingType reaches it via
// peak > -15 && rms < -30 && dynamicRange > 15; contentType stays 'speech' so
// the earlier dynamic_service branch (mixed/music only) is skipped.
export const LOW_GAIN_ANALYSIS = {
  ...FAKE_ANALYSIS,
  sox: { ...FAKE_ANALYSIS.sox, rmsDbfs: -34, peakDbfs: -10, dynamicRangeDb: 24 },
};

// The 'issue' tone counterpart, so #1484's wrap fix is proven across tones and
// not just on the amber 'check' pill.
export const CLIPPING_ANALYSIS = {
  ...FAKE_ANALYSIS,
  sox: { ...FAKE_ANALYSIS.sox, clipping: true, peakDbfs: -0.2 },
};

// Loads a fixture and runs analysis directly via the globals index.html exposes
// for exactly this purpose (see the "Global (used by smoke test + menu-open)"
// comment above loadFile in the source). Needed for every load after the very
// first successful analysis of the run: once a report card is showing,
// #file-dropzone/#analyze-btn live inside #rc-empty, which flips to
// display:none in favor of #rc-content (#203) — so they're no longer
// clickable. This mirrors the app's own "File > Open File…" menu action
// (sb.onMenuOpenFile), which is the only remaining production path that loads
// a new file once a report card is already on screen.
export async function loadAndAnalyze(window: Page, fp: string) {
  await window.evaluate((filePath) => {
    const w = window as unknown as { loadFile: (p: string) => void; runFileAnalysis: (p: string) => Promise<void> };
    w.loadFile(filePath);
    return w.runFileAnalysis(filePath);
  }, fp);
}

// Drops real files through a dropzone's own onDrop handler. The File objects
// come from a file input, so webUtils.getPathForFile resolves real paths.
export async function dropFiles(page: Page, selector: string, files: string[]): Promise<void> {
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

// #1508: the canonical e2e path to the Report Card workspace. Goes through
// the production mode-switch entry (window.modeSwitch.openReportCard, the
// same resolve -> switch a tab click runs), never the peer
// .mode-tab[data-mode="reportcard"] button, which #1507 removed.
//
// #1520: openReportCard flows through switchMode's feature-flag gate, which
// reads settingsStore.featureFlags — all-off until loadSettings's
// getFeatureFlags() round trip resolves. Awaiting window.rendererHydration
// first (the same signal restoreBootMode awaits) avoids a race where a spec
// calls this before boot hydration settles and gets redirected to Analyze
// even though SOUND_BUDDY_FEATURES=all is set.
export async function gotoReportCard(page: Page): Promise<void> {
  await page.evaluate(() => (window as unknown as { rendererHydration: Promise<unknown> }).rendererHydration);
  await page.evaluate(() => {
    (window as unknown as { modeSwitch: { openReportCard(): void } }).modeSwitch.openReportCard();
  });
  await expect(page.locator('#reportcard-view')).toHaveClass(/active/);
}

// Commit a new name into a workspace track header (contenteditable .daw-track-head-name).
export async function renameHeader(window: Page, head: Locator, value: string) {
  await head.click();
  await window.keyboard.press('ControlOrMeta+A');
  await window.keyboard.type(value);
  await window.keyboard.press('Enter');
}

// #1385: the live capture phase as the transport itself computes it — the
// liveCapture store flags off window.rendererStores (App.tsx's
// installStoreBridge) run through the production
// window.liveTransitionState.capturePhase model, so a spec can assert
// "the recording ended" without re-deriving the phase from DOM strings.
// Returns phase 'idle' before the bridge is installed (nothing can be
// capturing then), so it is safe right after launchApp().
export interface CaptureSnapshot {
  isCapturing: boolean;
  liveMode: string;
  phase: string;
}

export async function captureSnapshot(window: Page): Promise<CaptureSnapshot> {
  return window.evaluate(() => {
    type LiveFlags = {
      isCapturing: boolean; liveMode: string;
      promoting: boolean; stopping: boolean; demoting: boolean;
    };
    const w = window as unknown as {
      rendererStores?: { liveCapture?: { getState(): LiveFlags } };
      liveTransitionState?: { capturePhase(v: LiveFlags & { liveRunning: boolean }): string };
    };
    const s = w.rendererStores?.liveCapture?.getState();
    if (!s || !w.liveTransitionState) return { isCapturing: false, liveMode: 'monitor', phase: 'idle' };
    return {
      isCapturing: s.isCapturing,
      liveMode: s.liveMode,
      phase: w.liveTransitionState.capturePhase({ ...s, liveRunning: s.isCapturing }),
    };
  });
}

// #776: the always-monitoring Live tab has no button that fully stops capture —
// a Record-button stop only demotes a record session back to a monitor session.
// Tests/automation that need a genuinely idle board (config unlocked, readout
// hidden) call the same production stop ceremony App.tsx bridges onto
// window.stopLiveCaptureIfRunning (LiveControls.tsx's stopCaptureIfRunning) —
// the single place that ordering (setStopping -> stopCapture() -> bridged
// hooks -> clear stopping) is implemented, rather than re-deriving it here.
// Defensive about boot: safe to call right after launchApp() returns, when
// stopLiveCaptureIfRunning/liveCaptureRuntime may not be installed yet
// (nothing can be capturing then anyway).
export async function stopCaptureIfRunning(window: Page): Promise<void> {
  await window.evaluate(async () => {
    const w = window as unknown as {
      stopLiveCaptureIfRunning?: (rt: unknown) => Promise<void>;
      liveCaptureRuntime?: unknown;
    };
    await w.stopLiveCaptureIfRunning?.(w.liveCaptureRuntime);
  });
}

// Every launchApp() call gets its own --user-data-dir suffix. The original
// single-file suite launched Electron exactly once, so one shared directory
// was fine; now that each split file (and each describe within settings.spec.ts)
// launches its own instance, reusing one directory raced the previous
// instance's on-disk teardown against the next launch (observed as
// "Execution context was destroyed" during the post-launch stub setup) —
// giving each launch a unique directory removes the shared state entirely.
let launchCounter = 0;

/**
 * Retry a flaky Electron-main-process call once after a short delay. Exported
 * so a spec file's own first post-launch electronApp.evaluate() (settings.spec.ts's
 * AI-provider beforeAll stubs, right after launchApp() returns) can use the same
 * guard against the just-booted-process race documented on launchApp() above.
 */
export async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch {
    await new Promise((resolve) => setTimeout(resolve, 250));
    return fn();
  }
}

/**
 * Launch a fresh Electron instance with the same baseline stubs the original
 * e2e.spec.ts installed once for its whole session: analyze-file returns
 * FAKE_ANALYSIS, list-devices reports one fake 8-channel interface, and
 * start-live/stop-live are no-ops that hand back a fixed session dir. Each
 * split spec file calls this in its own beforeAll so it can run standalone.
 */
export interface LaunchAppOptions {
  /**
   * Reuse this --user-data-dir instead of a fresh one, so a spec can relaunch
   * onto what the previous instance persisted (settings.json, license.json).
   */
  userDataDir?: string;
  /**
   * 'pro' (default) seeds a Pro license. 'free' seeds none and turns the
   * first-launch trial off (NO_TRIAL_ENV), so the app boots on the Free tier.
   */
  license?: 'pro' | 'free';
}

export async function launchApp(
  extraEnv: NodeJS.ProcessEnv = {},
  opts: LaunchAppOptions = {},
): Promise<{ electronApp: ElectronApplication; window: Page; userDataDir: string }> {
  // Isolate the app's userData so persisting the ideal-profile choice (PRD 05)
  // writes to a throwaway settings.json rather than the developer's real one,
  // and so this launch never collides with another spec file's instance.
  launchCounter += 1;
  const userDataDir = opts.userDataDir ?? path.join(
    __dirname, '..', '..', 'test-results',
    `e2e-userdata-${process.pid}-${launchCounter}`,
  );
  const free = opts.license === 'free';
  // Live/soundcheck flows are Pro features (#54): seed a license so their UI
  // is unlocked. The dedicated license.spec.ts covers the free tier + gating.
  if (!free) seedProLicense(userDataDir);
  const electronApp = await launchElectron({
    args: [path.join(__dirname, '..', '..', 'dist', 'electron', 'main.js'), `--user-data-dir=${userDataDir}`],
    // #1520: the non-hedgehog workspace gate — most e2e specs expect the full
    // shell, so default every flag on here; a spec can still override via
    // extraEnv (spread last).
    env: {
      ...process.env,
      ...(free ? NO_TRIAL_ENV : LICENSE_ENV),
      SOUND_BUDDY_ADVANCED_FEATURES: '1',
      SOUND_BUDDY_FEATURES: 'all',
      ...extraEnv,
    },
  });
  const window = await electronApp.firstWindow();
  await window.waitForLoadState('domcontentloaded');

  // Real analysis/capture require sox/ffprobe/python3 + a mic on PATH. Stub the
  // main-process IPC handlers so the happy paths are testable anywhere.
  //
  // This first evaluate() occasionally races a just-launched Electron instance
  // (observed in resource-constrained sandboxes as "Execution context was
  // destroyed, most likely because of a navigation" — pre-existing in the
  // original single-session e2e.spec.ts too, just rarer there since it only
  // launched once per run; splitting into per-file sessions rolls the dice
  // more often). Retry once after a short delay rather than failing the whole
  // file over a transient main-process hiccup.
  await withRetry(() => electronApp.evaluate(({ ipcMain }, analysis) => {
    ipcMain.removeHandler('analyze-file');
    ipcMain.handle('analyze-file', () => ({ success: true, data: analysis }));

    // A fake 8-channel interface so the channel picker has something to offer.
    ipcMain.removeHandler('list-devices');
    ipcMain.handle('list-devices', () => ({
      success: true,
      micAccess: 'granted',
      devices: [{ index: 0, name: 'Fake 8ch Interface', channels: 8, default_sr: 48000 }],
    }));

    // Record mode now captures a multitrack session: stop-live returns the
    // session *folder* (once session.json exists), not a single WAV. The
    // Live-tab session UI lands in #43, so stop just completes cleanly here.
    ipcMain.removeHandler('start-live');
    ipcMain.handle('start-live', () => ({ success: true }));
    ipcMain.removeHandler('stop-live');
    ipcMain.handle('stop-live', () => ({
      success: true,
      sessionDir: '/tmp/sound-buddy-20260702-101500',
    }));

    // #1646: Analyze defaults to a live room-mic listen at boot (on the
    // system default input when no room mic is configured), so the measurement
    // stream must be stubbed before hydration settles — no spec may ever reach
    // a real mic/TCC prompt. Every call is logged to globalThis.__sbMeasurementCalls
    // (device included) so a spec can assert what boot actually started.
    (globalThis as unknown as { __sbMeasurementCalls: unknown[] }).__sbMeasurementCalls = [];
    ipcMain.removeHandler('start-measurement');
    ipcMain.handle('start-measurement', (_event, opts: { device?: string; channel?: number }) => {
      (globalThis as unknown as { __sbMeasurementCalls: unknown[] }).__sbMeasurementCalls.push({
        kind: 'start', device: opts?.device, channel: opts?.channel,
      });
      return { success: true, micAccess: 'granted' };
    });
    ipcMain.removeHandler('stop-measurement');
    ipcMain.handle('stop-measurement', () => {
      (globalThis as unknown as { __sbMeasurementCalls: unknown[] }).__sbMeasurementCalls.push({ kind: 'stop' });
      return { success: true };
    });

    // Input level control: never reach CoreAudio from e2e. The stub room
    // input has no settable volume (the software trim path, as on Dante
    // Virtual Soundcard); every call is logged to globalThis.__sbInputLevelCalls.
    (globalThis as unknown as { __sbInputLevelCalls: unknown[] }).__sbInputLevelCalls = [];
    const inputLevelCalls = () => (globalThis as unknown as { __sbInputLevelCalls: unknown[] }).__sbInputLevelCalls;
    ipcMain.removeHandler('get-input-level');
    ipcMain.handle('get-input-level', (_event, deviceName: string) => {
      inputLevelCalls().push({ kind: 'get', deviceName });
      return { success: true, state: { name: 'E2E Room Input', id: 7, settable: false, volume: null } };
    });
    ipcMain.removeHandler('set-input-level');
    ipcMain.handle('set-input-level', (_event, deviceName: string, volume: number) => {
      inputLevelCalls().push({ kind: 'set', deviceName, volume });
      // As input_volume.py does for a device with no settable volume.
      return { success: true, state: { name: 'E2E Room Input', id: 7, settable: false, volume: null } };
    });
    ipcMain.removeHandler('set-input-trim');
    ipcMain.handle('set-input-trim', (_event, db: number) => {
      inputLevelCalls().push({ kind: 'trim', db });
      return { success: true, db };
    });

    // save-analysis-summary (#146) writes under the platform Music folder,
    // which --user-data-dir does NOT isolate — stub it so e2e runs (which fire
    // this on every loadAndAnalyze) never touch the developer's real disk.
    ipcMain.removeHandler('save-analysis-summary');
    ipcMain.handle('save-analysis-summary', () => ({ success: true }));

    // list-analysis-summaries (#147) reads from the same unisolated folder —
    // stub it to the empty state so specs that don't seed history see
    // "no analyses yet" rather than a real (or absent) disk read.
    ipcMain.removeHandler('list-analysis-summaries');
    ipcMain.handle('list-analysis-summaries', () => ({ success: true, summaries: [] }));
  }, FAKE_ANALYSIS));

  return { electronApp, window, userDataDir };
}
