// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Pure mode-switch decision + the DOM/store apply side (TD-001 slice 6e,
// #703) — ports inline-app.js's .mode-tab click listener (the module-level
// currentMode var, syncSpectrumForMode, syncSingleColumn) into a real ES
// module. ModeTabs.tsx renders the tab buttons and owns each button's
// `active` class reactively (data-mode === appMode); this module owns
// everything else the original click listener's body did.
// liveCaptureStore.appMode (TD-001 slice 6c, #701) stays the single source
// of truth for "current mode" — no new store field (see the plan's rejected
// alternatives for why).

import { getSoundBuddy } from './useElectron';
import { spectrumTransport } from './spectrum-transport';
import { useLiveCaptureStore } from './stores/liveCaptureStore';
import { useRigStore } from './stores/rigStore';
import { useSettingsStore } from './stores/settingsStore';
import { useSpectrumStore } from './stores/spectrumStore';
import { useAnalysisStore } from './stores/analysisStore';
import { useAnalyzeEntryStore } from './stores/analyzeEntryStore';
import { useRecordTakeStore } from './stores/recordTakeStore';
import { useLicensingStore } from './stores/licensingStore';
import { useAnalyzeRecordStore } from './stores/analyzeRecordStore';
import { useSoundcheckStore } from './stores/soundcheckStore';
import { useVirtualSoundcheckStore } from './stores/virtualSoundcheckStore';
import { REQUEST as SOUNDCHECK_REQUEST } from './virtual-soundcheck/view';
import { isProLicensed } from './stores/idealProfilesStore';
import { audioSessionInFlight, proUiGated } from './pro-gate-hold';
import { SPECTRUM_TITLE } from './spectrum-chrome';
import { decideLiveAutoStart } from './live-auto-start';
import { startLiveCapture, runtime } from './LiveControls';
import { captureOptsFromCadence } from './measurement-device-state';
import { clampBootMode, isMixerTabEnabled, isModeFlagEnabled, isRecordTabReachable, isSimpleMode } from './simple-mode';
import { decideAnalyzeHomeAutoListen } from './analyze-entry';
import type { AppSettings } from '../../electron/ipc/api';

export type WorkspaceMode = 'dir' | 'live' | 'console' | 'mixer' | 'soundcheck' | 'record' | 'recent' | 'guide' | 'ringout' | 'reportcard';
export type ModeSwitchRequest = WorkspaceMode | 'analyze' | 'history';

const WORKSPACE_MODES: readonly WorkspaceMode[] = ['dir', 'live', 'console', 'mixer', 'soundcheck', 'record', 'recent', 'guide', 'ringout', 'reportcard'];
const WORKSPACE_MODE_SET = new Set<string>(WORKSPACE_MODES);

export function isWorkspaceMode(mode: string): mode is WorkspaceMode {
  return WORKSPACE_MODE_SET.has(mode);
}

export type ModeSwitchDecision =
  | { type: 'noop' }
  | { type: 'analyzeEntry' }
  | { type: 'redirect'; mode: WorkspaceMode }
  | { type: 'switch'; mode: WorkspaceMode };

// Verbatim port of the special-casing at the top of the old .mode-tab click
// listener (inline-app.js) — pure, no DOM.
// #1485: the Analyze tab always resolves to the entry point — never a direct
// file-chooser — in both Simple and Advanced mode. enterAnalyzeFromTab(), which
// calls analyzeEntryStore.enterAnalyze(), lands on Live from there (#1646).
export function resolveModeSwitch(requestedMode: string, currentMode: string): ModeSwitchDecision {
  if (requestedMode === 'analyze') return { type: 'analyzeEntry' };
  if (requestedMode === 'history') return { type: 'redirect', mode: 'recent' };
  if (requestedMode === currentMode) return { type: 'noop' };
  if (!isWorkspaceMode(requestedMode)) return { type: 'noop' };
  return { type: 'switch', mode: requestedMode };
}

// single-column-state.js stays a classic script — read via a typed window
// cast, matching ReportCardIsland.tsx's getGrading()-style pattern.
interface SingleColumnStateApi {
  isSingleColumn(simpleMode: boolean, mode: string): boolean;
}
function getSingleColumnState(): SingleColumnStateApi {
  return (window as unknown as { singleColumnState: SingleColumnStateApi }).singleColumnState;
}

// The Live tab's meter board + docked EQ pane are React-owned now (TD-001
// slice 6g, #710): LiveCapturePanel renders #live-island from liveCaptureStore's
// discrete state and LiveEqPane owns #live-eq-pane's visibility/width/resize,
// so applySpectrumForMode's live branch no longer calls renderLiveMeters/
// renderLiveWorkspace/renderEqPane/currentEqPaneChannels — the board and pane
// render reactively from appMode, and this branch keeps only the spectrum
// title write.

// Verbatim port of syncSpectrumForMode (inline-app.js) — keeps the spectrum
// panel's title + empty/populated/meters state in sync with the active mode.
export function applySpectrumForMode(mode: string): void {
  const title = document.getElementById('spectrum-title');
  const curAnalysis = () => useAnalysisStore.getState().currentAnalysis;

  if (mode === 'live') {
    if (title) title.textContent = SPECTRUM_TITLE.live;
    // The docked EQ pane's visibility/width live in LiveEqPane's own effect
    // (TD-001 slice 6g, #710) — the pane is always mounted and toggles from
    // appMode, so there is nothing to write here.
  } else if (mode === 'console') {
    if (title) title.textContent = SPECTRUM_TITLE.curve;
    if (!curAnalysis()) useSpectrumStore.getState().setPanelState('empty', 'Select a console to monitor channel state');
    else useSpectrumStore.getState().setPanelState('populated');
  } else if (mode === 'recent') {
    if (title) title.textContent = SPECTRUM_TITLE.curve;
    if (!curAnalysis()) useSpectrumStore.getState().setPanelState('empty', 'Select a recent analysis to load its report card');
    else useSpectrumStore.getState().setPanelState('populated');
  } else if (mode === 'guide') {
    if (title) title.textContent = SPECTRUM_TITLE.curve;
    if (!curAnalysis()) useSpectrumStore.getState().setPanelState('empty', 'Follow the build order, then load a recording to grade it');
    else useSpectrumStore.getState().setPanelState('populated');
  } else if (mode === 'dir') {
    if (title) title.textContent = SPECTRUM_TITLE.curve;
    if (!curAnalysis()) useSpectrumStore.getState().setPanelState('empty', 'Choose a folder to analyze every recording in it');
    else useSpectrumStore.getState().setPanelState('populated');
  } else {
    if (title) title.textContent = SPECTRUM_TITLE.curve;
    if (!curAnalysis()) useSpectrumStore.getState().setPanelState('empty', 'Load a file to see the spectrum');
    else useSpectrumStore.getState().setPanelState('populated');
  }
}

// Fold the workspace to one column for Simple-mode History (backed by the
// Recent workspace). In Advanced mode, the normal multi-panel shell stays.
export function applySingleColumnSync(): void {
  document.body.classList.toggle('single-column', getSingleColumnState().isSingleColumn(
    isSimpleMode(useSettingsStore.getState().settings),
    useLiveCaptureStore.getState().appMode));
}

// #728: on landing on the Live tab, auto-start monitoring using the
// last-used rig's device/channel-config/measurement-source — already
// hydrated onto liveCaptureStore by rigStore's loadRigs()/applyRigById at
// boot. decideLiveAutoStart is the pure gate; this just wires its 'start'
// verdict to the exact startLiveCapture() path the Start Capture button
// uses, so failures (Pro license, mic denied) surface through the same
// existing onCaptureStarted -> spectrum panel error state.
// Exported (#1405) so restoreBootMode can invoke exactly this same decision
// after hydration settles, instead of duplicating the gate-plus-start glue.
// Always logs one 'live-auto-start' console line with the decision (and skip
// reason, if any) — the acceptance criterion for #1405 is that a silent
// no-op at boot is diagnosable from the console, not just from re-reading
// this file's ADR.
export function maybeAutoStartLive(): void {
  const live = useLiveCaptureStore.getState();
  const decision = decideLiveAutoStart({
    isCapturing: live.isCapturing,
    activeRigId: useRigStore.getState().activeRigId,
    deviceHint: live.deviceHint,
    rigApplyNotice: live.rigApplyNotice,
  });
  console.log('live-auto-start', decision);
  if (decision.type !== 'start') return;
  // #776: auto-start is monitoring ONLY (#728/ADR-0008) — a record-mode rig
  // hydrates liveMode='record' (rig-panel.ts applyRigPatch), so normalize back
  // to monitor before starting, exactly as recordCapture does (#757).
  if (live.liveMode !== 'monitor') useLiveCaptureStore.getState().setLiveMode('monitor');
  const opts = captureOptsFromCadence(live.windowSecs, live.meterIntervalMs);
  void startLiveCapture(runtime(), opts.windowSecs, opts.intervalSecs);
}

// #1577: the ADR-0146 amendment's one permitted auto-listen — invoked only
// from restoreBootMode's tail, only while still on the boot-painted Analyze
// home (never from showAnalyzeStage). Calls only listenLive() — never
// enterAnalyze(). Always logs one 'analyze-auto-listen' line with the
// verdict, mirroring maybeAutoStartLive's 'live-auto-start' diagnosability.
// #1646: Analyze defaults to Live with the RTA showing, so the verdict no
// longer depends on a configured device — with none, listenLive() listens on
// the system default input (#1620's in-memory-OR-persisted name is resolved
// inside listenLive itself). It never opens Settings or a dialog.
export function maybeAutoListenAnalyzeHome(): void {
  const live = useLiveCaptureStore.getState();
  const entry = useAnalyzeEntryStore.getState();
  const analysis = useAnalysisStore.getState();
  const decision = decideAnalyzeHomeAutoListen({
    currentMode: live.appMode,
    listening: entry.listening,
    fileResult: analysis.isAnalyzing || analysis.currentAnalysis !== null || analysis.historySummary !== null,
  });
  console.log('analyze-auto-listen', { decision });
  if (decision !== 'startListening') return;
  void entry.listenLive();
}

// Shared workspace teardown for both Analyze landings (ADR-0146 + the #1587
// amendment): showAnalyzeStage() (silent) and enterAnalyzeFromTab() (the
// user-initiated Analyze tab click) both leave the prior workspace through
// this exact sequence, so the two paths cannot drift apart.
function landAnalyzeWorkspace(opts?: { boot?: boolean }): void {
  getSoundBuddy().recordAppEvent('screen.analyze');
  useLiveCaptureStore.getState().setAppMode('analyze');
  if (!opts?.boot) void useSettingsStore.getState().updateSettings({ lastAppMode: 'analyze' });

  document.body.classList.remove('live-active');
  document.body.classList.remove('rc-active');
  document.body.classList.remove('mixer-active');
  document.body.classList.remove('record-active');
  document.body.classList.remove('soundcheck-active');
  document.getElementById('reportcard-view')?.classList.remove('active');
  document.querySelectorAll('.tab-content').forEach((tc) => tc.classList.remove('active'));

  applySpectrumForMode('analyze');
  applySingleColumnSync();
}

// #1510: the non-interactive Analyze-stage opener used by boot's default
// mode, clampBootMode's Simple-mode fallback (via switchMode's redirect
// below and restoreBootMode) and every other route that must land on the
// Analyze results rail without starting a room-mic listen by itself.
// Deliberately never calls exitAnalyze(), enterAnalyze(),
// listenLive() or maybeAutoStartLive() — see the plan's rejected
// alternatives for why enterAnalyze() is unsafe to reuse here.
export function showAnalyzeStage(opts?: { boot?: boolean }): void {
  landAnalyzeWorkspace(opts);
  useAnalyzeEntryStore.getState().showStage();
}

// #1588 (ADR-0146 #1587 amendment): the Analyze tab click's action. Unlike
// showAnalyzeStage() it is user-initiated, so after leaving the prior
// workspace it applies enterAnalyze()'s entry rule (always Live: the
// configured room mic, else the system default input — #1646). Already on Analyze it
// is exactly enterAnalyze() — no re-teardown, no settings write.
export async function enterAnalyzeFromTab(): Promise<void> {
  if (useLiveCaptureStore.getState().appMode !== 'analyze') landAnalyzeWorkspace();
  await useAnalyzeEntryStore.getState().enterAnalyze();
}

// Verbatim port of the .mode-tab click listener's body (inline-app.js) minus
// the tab-active class toggle, which ModeTabs.tsx now owns reactively.
//
// `opts.boot` (#1405) marks App.tsx's synchronous first-paint call, which
// fires before settings have loaded and before inline-app.js's device/rig
// hydration has settled. It is load-bearing in two ways: (1) it skips
// persisting `mode` to settings, so the hardcoded initial 'analyze' default
// (#1510) never clobbers a saved 'live' on disk before restoreBootMode gets
// a chance to read it back; (2) it skips the auto-start call, since
// decideLiveAutoStart would read rigStore's still-empty activeRigId and
// skip with a false 'no-last-used-device'. restoreBootMode is what performs
// the real (non-boot) switch/auto-start once hydration has settled.
export function switchMode(mode: WorkspaceMode, opts?: { boot?: boolean }): void {
  // #1520: the single chokepoint for every programmatic caller (tab clicks,
  // RecentServicesPanel, BuildGuidePanel, LiveSessionOffers, the onboarding
  // demo, restoreBootMode's restored lastAppMode, ...) — a flagged-off mode
  // redirects to the Analyze stage before any workspace side effect below
  // runs. Checked ahead of the Simple-mode reportcard redirect: it is still
  // correct when reportCard is flagged on, and the outcome is identical when
  // it is off.
  if (!isModeFlagEnabled(mode, useSettingsStore.getState().featureFlags)) {
    showAnalyzeStage(opts);
    return;
  }

  // #1843: past the env flag above, Mixer is also gated by the persisted
  // mixerTabEnabled setting (and Simple mode) — same redirect as a
  // flagged-off mode.
  if (mode === 'mixer' && !isMixerTabEnabled(useSettingsStore.getState().settings)) {
    showAnalyzeStage(opts);
    return;
  }

  // ADR-0176: past the flag above, Simple mode hides the Soundcheck tab too.
  if (mode === 'soundcheck' && !soundcheckTabReachable()) {
    showAnalyzeStage(opts);
    return;
  }

  // #1510: Report Card is no longer a visible Simple-mode tab (#1512) and its
  // results now live in Analyze's results rail (#1505) — every request to
  // switch to it while in Simple mode (the hidden tab's own programmatic
  // click, RecentServicesPanel, BuildGuidePanel, LiveSessionOffers, the
  // onboarding demo, and any future caller) redirects here instead, before
  // any of the Report Card side effects below run.
  if (mode === 'reportcard' && isSimpleMode(useSettingsStore.getState().settings)) {
    showAnalyzeStage(opts);
    return;
  }

  // Record: available while the record flag is on or a take is running
  // (isRecordTabAvailable), and not for a Free user, whose tab button is
  // hidden by body.not-pro (app.css). Same redirect as a flagged-off mode.
  if (mode === 'record' && !recordTabReachable()) {
    showAnalyzeStage(opts);
    return;
  }

  const sb = getSoundBuddy();
  // Opt-in crash reporting (#473): the current screen is a safe breadcrumb
  // (a name, never content) a crash payload includes as `route`.
  sb.recordAppEvent(`screen.${mode === 'reportcard' ? 'reportcard' : mode}`);
  // #1487: clicking a workspace tab always leaves the Analyze stage — the
  // Analyze tab itself never reaches switchMode() (resolveModeSwitch's
  // 'analyzeEntry' branch short-circuits before this into enterAnalyzeFromTab()),
  // so every real call here is a navigation away from it. Never touches
  // `listening` (see analyzeEntryStore's analyzeStage doc comment).
  useAnalyzeEntryStore.getState().exitAnalyze(mode);
  // Live replaces the spectrum area with unrelated content — don't leave the
  // analyzed file playing silently in the background with no visible control.
  if (mode === 'live') spectrumTransport.pauseIfPlaying();

  useLiveCaptureStore.getState().setAppMode(mode);
  if (!opts?.boot) void useSettingsStore.getState().updateSettings({ lastAppMode: mode });

  // #727: the Live tab's #tab-live node relocated out of #source-panel into
  // #spectrum-panel, leaving #source-panel with nothing to show while Live
  // is active — collapse it via this class the same way rc-active already
  // does for the Report Card tab.
  document.body.classList.toggle('live-active', mode === 'live');
  document.body.classList.toggle('mixer-active', mode === 'mixer');
  document.body.classList.toggle('record-active', mode === 'record');
  document.body.classList.toggle('soundcheck-active', mode === 'soundcheck');

  if (mode === 'live' && !opts?.boot) maybeAutoStartLive();
  // Decision K: the track monitor starts lazily on Record tab entry
  // (idempotent). Leaving the tab never stops it, and a tab switch makes no
  // other record IPC: no stop, no disarm, no stopRecordMonitor.
  if (mode === 'record' && !opts?.boot) void useRecordTakeStore.getState().ensureMonitor();

  if (mode === 'reportcard') {
    document.body.classList.add('rc-active');
    document.getElementById('reportcard-view')?.classList.add('active');
    applySpectrumForMode('reportcard');
  } else {
    document.body.classList.remove('rc-active');
    document.getElementById('reportcard-view')?.classList.remove('active');
    document.querySelectorAll('.tab-content').forEach((tc) => tc.classList.remove('active'));
    document.getElementById(`tab-${mode}`)?.classList.add('active');
    applySpectrumForMode(mode);
  }
  applySingleColumnSync();
}

// #1843: turning the Mixer tab setting off (or switching to Simple mode)
// while Mixer is the active workspace would leave a hidden tab on screen.
// Land on the Analyze stage instead. Returns the unsubscribe.
export function installMixerTabGuard(): () => void {
  return useSettingsStore.subscribe((state) => {
    if (useLiveCaptureStore.getState().appMode === 'mixer' && !isMixerTabEnabled(state.settings)) showAnalyzeStage();
  });
}

function soundcheckTabReachable(): boolean {
  const { settings, featureFlags } = useSettingsStore.getState();
  return isModeFlagEnabled('soundcheck', featureFlags) && !isSimpleMode(settings);
}

// ADR-0176: the flag turning off (or Simple mode turning on) hides the
// Soundcheck tab, and its Stop and Lock buttons with it. A session nobody can
// see must not go on, so stop it, and leave the tab if it is open. An ordinary
// tab switch keeps the session. Returns the unsubscribe.
export function installSoundcheckTabGuard(): () => void {
  let reachable = soundcheckTabReachable();
  return useSettingsStore.subscribe(() => {
    const now = soundcheckTabReachable();
    const lost = reachable && !now;
    reachable = now;
    if (!lost) return;
    // Skip the stop only when main said no session is open and no start is in
    // flight. A null state is unread (a window reload clears it), so it stops too.
    const { session, pending, stopSession } = useVirtualSoundcheckStore.getState();
    const knownIdle = session !== null && session.sessionId === null && !pending.includes(SOUNDCHECK_REQUEST.start);
    if (!knownIdle) void stopSession();
    if (useLiveCaptureStore.getState().appMode === 'soundcheck') showAnalyzeStage();
  });
}

// Whether the Record tab can be shown right now. The Pro half mirrors
// LicenseChrome's body.not-pro rule exactly (proUiGated over the same session
// signals), read from the stores rather than the body class so it is current
// inside a store subscription, before LicenseChrome's effect toggles the class.
function recordTabReachable(): boolean {
  const live = useLiveCaptureStore.getState();
  const take = useRecordTakeStore.getState();
  const licenseStatus = useLicensingStore.getState().licenseStatus;
  const inFlight = audioSessionInFlight({
    liveCapturing: live.isCapturing,
    liveStopping: live.stopping,
    liveMode: live.liveMode,
    recordTakePhase: take.phase,
    analyzeRecordPhase: useAnalyzeRecordStore.getState().phase,
    takePlayback: take.playback,
    hear: take.hear,
    armedInputs: take.armed.length,
    soundcheckPlaying: useSoundcheckStore.getState().playing,
  });
  return isRecordTabReachable({
    flags: useSettingsStore.getState().featureFlags,
    takePhase: take.phase,
    licenseKnown: licenseStatus !== null,
    proGated: proUiGated(isProLicensed(licenseStatus), inFlight),
  });
}

// Decision C: the Record tab can become unavailable under the user (the
// Multitrack recording setting turned off with no take running, or the
// license check reporting Free). On that transition the track monitor is
// suspended (its restart would be refused with the flag off, and nothing
// could reach its Hear control), and if Record is the active workspace the
// user lands on the Analyze stage instead of a hidden tab. Subscribes to
// every store the availability reads; the check is cheap, so meter-rate
// notifications are fine. Returns the unsubscribe.
export function installRecordTabGuard(): () => void {
  let reachable = recordTabReachable();
  const check = () => {
    const now = recordTabReachable();
    const lost = reachable && !now;
    reachable = now;
    if (lost) void useRecordTakeStore.getState().suspendMonitor();
    if (!now && useLiveCaptureStore.getState().appMode === 'record') showAnalyzeStage();
  };
  const unsubscribes = [
    useSettingsStore.subscribe(check),
    useRecordTakeStore.subscribe(check),
    useLicensingStore.subscribe(check),
    useLiveCaptureStore.subscribe(check),
    useAnalyzeRecordStore.subscribe(check),
    useSoundcheckStore.subscribe(check),
  ];
  return () => unsubscribes.forEach((unsubscribe) => unsubscribe());
}

export interface RecordHydration {
  // Settles after the first attempt (hydrate, and the monitor if on Record).
  ready: Promise<void>;
  stop(): void;
}

// Decision K: restore saved record rigs and the active track list once,
// after window.rendererHydration settles and while the record flag is on. If
// the flag is off then, it hydrates the first time the flag turns on (the
// Settings toggle). If the user is already on the Record tab (a restored
// lastAppMode), the monitor starts once the tracks are back.
export function installRecordHydration(hydration: Promise<unknown>): RecordHydration {
  let done = false;
  let stopped = false;
  let unsubscribe: (() => void) | null = null;
  const run = async (): Promise<void> => {
    if (done || stopped || !useSettingsStore.getState().featureFlags.record) return;
    done = true;
    unsubscribe?.();
    try {
      await useRecordTakeStore.getState().hydrate();
    } catch (err) {
      console.warn('record-hydrate', { code: (err as { code?: unknown })?.code ?? (err as Error)?.name });
      return;
    }
    if (useLiveCaptureStore.getState().appMode === 'record') void useRecordTakeStore.getState().ensureMonitor();
  };
  const ready = hydration.then(async () => {
    if (stopped) return;
    unsubscribe = useSettingsStore.subscribe(() => { void run(); });
    await run();
  });
  return {
    ready,
    stop: () => {
      stopped = true;
      unsubscribe?.();
    },
  };
}

// #1508: the one programmatic path to Report Card that does not click the
// peer .mode-tab button (which #1507 removed from Advanced). Same
// resolve -> switch sequence as a tab click, so it is a noop while already
// on Report Card, and Simple mode still redirects to the Analyze stage
// inside switchMode (#1510 / ADR-0146).
export function openReportCard(): void {
  const decision = resolveModeSwitch('reportcard', useLiveCaptureStore.getState().appMode);
  if (decision.type === 'switch') switchMode(decision.mode);
}

// #1510: App.tsx's synchronous first-paint dispatch. liveCaptureStore's
// initial appMode can now be 'analyze', which is not a WorkspaceMode, so the
// old `if (isWorkspaceMode(initialMode)) switchMode(initialMode, { boot: true })`
// silently no-op'd on it — this makes the 'analyze' initial value actually
// paint the stage. Unknown values (should not occur) are a no-op, matching
// the prior behavior.
export function applyInitialMode(mode: string): void {
  if (mode === 'analyze') showAnalyzeStage({ boot: true });
  else if (isWorkspaceMode(mode)) switchMode(mode, { boot: true });
}

export interface RestoreBootModeDeps {
  // window.rendererHydration (inline-app.js) — settles once settings AND
  // devices-then-rigs have both loaded (or failed). Awaiting it, rather than
  // e.g. polling activeRigId, is what makes this run exactly once per boot.
  hydration: Promise<unknown>;
  getLastAppMode: () => string | null | undefined;
  getCurrentMode: () => string;
  getSettings: () => AppSettings | null;
}

// #1405: the second half of the boot sequence, paired with App.tsx's
// synchronous `applyInitialMode(initialMode)`. That first call paints the
// hardcoded default (Analyze, #1510) immediately so first paint never blocks
// on IPC; this restores the user's actual last-active mode (or, if it was
// already Live, runs the auto-start decision; or, if it was already Analyze,
// runs the #1577 auto-listen decision) once hydration has settled — never
// more than one of these, and never before hydration, so decideLiveAutoStart
// and decideAnalyzeHomeAutoListen always see the real post-hydration
// rigStore/deviceHint/secondaryMeasurement state.
export async function restoreBootMode(deps: RestoreBootModeDeps): Promise<void> {
  const bootMode = deps.getCurrentMode();
  await deps.hydration;
  // #1507: hydration (real settings + device/rig IPC) can take long enough
  // for the user to have already navigated away from the boot default — e.g.
  // clicking straight into Report Card from Recent/Build Guide/Live/onboarding.
  // Advanced now clamps a persisted 'reportcard' to 'analyze' same as Simple,
  // so without this guard a late hydration would yank that real navigation
  // back to Analyze. Only apply the restore while still sitting on the exact
  // mode painted at boot.
  if (deps.getCurrentMode() !== bootMode) return;
  const lastMode = deps.getLastAppMode();
  const currentMode = deps.getCurrentMode();
  const restoredMode = lastMode ? clampBootMode(lastMode, deps.getSettings()) : lastMode;
  // #1510: a restored 'analyze' (e.g. a Simple-mode 'reportcard' clamped by
  // clampBootMode) is not a WorkspaceMode, so it needs its own branch here,
  // ahead of the workspace-mode one below.
  if (restoredMode === 'analyze' && currentMode !== 'analyze') {
    showAnalyzeStage();
    return;
  }
  if (restoredMode && isWorkspaceMode(restoredMode) && restoredMode !== currentMode) {
    switchMode(restoredMode);
    return;
  }
  if (currentMode === 'live') maybeAutoStartLive();
  else if (currentMode === 'analyze') maybeAutoListenAnalyzeHome();
}
