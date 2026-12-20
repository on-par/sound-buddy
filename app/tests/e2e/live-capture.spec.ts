import { test, expect, type ElectronApplication, type Page } from '@playwright/test';
import { launchApp, renameHeader, stopCaptureIfRunning, captureSnapshot } from './e2e-helpers';
import { NOTHING_ARMED_REASON } from '../../renderer/src/capture-lifecycle';

// Live capture (PRD 06) — split out of e2e.spec.ts as its own file (#225).
// Covers the rail, channel picker, per-strip meters, and Record-mode capture
// flow. The "Workspace arm controls (#191)" and "Persistent track workspace
// (#188)" describes moved to live-capture-workspace.spec.ts: every test here
// shares one beforeEach that clicks #device-refresh-btn, which resets the
// workspace to its 2-strip device default before each test runs — so despite
// reading like a chain, each test (here and in the workspace file) starts
// from the same clean baseline and the two files are safe to run as separate
// Electron sessions.

let electronApp: ElectronApplication;
let window: Page;

// #727: the rig picker, input device + refresh, measurement source, and
// record-folder row relocated off the Live tab into Settings → Audio.
async function openAudioSettings(win: Page): Promise<void> {
  await win.locator('#settings-btn').click();
  await win.locator('#settings-tab-btn-audio').click();
  await expect(win.locator('#settings-pane-audio')).toBeVisible();
}

async function closeSettings(win: Page): Promise<void> {
  await win.locator('#settings-dialog-done').click();
  await expect(win.locator('#settings-dialog')).toBeHidden();
}

test.describe('Live capture (PRD 06)', () => {
  test.beforeAll(async () => {
    ({ electronApp, window } = await launchApp());
  });

  test.afterAll(async () => {
    await electronApp.close();
  });

  test.beforeEach(async () => {
    // #776: a record stop only demotes back to a monitor session (capture keeps
    // running, config stays locked) — reset to a genuinely idle board first so
    // this shared beforeEach's #device-refresh-btn click isn't blocked by a
    // dangling monitor session from the previous test.
    await stopCaptureIfRunning(window);
    await window.locator('.mode-tab[data-mode="live"]').click();
    await expect(window.locator('#tab-live')).toHaveClass(/active/);
    // Re-enumerate against the stubbed 8-channel device (the boot-time scan
    // ran before the stub was installed). device-refresh-btn is Settings-owned
    // now (#727).
    await openAudioSettings(window);
    await window.locator('#device-refresh-btn').click();
    await closeSettings(window);
    await expect(window.locator('#spectrum-body .daw-track-head')).toHaveCount(2);
  });

  // The rail's channel list/add/group/arm controls now live solely in the
  // workspace (#192). #727 removed the rail's own capture-setup controls too
  // (rig picker, device, measurement source, cadence sliders, record folder)
  // — they moved into Settings → Audio. #757 removed the Mode toggle, the
  // preflight gate, and the Start/Stop transport entirely — the top-bar
  // #daw-session-record is the sole capture control on the Live tab.
  test('the Live tab carries no in-tab transport; the Session Record button is the sole capture control (#757)', async () => {
    await expect(window.locator('#chcfg')).toHaveCount(0);
    await expect(window.locator('#arm-all-btn')).toHaveCount(0);
    await expect(window.locator('#rig-bar')).toHaveCount(0);
    await expect(window.locator('#device-select')).toBeHidden();
    await expect(window.locator('#live-mode')).toHaveCount(0);
    await expect(window.locator('#live-start-btn')).toHaveCount(0);
    await expect(window.locator('#live-stop-btn')).toHaveCount(0);
    await expect(window.locator('#preflight-panel')).toHaveCount(0);
    await expect(window.locator('#daw-session-record')).toBeVisible();

    await openAudioSettings(window);
    await expect(window.locator('#rig-select')).toBeVisible();
    await expect(window.locator('#device-select')).toBeVisible();
    await expect(window.locator('#meter-interval')).toBeVisible();
    await closeSettings(window);
  });

  test('the record-folder row is always visible in Settings → Audio (#757)', async () => {
    await openAudioSettings(window);
    const folderRow = window.locator('#record-folder-row');
    await expect(folderRow).toBeVisible();
    await closeSettings(window);
  });

  test('channel picker adds up to the device channel count, with mono/stereo', async () => {
    const rows = window.locator('#spectrum-body .daw-track-head');
    await expect(rows).toHaveCount(2);
    await expect(window.locator('#live-ws-cap')).toHaveText('2 / 8 used');

    // Add a third mono strip.
    await window.locator('#live-ws-add').click();
    await expect(rows).toHaveCount(3);

    // Make the first strip stereo through the selection pane (#849).
    await rows.first().locator('.daw-track-head-index').click();
    await window.locator('#live-eq-pane .eq-pane-inspector-kind').selectOption('stereo');
    await expect(window.locator('#live-ws-cap')).toHaveText('4 / 8 used');

    // Remove a strip.
    await rows.nth(2).locator('.daw-track-head-remove').click();
    await expect(rows).toHaveCount(2);
  });

  // Two live channels with distinct spectral shapes: Vocals is mid-heavy,
  // Band is bass-heavy. Band keys are snake_case (LIVE_BAND_KEYS).
  const LIVE_CHANNELS = [
    { name: 'Vocals', rms: -18, peak: -6, clipping: false, centroid: 2400,
      bands: { sub_bass: -58, bass: -30, low_mid: -24, mid: -12, high_mid: -20, presence: -28, brilliance: -80 } },
    { name: 'Band', rms: -22, peak: -9, clipping: false, centroid: 300,
      bands: { sub_bass: -20, bass: -10, low_mid: -26, mid: -30, high_mid: -34, presence: -40, brilliance: -50 } },
  ];

  // Live meter ticks arrive over the 'live-event' channel from the main
  // process; push one directly so the meters render without a real capture.
  async function sendLiveTick(channels: unknown) {
    await electronApp.evaluate(({ BrowserWindow }, chs) => {
      BrowserWindow.getAllWindows()[0].webContents.send('live-event', { type: 'meter', channels: chs });
    }, channels);
  }

  test('live channels render as vertical-bar EQs with the shared analyzer arc', async () => {
    await sendLiveTick(LIVE_CHANNELS);

    await expect(window.locator('#spectrum-title')).toHaveText('Spectrum · Live EQ');
    const channels = window.locator('#spectrum-body .daw-track-head');
    await expect(channels).toHaveCount(2);
    await expect(channels.first().locator('.daw-track-head-name')).toHaveText('Vocals');
    await expect(channels.nth(1).locator('.daw-track-head-name')).toHaveText('Band');

    // The strips themselves carry no chart (#668) — the docked EQ pane's
    // "Room" section (defaults to channel 0, Vocals) does. 7 upright bars,
    // ordered low→high left→right.
    const pane = window.locator('#live-eq-pane .eq-pane-primary');
    const bars = pane.locator('.veq-bar');
    await expect(bars).toHaveCount(7);
    await expect(bars.first()).toHaveAttribute('data-band', 'subBass');
    await expect(bars.last()).toHaveAttribute('data-band', 'brilliance');
    const lefts = await bars.evaluateAll(els => els.map(el => parseFloat((el as HTMLElement).style.left)));
    for (let i = 1; i < lefts.length; i++) expect(lefts[i]).toBeGreaterThan(lefts[i - 1]);

    // The arc is the same component as the whole-mix quality view
    // (spectrumCurveSVG → .sb-spectrum-curve), rendered once in the pane
    // (no selection yet), and its SVG carries the dB reference scale; band
    // labels sit under the bars.
    await expect(window.locator('#live-eq-pane .sb-spectrum-curve')).toHaveCount(1);
    await expect(pane.locator('.sb-y-label').first()).toBeAttached();
    await expect(pane.locator('.veq-label')).toHaveCount(7);
    await expect(pane.locator('.veq-label .veq-label-full').first()).toHaveText('Sub Bass');

    // All 7 labels sit on a single row (#666) — no alternating second row.
    const boxes = await pane.locator('.veq-label').evaluateAll(
      els => els.map(el => el.getBoundingClientRect().y));
    for (let i = 1; i < boxes.length; i++) expect(Math.abs(boxes[i] - boxes[0])).toBeLessThanOrEqual(1);
  });

  // Docked live EQ pane (#668) — replaces the old per-strip collapse/fold (#40).
  test('the EQ pane shows only the Room section until a strip is selected', async () => {
    await sendLiveTick(LIVE_CHANNELS);
    await expect(window.locator('#live-eq-pane .veq')).toHaveCount(1);
    await expect(window.locator('#live-eq-pane .eq-pane-empty-hint')).toBeVisible();
    await expect(window.locator('#live-eq-pane .eq-pane-empty-hint')).toHaveText('Click a channel to inspect it here');
    // Strips themselves never carry a chart anymore.
    await expect(window.locator('.daw-track-head .veq')).toHaveCount(0);
  });

  test('clicking a strip adds a Selected section to the EQ pane', async () => {
    await sendLiveTick(LIVE_CHANNELS);
    await window.locator('.daw-track-head[data-ch="1"] .daw-track-head-index').click();
    await expect(window.locator('.daw-track-head[data-ch="1"]')).toHaveClass(/selected/);
    await expect(window.locator('.daw-track-head[data-ch="1"]')).toHaveAttribute('aria-current', 'true');
    await expect(window.locator('#live-eq-pane .veq')).toHaveCount(2);
    // No explicit label was set on strip 1 — the pane's header falls back to
    // "Track 2" (1-indexed), which is unique to the channel that was clicked.
    await expect(window.locator('#live-eq-pane .eq-pane-secondary .eq-pane-header')).toHaveText('Selected — Track 2');
  });

  test('removing the selected strip returns the EQ pane to just the Room section', async () => {
    await sendLiveTick(LIVE_CHANNELS);
    await window.locator('.daw-track-head[data-ch="1"] .daw-track-head-index').click();
    await expect(window.locator('#live-eq-pane .veq')).toHaveCount(2);

    await window.locator('.daw-track-head[data-ch="1"] .daw-track-head-remove').click();
    await expect(window.locator('#live-eq-pane .veq')).toHaveCount(1);
    await expect(window.locator('#live-eq-pane .eq-pane-empty-hint')).toBeVisible();
  });

  test('bar height tracks level; loudest band is emphasized; silent bands dim', async () => {
    await sendLiveTick(LIVE_CHANNELS);
    // The persistent workspace (#188) already shows the pane's idle-placeholder
    // bars before this tick lands, so a bare bar-count check wouldn't wait for
    // the real data — wait on the strip name (idle placeholders read "Ch 1")
    // first, then read the pane's Room section (channel 0, the default).
    await expect(window.locator('.daw-track-head[data-ch="0"] .daw-track-head-name')).toHaveText('Vocals');
    const pane = window.locator('#live-eq-pane .eq-pane-primary');
    await expect(pane.locator('.veq-bar')).toHaveCount(7);

    const heightOf = async (band: string) =>
      parseFloat(await pane.locator(`.veq-bar[data-band="${band}"]`).evaluate(el => (el as HTMLElement).style.height));
    const mid = await heightOf('mid'), bass = await heightOf('bass'), sub = await heightOf('subBass'), brill = await heightOf('brilliance');
    expect(mid).toBeGreaterThan(bass);       // -12 dB taller than -30 dB
    expect(bass).toBeGreaterThan(sub);       // -30 dB taller than -58 dB
    expect(brill).toBe(0);                   // ≤ DB_MIN clamps to the floor (min-height keeps it visible)

    const loud = pane.locator('.veq-bar.loud');
    await expect(loud).toHaveCount(1);
    await expect(loud).toHaveAttribute('data-band', 'mid');
    await expect(pane.locator('.veq-bar.dim')).toHaveAttribute('data-band', 'brilliance');

    // Numeric per-band readouts ride the bars; > -24 dBFS is emphasized hot.
    const vals = pane.locator('.veq-val');
    await expect(vals).toHaveCount(7);
    await expect(vals.nth(3)).toHaveText('-12.0');
    await expect(vals.nth(3)).toHaveClass(/hot/);
    await expect(vals.nth(1)).not.toHaveClass(/hot/); // bass at -30
    await expect(vals.nth(6)).toHaveClass(/dim/);     // brilliance at the floor
  });

  test('silence gets no loudest-band emphasis', async () => {
    // A tick must land before a strip can be selected into it (#668) —
    // establish it, then select the second strip too, so the pane shows both
    // sections (14 bars).
    await sendLiveTick(LIVE_CHANNELS);
    await window.locator('.daw-track-head[data-ch="1"] .daw-track-head-index').click();
    const silent = LIVE_CHANNELS.map(ch => ({
      ...ch,
      bands: Object.fromEntries(Object.keys(ch.bands).map(k => [k, -120])),
    }));
    await sendLiveTick(silent);
    await expect(window.locator('#live-eq-pane .veq-bar.dim')).toHaveCount(14); // all bands idle...
    await expect(window.locator('#live-eq-pane .veq-bar.loud')).toHaveCount(0); // ...none "loudest"
    await expect(window.locator('#live-eq-pane .veq-label.loud')).toHaveCount(0);

    // Signal returns → emphasis comes back.
    await sendLiveTick(LIVE_CHANNELS);
    await expect(window.locator('#live-eq-pane .eq-pane-primary .veq-bar.loud')).toHaveAttribute('data-band', 'mid');
  });

  test('each channel has its own independent arc and loudest band', async () => {
    await sendLiveTick(LIVE_CHANNELS);
    // Select the second (bass-heavy) strip so its data lands in "Selected".
    await window.locator('.daw-track-head[data-ch="1"] .daw-track-head-index').click();
    await expect(window.locator('#live-eq-pane .eq-pane-secondary .veq-bar.loud')).toHaveAttribute('data-band', 'bass');
    // "Room" still reads channel 0 — mid-heavy.
    await expect(window.locator('#live-eq-pane .eq-pane-primary .veq-bar.loud')).toHaveAttribute('data-band', 'mid');
    // The two sections are drawn from their own band values → different paths.
    const paths = await window.locator('#live-eq-pane .sb-curve-line').evaluateAll(els => els.map(e => e.getAttribute('d')));
    expect(paths).toHaveLength(2);
    expect(paths[0]).not.toBe(paths[1]);
  });

  test('per-channel labels: workspace inline rename and fallback (#39)', async () => {
    // A running capture keeps the tick-rendered board live-patched rather than
    // resynced to idle placeholders (which carry no device name) on every
    // label-commit re-render.
    await window.locator('#daw-session-record').click();
    await expect(window.locator('#live-indicator .live-txt')).toHaveText('REC');

    // Two backend channels that carry device names → the fallback path.
    const named = [
      { ...LIVE_CHANNELS[0], name: 'USB Audio 1' },
      { ...LIVE_CHANNELS[1], name: 'USB Audio 2' },
    ];
    await sendLiveTick(named);
    const heads = window.locator('#spectrum-body .daw-track-head-name');

    // With no label set, the header falls back to the backend device name.
    await expect(heads.first()).toHaveText('USB Audio 1');

    // Inline-edit the header (contenteditable) → the strip's label is set
    // immediately.
    await renameHeader(window, heads.first(), 'Kick');
    await expect(heads.first()).toHaveText('Kick');

    // Clearing the label falls back to the backend device name again.
    await heads.first().click();
    await window.keyboard.press('ControlOrMeta+A');
    await window.keyboard.press('Delete');
    await window.keyboard.press('Enter');
    await expect(heads.first()).toHaveText('USB Audio 1');

    // Inline-edit the second strip's header.
    await renameHeader(window, heads.nth(1), 'SL Vox');
    await expect(heads.nth(1)).toHaveText('SL Vox');

    // A fresh tick keeps the committed label (patch must not clobber it).
    await sendLiveTick(named);
    await expect(heads.nth(1)).toHaveText('SL Vox');
    await expect(heads.first()).toHaveText('USB Audio 1');

    // Focusing an unlabeled header and blurring without typing must NOT pin the
    // resolved fallback as an explicit label — a later device-name change still
    // flows through.
    await heads.first().click();
    await heads.nth(1).click(); // blur strip 0 by focusing elsewhere
    const renamed = [{ ...named[0], name: 'USB Audio 1 (renamed)' }, named[1]];
    await sendLiveTick(renamed);
    await expect(heads.first()).toHaveText('USB Audio 1 (renamed)');

    // Escape cancels an in-progress inline rename (label stays unset).
    await heads.first().click();
    await window.keyboard.press('ControlOrMeta+A');
    await window.keyboard.type('Discarded');
    await window.keyboard.press('Escape');
    await expect(heads.first()).toHaveText('USB Audio 1 (renamed)');

    // Labels are display-only: the stream.py channel tokens never carry them.
    const clean = [{ ...LIVE_CHANNELS[0], name: 'Ch 1' }, { ...LIVE_CHANNELS[1], name: 'Ch 2' }];
    await sendLiveTick(clean);

    await window.locator('#daw-session-record').click(); // stop
    await expect(window.locator('#daw-session-record')).toBeEnabled();
  });

  test('a new tick updates bars and arc in place', async () => {
    await sendLiveTick(LIVE_CHANNELS);
    // The pane's "Room" section defaults to channel 0 (Vocals).
    const pane = window.locator('#live-eq-pane .eq-pane-primary');
    const midBar = pane.locator('.veq-bar[data-band="mid"]');
    await expect(midBar).toHaveClass(/loud/);
    const before = parseFloat(await midBar.evaluate(el => (el as HTMLElement).style.height));
    const arcLine = pane.locator('.sb-curve-line');
    const arcBefore = await arcLine.getAttribute('d');
    // Mark the SVG node so we can prove the tick patches it rather than
    // rebuilding it (bars/arc keep their nodes → CSS transitions run).
    await pane.locator('.sb-spectrum-curve').evaluate(el => el.setAttribute('data-marker', 'kept'));

    // Vocals goes bass-heavy: the mid bar shrinks and emphasis moves to bass.
    const next = [
      { ...LIVE_CHANNELS[0], bands: { ...LIVE_CHANNELS[0].bands, mid: -40, bass: -8 } },
      LIVE_CHANNELS[1],
    ];
    await sendLiveTick(next);
    await expect(pane.locator('.veq-bar.loud')).toHaveAttribute('data-band', 'bass');
    const after = parseFloat(await midBar.evaluate(el => (el as HTMLElement).style.height));
    expect(after).toBeLessThan(before);
    // Arc re-shaped with the bars, on the same SVG node.
    await expect(arcLine).not.toHaveAttribute('d', arcBefore as string);
    await expect(pane.locator('.sb-spectrum-curve')).toHaveAttribute('data-marker', 'kept');
  });

  test('the Session Record button records a session and offers to reveal the folder (#43, #757)', async () => {
    await electronApp.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('reveal-path');
      ipcMain.handle('reveal-path', (_e, p) => {
        (globalThis as Record<string, unknown>).__revealed = p; return { success: true };
      });
    });
    // Arm all (always visible now, #757) to normalize armed state.
    await window.locator('#live-ws-arm-all').click();
    await window.locator('#daw-session-record').click();
    await expect(window.locator('#live-indicator .live-txt')).toHaveText('REC');

    await window.locator('#daw-session-record').click();
    await expect(window.locator('#daw-session-record')).toBeEnabled();
    // #776: the stop demotes back to a monitor session — LIVE indicator (not
    // REC) and the session offer survive the resume.
    await expect(window.locator('#live-indicator .live-txt')).toHaveText('LIVE');
    // stop-live returns a sessionDir (stubbed) → the session offer appears and
    // "Open folder" reveals that dir via reveal-path.
    await expect(window.locator('#rec-offer')).toBeVisible();
    await expect(window.locator('#rec-offer-text')).toContainText('Session saved');
    await window.locator('#rec-offer-btn').click();
    const revealed = await electronApp.evaluate(() => (globalThis as Record<string, unknown>).__revealed);
    expect(revealed).toBe('/tmp/sound-buddy-20260702-101500');
    await expect(window.locator('#rec-offer')).toBeHidden();
  });

  test('the Session Record button is the sole capture transport, keyboard-driven too (#458, #729, #757)', async () => {
    await electronApp.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('reveal-path');
      ipcMain.handle('reveal-path', (_e, p) => {
        (globalThis as Record<string, unknown>).__revealed = p; return { success: true };
      });
    });
    // #757: no mode toggle to juggle — the arm cluster is always visible and
    // an idle Record press starts monitoring then promotes in place (#458).
    await window.locator('#live-ws-arm-all').click();
    const recordBtn = window.locator('#daw-session-record');
    await expect(recordBtn).toBeEnabled();
    await recordBtn.focus();
    await window.keyboard.press('Enter'); // keyboard parity check
    await expect(window.locator('#live-indicator .live-txt')).toHaveText('REC');
    await expect(recordBtn).toHaveAttribute('aria-pressed', 'true');
    // #777: the pressed/highlighted state stays on while recording.
    await expect(recordBtn).toHaveClass(/daw-session-record--recording/);

    await recordBtn.click(); // stop
    await expect(window.locator('#daw-session-record')).toBeEnabled();
    // #776: the stop demotes back to a monitor session — the LIVE indicator
    // and the session offer stay visible across the resume.
    await expect(window.locator('#live-indicator .live-txt')).toHaveText('LIVE');
    await expect(window.locator('#rec-offer')).toBeVisible();
    await expect(window.locator('#rec-offer-text')).toContainText('Session saved');
  });

  test('Record with nothing armed blocks the Record press with a hint (#43, #757)', async () => {
    await window.locator('#live-ws-disarm-all').click();
    await expect(window.locator('#live-ws-arm-count')).toContainText('0 /');
    await window.locator('#daw-session-record').click();
    // The promote is blocked: hint shown, and the session stays a monitor
    // session (no REC indicator).
    await expect(window.locator('#arm-hint')).toHaveText(NOTHING_ARMED_REASON);
    await expect(window.locator('#live-indicator .live-txt')).toHaveText('LIVE');
    // Re-arm → Record works and the hint clears.
    await window.locator('#live-ws-arm-all').click();
    await window.locator('#daw-session-record').click();
    await expect(window.locator('#live-indicator .live-txt')).toHaveText('REC');
    await expect(window.locator('#arm-hint')).toBeHidden();
    await window.locator('#daw-session-record').click(); // stop
    await expect(window.locator('#daw-session-record')).toBeEnabled();
  });

  test('Record passes only the armed strips as arm tokens (#43)', async () => {
    await electronApp.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('start-live');
      ipcMain.handle('start-live', (_e, opts) => {
        (globalThis as Record<string, unknown>).__start = opts; return { success: true };
      });
    });
    await window.locator('#live-ws-arm-all').click();
    const arms = window.locator('#spectrum-body .daw-track-head-arm');
    const total = await arms.count();
    await arms.first().click(); // disarm strip 0
    await expect(arms.first()).toHaveAttribute('aria-pressed', 'false');

    await window.locator('#daw-session-record').click();
    await expect(window.locator('#live-indicator .live-txt')).toHaveText('REC');
    // The promote's start-live carries the armed subset (the monitor start
    // runs first with mode 'monitor' and no arm tokens; the promote's call
    // wins the last-write __start).
    const opts = (await electronApp.evaluate(
      () => (globalThis as Record<string, unknown>).__start,
    )) as { arm?: string[]; mode?: string };
    expect(opts.mode).toBe('record');
    expect(opts.arm).toBeDefined();
    expect(opts.arm!.length).toBe(total - 1); // exactly one strip disarmed
    await window.locator('#daw-session-record').click(); // stop
    // Restore the plain success stub for any later tests.
    await electronApp.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('start-live');
      ipcMain.handle('start-live', () => ({ success: true }));
    });
  });

  // #1385: regression guard for "Stop silently fails to end an active recording"
  // (#1381 / fixed by #1386 + #1387). Asserts the phase the transport actually
  // renders from, not just the indicator text — the DOM-only assertions in the
  // tests above are what let this class of bug through.
  test('stop during recording ends the take and never leaves the transport recording (#1385)', async () => {
    await window.locator('#live-ws-arm-all').click();
    await window.locator('#daw-session-record').click();
    await expect(window.locator('#live-indicator .live-txt')).toHaveText('REC');
    await expect.poll(async () => (await captureSnapshot(window)).phase).toBe('recording');

    await window.locator('#daw-session-record').click(); // Stop

    // ADR-0014/ADR-0015: a record stop demotes to a monitor session — the take
    // ends (phase leaves 'recording', liveMode returns to 'monitor') while the
    // always-monitoring board stays live and both Stop affordances stay usable.
    await expect(window.locator('#live-indicator .live-txt')).toHaveText('LIVE');
    await expect(window.locator('#daw-session-record')).toBeEnabled();
    await expect.poll(async () => (await captureSnapshot(window)).phase).toBe('monitoring');
    expect((await captureSnapshot(window)).liveMode).toBe('monitor');

    // …and the automation stop ceremony still drives the board genuinely idle.
    await stopCaptureIfRunning(window);
    await expect.poll(async () => (await captureSnapshot(window)).isCapturing).toBe(false);
    expect((await captureSnapshot(window)).phase).toBe('idle');
  });

});
