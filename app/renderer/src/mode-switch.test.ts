// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
// #1579: call-through spy so the silent-redirect tests can assert the
// auto-listen decision helper is never consulted outside restoreBootMode's
// post-hydration tail. Every other export (and the helper's real behavior)
// is untouched.
vi.mock('./analyze-entry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./analyze-entry')>();
  return { ...actual, decideAnalyzeHomeAutoListen: vi.fn(actual.decideAnalyzeHomeAutoListen) };
});
import {
  resolveModeSwitch,
  isWorkspaceMode,
  switchMode,
  openReportCard,
  showAnalyzeStage,
  enterAnalyzeFromTab,
  applyInitialMode,
  applySpectrumForMode,
  applySingleColumnSync,
  maybeAutoStartLive,
  maybeAutoListenAnalyzeHome,
  restoreBootMode,
  installMixerTabGuard,
  installSoundcheckTabGuard,
  installRecordTabGuard,
  installRecordHydration,
} from './mode-switch';
import { useRecordTakeStore } from './stores/recordTakeStore';
import { useLicensingStore } from './stores/licensingStore';
import { analyzeLiveEqView } from './analyze-live-eq';
import { decideAnalyzeHomeAutoListen, analyzeModeOf } from './analyze-entry';
import { useLiveCaptureStore } from './stores/liveCaptureStore';
import { useRigStore } from './stores/rigStore';
import { useSettingsStore } from './stores/settingsStore';
import { useSpectrumStore } from './stores/spectrumStore';
import { useAnalysisStore } from './stores/analysisStore';
import { useAnalyzeEntryStore } from './stores/analyzeEntryStore';
import { spectrumTransport } from './spectrum-transport';
import { createMockSoundBuddy } from './mock-sound-buddy';
import { ALL_TAB_MODES } from './simple-mode';
import { loadHistoryEntry } from './RecentServicesPanel';
import { createOnboardingStore, type OnboardingApi } from './stores/onboardingStore';
import type { AppSettings, AnalysisSummary } from '../../electron/ipc/api';
import { ALL_FEATURE_FLAGS_OFF, resolveFeatureFlags } from '../../electron/feature-flags';
import { SOUNDCHECK_TAB_ISLAND_ID } from '../../electron/ipc/virtual-soundcheck-contract';
import { useVirtualSoundcheckStore } from './stores/virtualSoundcheckStore';
import { REQUEST } from './virtual-soundcheck/view';
import type { EqPaneRoomOverride, LiveMeterChannel } from './live-capture-panel';
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const ALL_FEATURE_FLAGS_ON = resolveFeatureFlags({ SOUND_BUDDY_FEATURES: 'all' });

// #1620: mirrors analyze-live-eq.test.ts's OVERRIDE fixture, for the
// cold-boot auto-listen test that asserts a 'room' view once active.
const OVERRIDE_CHANNEL: LiveMeterChannel = {
  name: 'Room', rms: -30, peak: -12, clipping: false, centroid: 1000,
  bands: { sub_bass: -40, bass: -34, low_mid: -28, mid: -24, high_mid: -32, presence: -44, brilliance: -60 },
};
const OVERRIDE: EqPaneRoomOverride = { ch: OVERRIDE_CHANNEL, label: 'UMIK-1' };

// #1619: loadHistoryEntry's clear path calls resetLapCoaching (store-owned
// coaching state, TD-001 slice 6g #710) — the classic script it reads off
// window, same require as RecentServicesPanel.test.ts.
const liveAdjustmentsState = require('../live-adjustments-state.js');

function makeClassList() {
  const classes = new Set<string>();
  return {
    add: (c: string) => { classes.add(c); },
    remove: (c: string) => { classes.delete(c); },
    toggle: (c: string, force?: boolean) => {
      const on = force === undefined ? !classes.has(c) : force;
      if (on) classes.add(c); else classes.delete(c);
      return on;
    },
    contains: (c: string) => classes.has(c),
  };
}

function makeFakeElement() {
  return { style: {} as Record<string, string>, textContent: '', classList: makeClassList() };
}

type FakeElement = ReturnType<typeof makeFakeElement>;

let elements: Record<string, FakeElement>;
let tabContentEls: FakeElement[];
let bodyClassList: ReturnType<typeof makeClassList>;
let isSingleColumn: ReturnType<typeof vi.fn>;
let mock: ReturnType<typeof createMockSoundBuddy>;

// zustand's `set` copies the current state's own properties (including a
// vi.spyOn-replaced startCapture) forward into every later state object, so
// vi.restoreAllMocks() — which only restores the exact object it was spied
// on — can't undo a mock once a later setState call has propagated it past
// that snapshot. Force it back to the pristine action after every test
// instead of relying on restoreAllMocks for this one store method.
const REAL_START_CAPTURE = useLiveCaptureStore.getState().startCapture;
// Same zustand set-forwarding gotcha as REAL_START_CAPTURE above, for #1577's
// secondary-measurement auto-listen tests.
const REAL_START_SECONDARY_MEASUREMENT = useLiveCaptureStore.getState().startSecondaryMeasurement;
// Same gotcha, for #1619's onboarding redirect tests, which stub startAnalysis.
const REAL_START_ANALYSIS = useAnalysisStore.getState().startAnalysis;

beforeEach(() => {
  elements = {
    'spectrum-title': makeFakeElement(),
    'reportcard-view': makeFakeElement(),
    'tab-live': makeFakeElement(),
    'tab-console': makeFakeElement(),
    'tab-mixer': makeFakeElement(),
    'tab-record': makeFakeElement(),
    [SOUNDCHECK_TAB_ISLAND_ID]: makeFakeElement(),
    'tab-recent': makeFakeElement(),
  };
  tabContentEls = [makeFakeElement(), makeFakeElement()];
  bodyClassList = makeClassList();
  isSingleColumn = vi.fn(() => false);
  mock = createMockSoundBuddy();
  // #1520: this file's tests exercise real workspace switches, so default to
  // every flag on here — the dedicated 'feature-flag gate' describe block
  // below overrides this per-test to exercise the off/on redirect itself.
  useSettingsStore.setState({ featureFlags: ALL_FEATURE_FLAGS_ON });

  (globalThis as { document?: unknown }).document = {
    getElementById: (id: string) => elements[id] ?? null,
    querySelectorAll: (sel: string) => (sel === '.tab-content' ? tabContentEls : []),
    body: { classList: bodyClassList },
  };
  (globalThis as { window?: unknown }).window = {
    soundBuddy: mock.api,
    singleColumnState: { isSingleColumn },
    liveCaptureRuntime: {
      beforeStartCapture: () => ({ ok: true }),
      onCaptureStarting: vi.fn(),
      onCaptureStarted: vi.fn(),
    },
    // #1619: loadHistoryEntry's clear path calls resetLapCoaching, which
    // reads this classic-script global (same require as RecentServicesPanel.test.ts).
    liveAdjustmentsState,
  };
});

afterEach(() => {
  delete (globalThis as { document?: unknown }).document;
  delete (globalThis as { window?: unknown }).window;
  vi.restoreAllMocks();
  useLiveCaptureStore.setState({
    appMode: 'reportcard', isCapturing: false, liveMode: 'monitor', deviceHint: null, rigApplyNotice: null,
    startCapture: REAL_START_CAPTURE, startSecondaryMeasurement: REAL_START_SECONDARY_MEASUREMENT,
    secondaryMeasurement: { status: 'off', deviceName: '' },
  });
  useRigStore.setState({ activeRigId: null });
  useSettingsStore.setState({ settings: null, settingsError: null, featureFlags: ALL_FEATURE_FLAGS_OFF });
  useAnalysisStore.setState({
    currentAnalysis: null, isAnalyzing: false, startAnalysis: REAL_START_ANALYSIS, historySummary: null,
    selectedFilePath: null, prevSummary: null,
  });
  useAnalyzeEntryStore.setState({ analyzeStage: false, listening: false });
});

function settings(overrides: Partial<AppSettings> = {}): AppSettings {
  return {
    idealProfile: '', customIdealProfiles: [], storageDir: '', rigs: [], activeRigId: null,
    usageSignalEnabled: false, channelLabels: {}, channelGroups: {}, inputInstrumentProfiles: {},
    crashReportingEnabled: false, liveAdjustmentsEnabled: false, vocalAutoEqEnabled: false, vocalAutoEqConsoleWriteEnabled: false, virtualSoundcheckApplyEnabled: false, vocalProfiles: [], advancedFeaturesEnabled: true, lineCheckCalibrationEnabled: false, shareChurchName: '', weeklyReminderEnabled: false,
    weeklyReminderServiceDay: 0, liveEqPaneWidth: 360,
    measurementDeviceName: '', gradingProfile: 'casual', gradingRubric: {}, consoleNetworkConsentGranted: false,
    soundcheckBuses: [],
    splCalibrationOffsetDb: null, mixerAttentionCap: 3, mixerCloudAssistEnabled: false, mixerLocalAssistEnabled: false, mixerCloudAssistBinaryPath: '', mixerLocalAssistEndpoint: '', mixerLocalAssistModel: '',
    mixerTabEnabled: true,
    multitrackRecordEnabled: false,
    featureFlagOverrides: {},
    recordRigs: [],
    recordTracks: { tracks: [], rigId: null },
    lastAppMode: '',
    ...overrides,
  };
}

describe('resolveModeSwitch', () => {
  it.each(['dir', 'live', 'console', 'mixer', 'soundcheck', 'record', 'recent', 'guide', 'ringout', 'reportcard'])('%s is a supported workspace mode', (mode) => {
    expect(isWorkspaceMode(mode)).toBe(true);
  });

  it('rejects an unsupported workspace mode', () => {
    expect(isWorkspaceMode('retired-mode')).toBe(false);
  });

  // #1485: the Analyze tab always resolves to the entry point, regardless of
  // the current workspace mode or whether 'analyze' is itself "current" —
  // analyze is not a workspace mode, so the noop same-mode rule must not
  // swallow it.
  it('opens the Analyze entry point from the Report Card workspace', () => {
    expect(resolveModeSwitch('analyze', 'reportcard')).toEqual({ type: 'analyzeEntry' });
  });

  it('opens the Analyze entry point even when "analyze" is already the current mode', () => {
    expect(resolveModeSwitch('analyze', 'analyze')).toEqual({ type: 'analyzeEntry' });
  });

  it('opens the Analyze entry point from the Session (live) workspace', () => {
    expect(resolveModeSwitch('analyze', 'live')).toEqual({ type: 'analyzeEntry' });
  });

  it('never returns a chooseFile decision for any input', () => {
    for (const mode of ALL_TAB_MODES) {
      const decision = resolveModeSwitch(mode, 'reportcard');
      expect(decision.type as string).not.toBe('chooseFile');
    }
  });

  it('redirects "history" to "recent"', () => {
    expect(resolveModeSwitch('history', 'reportcard')).toEqual({ type: 'redirect', mode: 'recent' });
  });

  it('no-ops when the requested mode is already current', () => {
    expect(resolveModeSwitch('live', 'live')).toEqual({ type: 'noop' });
  });

  it('switches to a supported workspace mode', () => {
    expect(resolveModeSwitch('live', 'reportcard')).toEqual({ type: 'switch', mode: 'live' });
  });

  it('no-ops for an unknown request', () => {
    expect(resolveModeSwitch('retired-mode', 'reportcard')).toEqual({ type: 'noop' });
  });
});

describe('applySpectrumForMode', () => {
  it('live: writes the live title only — the board/EQ pane render reactively from appMode (#710)', () => {
    useSettingsStore.setState({ settings: settings({ liveEqPaneWidth: 400 }) });
    applySpectrumForMode('live');
    expect(elements['spectrum-title'].textContent).toBe('Spectrum · Live EQ');
  });

  it.each(['recent', 'guide', 'dir', 'console'] as const)('%s: shows a tailored empty state with no analysis', (mode) => {
    applySpectrumForMode(mode);
    expect(useSpectrumStore.getState().panelState).toBe('empty');
  });

  it.each(['recent', 'guide', 'dir', 'console'] as const)('%s: shows populated once an analysis exists', (mode) => {
    useAnalysisStore.setState({ currentAnalysis: { sox: {}, spectrum: {}, ffprobe: { format: {} } } as never });
    applySpectrumForMode(mode);
    expect(useSpectrumStore.getState().panelState).toBe('populated');
  });

  it('falls back to the generic curve empty state for any other mode', () => {
    applySpectrumForMode('reportcard');
    expect(elements['spectrum-title'].textContent).toBe('Spectrum · Curve');
    expect(useSpectrumStore.getState().panelState).toBe('empty');
    expect(useSpectrumStore.getState().panelText).toBe('Load a file to see the spectrum');
  });

  it('falls back to populated for any other mode once an analysis exists', () => {
    useAnalysisStore.setState({ currentAnalysis: { sox: {}, spectrum: {}, ffprobe: { format: {} } } as never });
    applySpectrumForMode('reportcard');
    expect(useSpectrumStore.getState().panelState).toBe('populated');
  });
});

describe('applySingleColumnSync', () => {
  it('reads Simple mode and current mode through to singleColumnState', () => {
    useSettingsStore.setState({ settings: settings({ advancedFeaturesEnabled: false }) });
    useLiveCaptureStore.setState({ appMode: 'recent' });
    isSingleColumn.mockReturnValue(true);

    applySingleColumnSync();

    expect(isSingleColumn).toHaveBeenCalledWith(true, 'recent');
    expect(bodyClassList.contains('single-column')).toBe(true);
  });

  it('removes single-column when not applicable', () => {
    bodyClassList.add('single-column');
    isSingleColumn.mockReturnValue(false);

    applySingleColumnSync();

    expect(bodyClassList.contains('single-column')).toBe(false);
  });
});

describe('switchMode', () => {
  it('records a screen breadcrumb named after the mode', () => {
    const spy = vi.spyOn(mock.api, 'recordAppEvent');
    switchMode('recent');
    expect(spy).toHaveBeenCalledWith('screen.recent');
  });

  it('records "screen.reportcard" for the report card', () => {
    const spy = vi.spyOn(mock.api, 'recordAppEvent');
    switchMode('reportcard');
    expect(spy).toHaveBeenCalledWith('screen.reportcard');
  });

  it('pauses spectrum playback when entering live', () => {
    const spy = vi.spyOn(spectrumTransport, 'pauseIfPlaying');
    switchMode('live');
    expect(spy).toHaveBeenCalled();
  });

  it('does not pause playback for other modes', () => {
    const spy = vi.spyOn(spectrumTransport, 'pauseIfPlaying');
    switchMode('recent');
    expect(spy).not.toHaveBeenCalled();
  });

  it('writes the new mode onto liveCaptureStore.appMode', () => {
    switchMode('guide');
    expect(useLiveCaptureStore.getState().appMode).toBe('guide');
  });

  it('report card: adds rc-active/active and skips the tab-content sweep', () => {
    switchMode('reportcard');
    expect(bodyClassList.contains('rc-active')).toBe(true);
    expect(elements['reportcard-view'].classList.contains('active')).toBe(true);
    expect(elements['spectrum-title'].textContent).toBe('Spectrum · Curve');
  });

  it('other modes: clears rc-active/reportcard-view, sweeps tab-content, activates the target tab', () => {
    bodyClassList.add('rc-active');
    elements['reportcard-view'].classList.add('active');
    tabContentEls.forEach((el) => el.classList.add('active'));

    switchMode('live');

    expect(bodyClassList.contains('rc-active')).toBe(false);
    expect(elements['reportcard-view'].classList.contains('active')).toBe(false);
    tabContentEls.forEach((el) => expect(el.classList.contains('active')).toBe(false));
    expect(elements['tab-live'].classList.contains('active')).toBe(true);
  });

  it('re-syncs the single-column layout after every switch', () => {
    isSingleColumn.mockReturnValue(true);
    switchMode('recent');
    expect(bodyClassList.contains('single-column')).toBe(true);
  });

  // #727: #tab-live relocated out of #source-panel into #spectrum-panel;
  // app.css's `body.live-active #source-panel { display:none; }` (mirroring
  // the existing rc-active rule) collapses the now-empty left column
  // whenever the Live tab is the active mode.
  it('adds live-active to body when switching to live', () => {
    switchMode('live');
    expect(bodyClassList.contains('live-active')).toBe(true);
  });

  it('removes live-active when switching away from live', () => {
    switchMode('live');
    switchMode('recent');
    expect(bodyClassList.contains('live-active')).toBe(false);
  });

  // #728: entering the Live tab with a last-used (active) rig auto-starts
  // board monitoring, the same startCapture path the Start Capture button
  // uses — no manual click required.
  it('auto-starts monitoring when entering live with an active rig', () => {
    useRigStore.setState({ activeRigId: 'rig-1' });
    const startCapture = vi.spyOn(useLiveCaptureStore.getState(), 'startCapture')
      .mockResolvedValue(undefined);

    switchMode('live');

    expect(startCapture).toHaveBeenCalledTimes(1);
  });

  it('does not auto-start when no rig is active', () => {
    const startCapture = vi.spyOn(useLiveCaptureStore.getState(), 'startCapture')
      .mockResolvedValue(undefined);

    switchMode('live');

    expect(startCapture).not.toHaveBeenCalled();
  });

  it('does not auto-start a second time when already capturing', () => {
    useRigStore.setState({ activeRigId: 'rig-1' });
    useLiveCaptureStore.setState({ isCapturing: true });
    const startCapture = vi.spyOn(useLiveCaptureStore.getState(), 'startCapture')
      .mockResolvedValue(undefined);

    switchMode('live');

    expect(startCapture).not.toHaveBeenCalled();
  });

  // #776: a record-mode last-used rig hydrates liveMode='record' (rig-panel.ts's
  // applyRigPatch keeps the rig's saved record intent), but auto-start is
  // monitoring ONLY (#728/ADR-0008) — the start-live payload mode is derived
  // from the store field, so normalizing it first guarantees the auto-start can
  // never begin a record session.
  it('auto-start normalizes a record-mode rig to monitor before starting, never recording (#776)', () => {
    useRigStore.setState({ activeRigId: 'rig-1' });
    useLiveCaptureStore.setState({ liveMode: 'record' });
    const startCapture = vi.spyOn(useLiveCaptureStore.getState(), 'startCapture')
      .mockResolvedValue(undefined);

    switchMode('live');

    expect(useLiveCaptureStore.getState().liveMode).toBe('monitor');
    expect(startCapture).toHaveBeenCalledTimes(1);
  });

  it('does not auto-start when the device hint is an error', () => {
    useRigStore.setState({ activeRigId: 'rig-1' });
    useLiveCaptureStore.setState({ deviceHint: { text: 'blocked', isError: true } });
    const startCapture = vi.spyOn(useLiveCaptureStore.getState(), 'startCapture')
      .mockResolvedValue(undefined);

    switchMode('live');

    expect(startCapture).not.toHaveBeenCalled();
  });

  it('does not auto-start when switching to a mode other than live', () => {
    useRigStore.setState({ activeRigId: 'rig-1' });
    const startCapture = vi.spyOn(useLiveCaptureStore.getState(), 'startCapture')
      .mockResolvedValue(undefined);

    switchMode('recent');

    expect(startCapture).not.toHaveBeenCalled();
  });

  // Regression (PR #740 CI, round 1): the active rig's named device no
  // longer being enumerated must block auto-start even though deviceHint
  // itself is fine (other devices exist, no permission error) — mirrors
  // tests/rigs.spec.ts's "loading a rig whose device is absent shows a
  // fallback and does not auto-start". rigStore.applyRigById is what sets
  // rigApplyNotice from rig-panel.ts's reconciliation; this test exercises
  // the auto-start gate's read side directly.
  it('does not auto-start when the just-applied rig left a rigApplyNotice (device not found)', () => {
    useRigStore.setState({ activeRigId: 'rig-1' });
    useLiveCaptureStore.setState({ rigApplyNotice: 'Rig device "Scarlett 18i20" not found — select a device.' });
    const startCapture = vi.spyOn(useLiveCaptureStore.getState(), 'startCapture')
      .mockResolvedValue(undefined);

    switchMode('live');

    expect(startCapture).not.toHaveBeenCalled();
  });

  // Regression (PR #740 CI, round 2): a rig applying successfully but needing
  // its channels clamped ALSO produces a rigApplyNotice (rig-panel.ts's
  // applyRigPatch returns the same notice field for both cases) — this must
  // block auto-start too, otherwise inline-app.js's reactive #live-status
  // renderer (driven by isCapturing/meterRate) overwrites the clamp notice
  // with "Monitoring…" before anyone can see it. Mirrors tests/rigs.spec.ts's
  // "loading a rig with out-of-range channels clamps them without throwing".
  it('does not auto-start when the just-applied rig left a rigApplyNotice (channels clamped)', () => {
    useRigStore.setState({ activeRigId: 'rig-1' });
    useLiveCaptureStore.setState({ rigApplyNotice: 'Some rig channels were out of range for this device and were clamped.' });
    const startCapture = vi.spyOn(useLiveCaptureStore.getState(), 'startCapture')
      .mockResolvedValue(undefined);

    switchMode('live');

    expect(startCapture).not.toHaveBeenCalled();
  });

  it('auto-starts when the active rig applied with no notice', () => {
    useRigStore.setState({ activeRigId: 'rig-1' });
    useLiveCaptureStore.setState({ rigApplyNotice: null });
    const startCapture = vi.spyOn(useLiveCaptureStore.getState(), 'startCapture')
      .mockResolvedValue(undefined);

    switchMode('live');

    expect(startCapture).toHaveBeenCalledTimes(1);
  });

  // #1405: a real (non-boot) switch is what makes the mode survive a relaunch.
  it('persists the new mode to settings on a real switch', () => {
    const spy = vi.spyOn(mock.api, 'updateSettings');
    switchMode('live');
    expect(spy).toHaveBeenCalledWith({ lastAppMode: 'live' });
  });

  // #1405: App.tsx's synchronous first-paint call passes { boot: true } — it
  // fires before settings have loaded, so persisting here would clobber a
  // saved 'live' with the hardcoded initial 'reportcard' default every launch.
  it('boot: true does not persist the mode', () => {
    const spy = vi.spyOn(mock.api, 'updateSettings');
    switchMode('reportcard', { boot: true });
    expect(spy).not.toHaveBeenCalled();
  });

  // #1405: the boot call fires before device/rig hydration settles, so
  // auto-starting here would race decideLiveAutoStart against an empty
  // rigStore and skip with a false 'no-last-used-device'. restoreBootMode
  // performs the real auto-start after hydration.
  it('boot: true does not auto-start even with an active rig', () => {
    useRigStore.setState({ activeRigId: 'rig-1' });
    const startCapture = vi.spyOn(useLiveCaptureStore.getState(), 'startCapture')
      .mockResolvedValue(undefined);

    switchMode('live', { boot: true });

    expect(startCapture).not.toHaveBeenCalled();
  });

  it('boot: true still applies the mode and DOM side effects', () => {
    switchMode('live', { boot: true });
    expect(useLiveCaptureStore.getState().appMode).toBe('live');
    expect(bodyClassList.contains('live-active')).toBe(true);
  });

  // #1487: clicking any workspace tab is always a navigation away from
  // Analyze (the Analyze tab itself never reaches switchMode — see
  // resolveModeSwitch's 'analyzeEntry' branch), so every switch closes the
  // Analyze results stage.
  it('clears the Analyze stage flag on every switch', () => {
    useAnalyzeEntryStore.setState({ analyzeStage: true });

    switchMode('recent');

    expect(useAnalyzeEntryStore.getState().analyzeStage).toBe(false);
  });

  // A board channel listen is handed to Session only when Session is where
  // the user is going, so exitAnalyze needs the destination.
  it('tells exitAnalyze which workspace it is leaving for', () => {
    const exitSpy = vi.spyOn(useAnalyzeEntryStore.getState(), 'exitAnalyze');

    switchMode('recent');

    expect(exitSpy).toHaveBeenCalledWith('recent');
    exitSpy.mockRestore();
  });

  it('clears the Analyze stage flag even on a boot switch', () => {
    useAnalyzeEntryStore.setState({ analyzeStage: true });

    switchMode('reportcard', { boot: true });

    expect(useAnalyzeEntryStore.getState().analyzeStage).toBe(false);
  });

  // #1510: Report Card is hidden in Simple mode (#1512); its results now live
  // in Analyze's results rail (#1505), so every switchMode('reportcard') call
  // while in Simple mode must redirect to the Analyze stage instead.
  describe('reportcard redirect in Simple mode (#1510)', () => {
    it('redirects to the Analyze stage instead of switching to Report Card', () => {
      useSettingsStore.setState({ settings: settings({ advancedFeaturesEnabled: false }) });

      switchMode('reportcard');

      expect(useLiveCaptureStore.getState().appMode).toBe('analyze');
      expect(bodyClassList.contains('rc-active')).toBe(false);
      expect(elements['reportcard-view'].classList.contains('active')).toBe(false);
      expect(useAnalyzeEntryStore.getState().analyzeStage).toBe(true);
    });

    it('does not record screen.reportcard or add rc-active', () => {
      useSettingsStore.setState({ settings: settings({ advancedFeaturesEnabled: false }) });
      const spy = vi.spyOn(mock.api, 'recordAppEvent');

      switchMode('reportcard');

      expect(spy).not.toHaveBeenCalledWith('screen.reportcard');
      expect(spy).toHaveBeenCalledWith('screen.analyze');
      expect(bodyClassList.contains('rc-active')).toBe(false);
    });

    it('switches to Report Card as usual in Advanced mode', () => {
      useSettingsStore.setState({ settings: settings({ advancedFeaturesEnabled: true }) });

      switchMode('reportcard');

      expect(useLiveCaptureStore.getState().appMode).toBe('reportcard');
      expect(bodyClassList.contains('rc-active')).toBe(true);
    });

    it('switches to Report Card as usual with settings still null', () => {
      switchMode('reportcard');

      expect(useLiveCaptureStore.getState().appMode).toBe('reportcard');
      expect(bodyClassList.contains('rc-active')).toBe(true);
    });
  });

  // #1520: the non-hedgehog workspace gate — switchMode is the single
  // chokepoint every programmatic caller and restoreBootMode's restored
  // lastAppMode flow through.
  describe('feature-flag gate (#1520)', () => {
    it.each(['console', 'live', 'reportcard'] as const)(
      '%s redirects to the Analyze stage in Advanced mode when its flag is off',
      (mode) => {
        useSettingsStore.setState({ settings: settings({ advancedFeaturesEnabled: true }), featureFlags: ALL_FEATURE_FLAGS_OFF });

        switchMode(mode);

        expect(useLiveCaptureStore.getState().appMode).toBe('analyze');
        expect(bodyClassList.contains('rc-active')).toBe(false);
        expect(bodyClassList.contains('live-active')).toBe(false);
      },
    );

    it('console proceeds as usual once its flag is on', () => {
      useSettingsStore.setState({
        settings: settings({ advancedFeaturesEnabled: true }),
        featureFlags: resolveFeatureFlags({ SOUND_BUDDY_FEATURES: 'console' }),
      });

      switchMode('console');

      expect(useLiveCaptureStore.getState().appMode).toBe('console');
    });

    it('mixer redirects to the Analyze stage with every flag off, even with the Mixer tab setting on', () => {
      useSettingsStore.setState({ settings: settings({ advancedFeaturesEnabled: true, mixerTabEnabled: true }), featureFlags: ALL_FEATURE_FLAGS_OFF });

      switchMode('mixer');

      expect(useLiveCaptureStore.getState().appMode).toBe('analyze');
      expect(bodyClassList.contains('mixer-active')).toBe(false);
    });

    it('mixer lands on its tab with only the mixer flag on while the Mixer tab setting is on', () => {
      useSettingsStore.setState({
        settings: settings({ advancedFeaturesEnabled: true, mixerTabEnabled: true }),
        featureFlags: resolveFeatureFlags({ SOUND_BUDDY_FEATURES: 'mixer' }),
      });

      switchMode('mixer');

      expect(useLiveCaptureStore.getState().appMode).toBe('mixer');
      expect(bodyClassList.contains('mixer-active')).toBe(true);
    });

    it('mixer redirects to the Analyze stage when the Mixer tab setting is off, even with console,mixer on (#1843)', () => {
      useSettingsStore.setState({
        settings: settings({ advancedFeaturesEnabled: true, mixerTabEnabled: false }),
        featureFlags: resolveFeatureFlags({ SOUND_BUDDY_FEATURES: 'console,mixer' }),
      });

      switchMode('mixer');

      expect(useLiveCaptureStore.getState().appMode).toBe('analyze');
      expect(bodyClassList.contains('mixer-active')).toBe(false);
    });

    it('mixer redirects to the Analyze stage in Simple mode (#1843)', () => {
      useSettingsStore.setState({ settings: settings({ advancedFeaturesEnabled: false, mixerTabEnabled: true }), featureFlags: ALL_FEATURE_FLAGS_OFF });

      switchMode('mixer');

      expect(useLiveCaptureStore.getState().appMode).toBe('analyze');
    });

    it('turning the Mixer tab setting off while on Mixer lands on the Analyze stage (#1843)', () => {
      useSettingsStore.setState({ settings: settings({ mixerTabEnabled: true }), featureFlags: resolveFeatureFlags({ SOUND_BUDDY_FEATURES: 'mixer' }) });
      switchMode('mixer');
      const stop = installMixerTabGuard();
      try {
        useSettingsStore.setState({ settings: settings({ mixerTabEnabled: false }) });
        expect(useLiveCaptureStore.getState().appMode).toBe('analyze');
        expect(bodyClassList.contains('mixer-active')).toBe(false);
      } finally {
        stop();
      }
    });

    it('the Mixer tab guard leaves other workspaces alone and stops after unsubscribe (#1843)', () => {
      useSettingsStore.setState({ settings: settings({ mixerTabEnabled: true }), featureFlags: ALL_FEATURE_FLAGS_ON });
      switchMode('console');
      const stop = installMixerTabGuard();
      useSettingsStore.setState({ settings: settings({ mixerTabEnabled: false }) });
      expect(useLiveCaptureStore.getState().appMode).toBe('console');
      stop();
      useSettingsStore.setState({ settings: settings({ mixerTabEnabled: true }) });
      switchMode('mixer');
      useSettingsStore.setState({ settings: settings({ mixerTabEnabled: false }) });
      expect(useLiveCaptureStore.getState().appMode).toBe('mixer');
    });

    it('mixer lands on its own full-body tab once console and mixer are on', () => {
      useSettingsStore.setState({
        settings: settings({ advancedFeaturesEnabled: true }),
        featureFlags: resolveFeatureFlags({ SOUND_BUDDY_FEATURES: 'console,mixer' }),
      });

      switchMode('mixer');

      expect(useLiveCaptureStore.getState().appMode).toBe('mixer');
      expect(bodyClassList.contains('mixer-active')).toBe(true);
      expect(elements['tab-mixer'].classList.contains('active')).toBe(true);
    });

    it('leaving mixer for another workspace or Analyze drops mixer-active', () => {
      switchMode('mixer');
      switchMode('console');
      expect(bodyClassList.contains('mixer-active')).toBe(false);
      switchMode('mixer');
      showAnalyzeStage();
      expect(bodyClassList.contains('mixer-active')).toBe(false);
    });

    describe('soundcheck (ADR-0176)', () => {
      const soundcheckOn = resolveFeatureFlags({ SOUND_BUDDY_FEATURES: 'virtualSoundcheck' });
      const defaults = resolveFeatureFlags({});
      const advanced = settings({ advancedFeaturesEnabled: true });
      const simple = settings({ advancedFeaturesEnabled: false });
      const mode = () => useLiveCaptureStore.getState().appMode;
      const stops = () => mock.calls.filter((c) => c.method === 'stopSoundcheckSession').length;
      const setSession = async (sessionId: string | null) => useVirtualSoundcheckStore.setState({
        session: { ...(await mock.api.getSoundcheckState()), sessionId },
      });
      const openSession = () => setSession('s1');

      afterEach(() => useVirtualSoundcheckStore.setState({ session: null, pending: [], requestError: null }));

      it('lands on its own full-body tab with the flag on, and leaving it drops soundcheck-active', () => {
        useSettingsStore.setState({ settings: advanced, featureFlags: soundcheckOn });
        switchMode('soundcheck');
        expect(mode()).toBe('soundcheck');
        expect(bodyClassList.contains('soundcheck-active')).toBe(true);
        expect(elements[SOUNDCHECK_TAB_ISLAND_ID].classList.contains('active')).toBe(true);
        switchMode('recent');
        expect(bodyClassList.contains('soundcheck-active')).toBe(false);
        switchMode('soundcheck');
        showAnalyzeStage();
        expect(bodyClassList.contains('soundcheck-active')).toBe(false);
      });

      it.each([
        ['the default flags', advanced, defaults],
        ['Simple mode', simple, soundcheckOn],
      ])('redirects to the Analyze stage with %s', (_name, value, featureFlags) => {
        useSettingsStore.setState({ settings: value, featureFlags });
        switchMode('soundcheck');
        expect(mode()).toBe('analyze');
        expect(bodyClassList.contains('soundcheck-active')).toBe(false);
      });

      it.each([
        ['the flag turns off', { featureFlags: defaults }],
        ['Simple mode turns on', { settings: simple }],
      ])('the guard stops the session and leaves for Analyze when %s', async (_name, change) => {
        useSettingsStore.setState({ settings: advanced, featureFlags: soundcheckOn });
        switchMode('soundcheck');
        await openSession();
        const stop = installSoundcheckTabGuard();
        try {
          useSettingsStore.setState(change);
          expect(mode()).toBe('analyze');
          expect(stops()).toBe(1);
          useSettingsStore.setState({ settingsError: 'x' });
          expect(stops()).toBe(1);
        } finally {
          stop();
        }
      });

      it('the guard stops a session left running behind another tab and keeps that tab', async () => {
        useSettingsStore.setState({ settings: advanced, featureFlags: soundcheckOn });
        switchMode('recent');
        await openSession();
        const stop = installSoundcheckTabGuard();
        useSettingsStore.setState({ featureFlags: defaults });
        stop();
        expect(mode()).toBe('recent');
        expect(stops()).toBe(1);
      });

      it('the guard stops a session whose start is still waiting for main', async () => {
        useSettingsStore.setState({ settings: advanced, featureFlags: soundcheckOn });
        await setSession(null);
        useVirtualSoundcheckStore.setState({ pending: [REQUEST.start] });
        const stop = installSoundcheckTabGuard();
        useSettingsStore.setState({ featureFlags: defaults });
        stop();
        expect(stops()).toBe(1);
      });

      it('the guard asks main to stop when a reload left the session state unread', () => {
        useSettingsStore.setState({ settings: advanced, featureFlags: soundcheckOn });
        useVirtualSoundcheckStore.setState({ session: null });
        const stop = installSoundcheckTabGuard();
        useSettingsStore.setState({ settings: simple });
        stop();
        expect(stops()).toBe(1);
      });

      it('the guard sends nothing while the tab stays available, with no session, or after unsubscribe', async () => {
        useSettingsStore.setState({ settings: advanced, featureFlags: soundcheckOn });
        await setSession(null);
        switchMode('soundcheck');
        const stop = installSoundcheckTabGuard();
        useSettingsStore.setState({ settings: settings({ advancedFeaturesEnabled: true, mixerTabEnabled: false }) });
        expect(mode()).toBe('soundcheck');
        useSettingsStore.setState({ featureFlags: defaults });
        expect(mode()).toBe('analyze');
        stop();
        useSettingsStore.setState({ featureFlags: soundcheckOn });
        switchMode('soundcheck');
        await openSession();
        useSettingsStore.setState({ featureFlags: defaults });
        expect(mode()).toBe('soundcheck');
        expect(stops()).toBe(0);
      });
    });

    it("'recent' (the History path) still works with every flag off", () => {
      useSettingsStore.setState({ settings: settings({ advancedFeaturesEnabled: true }), featureFlags: ALL_FEATURE_FLAGS_OFF });

      switchMode('recent');

      expect(useLiveCaptureStore.getState().appMode).toBe('recent');
    });
  });
});

// #1508: the one programmatic path to Report Card that does not click the
// peer .mode-tab button (#1507 removes it from Advanced). Must match a tab
// click's resolve -> switch sequence exactly, including its noop and
// Simple-mode-redirect behavior.
describe('openReportCard (#1508)', () => {
  it('switches to Report Card from another workspace mode', () => {
    useSettingsStore.setState({ settings: settings({ advancedFeaturesEnabled: true }) });
    useLiveCaptureStore.setState({ appMode: 'recent' });
    const spy = vi.spyOn(mock.api, 'recordAppEvent');

    openReportCard();

    expect(useLiveCaptureStore.getState().appMode).toBe('reportcard');
    expect(bodyClassList.contains('rc-active')).toBe(true);
    expect(spy).toHaveBeenCalledWith('screen.reportcard');
  });

  it('is a noop when already on Report Card, same as a tab click', () => {
    useSettingsStore.setState({ settings: settings({ advancedFeaturesEnabled: true }) });
    useLiveCaptureStore.setState({ appMode: 'reportcard' });
    const spy = vi.spyOn(mock.api, 'recordAppEvent');

    openReportCard();

    expect(spy).not.toHaveBeenCalled();
    expect(useLiveCaptureStore.getState().appMode).toBe('reportcard');
  });

  it('redirects to the Analyze stage in Simple mode', () => {
    useSettingsStore.setState({ settings: settings({ advancedFeaturesEnabled: false }) });
    useLiveCaptureStore.setState({ appMode: 'recent' });

    openReportCard();

    expect(useLiveCaptureStore.getState().appMode).toBe('analyze');
    expect(bodyClassList.contains('rc-active')).toBe(false);
  });
});

describe('showAnalyzeStage (#1510)', () => {
  it('sets appMode analyze, clears the Report Card/Live DOM state, opens the stage, and records + persists', () => {
    bodyClassList.add('rc-active');
    bodyClassList.add('live-active');
    elements['reportcard-view'].classList.add('active');
    tabContentEls.forEach((el) => el.classList.add('active'));
    const eventSpy = vi.spyOn(mock.api, 'recordAppEvent');
    const settingsSpy = vi.spyOn(mock.api, 'updateSettings');

    showAnalyzeStage();

    expect(useLiveCaptureStore.getState().appMode).toBe('analyze');
    expect(bodyClassList.contains('rc-active')).toBe(false);
    expect(bodyClassList.contains('live-active')).toBe(false);
    expect(elements['reportcard-view'].classList.contains('active')).toBe(false);
    tabContentEls.forEach((el) => expect(el.classList.contains('active')).toBe(false));
    expect(useAnalyzeEntryStore.getState().analyzeStage).toBe(true);
    expect(eventSpy).toHaveBeenCalledWith('screen.analyze');
    expect(settingsSpy).toHaveBeenCalledWith({ lastAppMode: 'analyze' });
    expect(useAnalyzeEntryStore.getState().listening).toBe(false);
  });

  it('boot: true does not persist the mode', () => {
    const settingsSpy = vi.spyOn(mock.api, 'updateSettings');

    showAnalyzeStage({ boot: true });

    expect(settingsSpy).not.toHaveBeenCalled();
    expect(useLiveCaptureStore.getState().appMode).toBe('analyze');
  });
});

describe('enterAnalyzeFromTab (#1588)', () => {
  let startSecondaryMeasurement: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.mocked(decideAnalyzeHomeAutoListen).mockClear();
    startSecondaryMeasurement = vi.spyOn(useLiveCaptureStore.getState(), 'startSecondaryMeasurement')
      .mockResolvedValue(undefined);
  });

  it('Session -> Analyze with a configured room mic lands appMode and starts listening (AC1 + AC2)', async () => {
    useLiveCaptureStore.setState({
      appMode: 'live',
      secondaryMeasurement: { status: 'off', deviceName: 'UMIK-1' },
    });
    bodyClassList.add('live-active');

    await enterAnalyzeFromTab();

    const live = useLiveCaptureStore.getState();
    const entry = useAnalyzeEntryStore.getState();
    expect(live.appMode).toBe('analyze');
    expect(bodyClassList.contains('live-active')).toBe(false);
    expect(entry.analyzeStage).toBe(true);
    expect(entry.listening).toBe(true);
    expect(startSecondaryMeasurement).toHaveBeenCalledTimes(1);
    expect(analyzeLiveEqView({
      listening: entry.listening,
      analyzeStage: entry.analyzeStage,
      appMode: live.appMode,
      secondary: live.secondaryMeasurement,
      override: null,
    })).not.toEqual({ kind: 'hidden' });
  });

  it('Session -> Analyze with no room mic still lands on Live, listening on the system default input (#1646)', async () => {
    useLiveCaptureStore.setState({
      appMode: 'live',
      secondaryMeasurement: { status: 'off', deviceName: '' },
    });
    bodyClassList.add('live-active');
    const openDialog = vi.spyOn(useSettingsStore.getState(), 'openDialog');

    await enterAnalyzeFromTab();

    expect(useLiveCaptureStore.getState().appMode).toBe('analyze');
    expect(bodyClassList.contains('live-active')).toBe(false);
    expect(useAnalyzeEntryStore.getState().listening).toBe(true);
    expect(analyzeModeOf(useAnalyzeEntryStore.getState().listening)).toBe('live');
    expect(startSecondaryMeasurement).toHaveBeenCalledTimes(1);
    expect(openDialog).not.toHaveBeenCalled();
  });

  it('clears Report Card / tab-content chrome too, and records + persists the landing', async () => {
    useLiveCaptureStore.setState({
      appMode: 'reportcard',
      secondaryMeasurement: { status: 'off', deviceName: '' },
    });
    bodyClassList.add('rc-active');
    elements['reportcard-view'].classList.add('active');
    tabContentEls.forEach((el) => el.classList.add('active'));
    const eventSpy = vi.spyOn(mock.api, 'recordAppEvent');
    const settingsSpy = vi.spyOn(mock.api, 'updateSettings');

    await enterAnalyzeFromTab();

    expect(bodyClassList.contains('rc-active')).toBe(false);
    expect(elements['reportcard-view'].classList.contains('active')).toBe(false);
    tabContentEls.forEach((el) => expect(el.classList.contains('active')).toBe(false));
    expect(eventSpy).toHaveBeenCalledWith('screen.analyze');
    expect(settingsSpy).toHaveBeenCalledWith({ lastAppMode: 'analyze' });
  });

  it('already on Analyze does no teardown, writes no settings and records no event', async () => {
    useLiveCaptureStore.setState({
      appMode: 'analyze',
      secondaryMeasurement: { status: 'off', deviceName: '' },
    });
    bodyClassList.add('live-active');
    const eventSpy = vi.spyOn(mock.api, 'recordAppEvent');
    const settingsSpy = vi.spyOn(mock.api, 'updateSettings');

    await enterAnalyzeFromTab();

    expect(eventSpy).not.toHaveBeenCalled();
    expect(settingsSpy).not.toHaveBeenCalled();
    expect(bodyClassList.contains('live-active')).toBe(true);
    expect(useAnalyzeEntryStore.getState().listening).toBe(true);
  });

  it('an already-listening capture is a no-op for the room mic', async () => {
    useLiveCaptureStore.setState({
      appMode: 'live',
      secondaryMeasurement: { status: 'off', deviceName: 'UMIK-1' },
    });
    useAnalyzeEntryStore.setState({ listening: true });

    await enterAnalyzeFromTab();

    expect(useLiveCaptureStore.getState().appMode).toBe('analyze');
    expect(startSecondaryMeasurement).not.toHaveBeenCalled();
  });

  it('never consults the cold-boot auto-listen decision', async () => {
    useLiveCaptureStore.setState({
      appMode: 'live',
      secondaryMeasurement: { status: 'off', deviceName: 'UMIK-1' },
    });

    await enterAnalyzeFromTab();

    expect(vi.mocked(decideAnalyzeHomeAutoListen)).not.toHaveBeenCalled();
  });

  // #1603: the AC is an ordering guarantee, not just an end-state — pins
  // that the workspace teardown (appMode -> 'analyze', live-active cleared)
  // has already happened by the time enterAnalyze()'s listen/dialog entry
  // rule runs, not merely by the time enterAnalyzeFromTab() resolves.
  it('lands appMode analyze and clears live-active before the entry rule runs (#1603)', async () => {
    useLiveCaptureStore.setState({
      appMode: 'live',
      secondaryMeasurement: { status: 'off', deviceName: '' },
    });
    bodyClassList.add('live-active');
    const seen: { appMode: string; liveActive: boolean }[] = [];
    const enterSpy = vi.spyOn(useAnalyzeEntryStore.getState(), 'enterAnalyze')
      .mockImplementation(async () => {
        seen.push({
          appMode: useLiveCaptureStore.getState().appMode,
          liveActive: bodyClassList.contains('live-active'),
        });
      });

    await enterAnalyzeFromTab();

    expect(enterSpy).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([{ appMode: 'analyze', liveActive: false }]);
    enterSpy.mockRestore();
  });
});

// #1606: pins ADR-0141's structural isolation (Session's docked LiveEqPane
// vs. Analyze's live-EQ island) through the real switchMode/enterAnalyzeFromTab
// composition, guarding against a future mode-switch change silently showing
// both surfaces or leaving appMode wrong on return to Session.
describe('ADR-0141 isolation across Session <-> Analyze (#1606)', () => {
  beforeEach(() => {
    vi.spyOn(useLiveCaptureStore.getState(), 'startSecondaryMeasurement').mockResolvedValue(undefined);
  });

  // Mirrors LiveEqPane.tsx:269's `pane.style.display = s.appMode === 'live'
  // ? 'flex' : 'none'` (sessionPane) and AnalyzeLiveEqPanel's use of
  // analyzeLiveEqView (analyzeIsland) — the same two visibility rules the
  // real DOM renders from.
  function surfaces(): { sessionPane: boolean; analyzeIsland: boolean } {
    const live = useLiveCaptureStore.getState();
    const entry = useAnalyzeEntryStore.getState();
    return {
      sessionPane: live.appMode === 'live',
      analyzeIsland: analyzeLiveEqView({
        listening: entry.listening, analyzeStage: entry.analyzeStage, appMode: live.appMode,
        secondary: live.secondaryMeasurement, override: null,
      }).kind !== 'hidden',
    };
  }

  it('Session -> Analyze -> Session -> Analyze never shows both surfaces at once', async () => {
    useLiveCaptureStore.setState({ secondaryMeasurement: { status: 'off', deviceName: 'UMIK-1' } });
    const snapshots: { sessionPane: boolean; analyzeIsland: boolean }[] = [];

    switchMode('live');
    snapshots.push(surfaces());
    expect(surfaces()).toEqual({ sessionPane: true, analyzeIsland: false });

    await enterAnalyzeFromTab();
    snapshots.push(surfaces());
    expect(surfaces()).toEqual({ sessionPane: false, analyzeIsland: true });
    expect(useAnalyzeEntryStore.getState().listening).toBe(true);

    switchMode('live');
    snapshots.push(surfaces());
    expect(surfaces()).toEqual({ sessionPane: true, analyzeIsland: false });

    await enterAnalyzeFromTab();
    snapshots.push(surfaces());
    expect(surfaces()).toEqual({ sessionPane: false, analyzeIsland: true });

    expect(snapshots.every((s) => !(s.sessionPane && s.analyzeIsland))).toBe(true);
  });

  it('returning to Session after an Analyze listen restores appMode live and hides the island', async () => {
    useLiveCaptureStore.setState({
      appMode: 'live',
      secondaryMeasurement: { status: 'off', deviceName: 'UMIK-1' },
    });

    await enterAnalyzeFromTab();
    expect(useAnalyzeEntryStore.getState().listening).toBe(true);

    switchMode('live');

    expect(useLiveCaptureStore.getState().appMode).toBe('live');
    expect(bodyClassList.contains('live-active')).toBe(true);
    expect(elements['tab-live'].classList.contains('active')).toBe(true);
    expect(useAnalyzeEntryStore.getState().analyzeStage).toBe(false);
    // ADR-0145: switchMode never touches `listening` — the appMode gate
    // alone is what keeps the island hidden here.
    expect(useAnalyzeEntryStore.getState().listening).toBe(true);
    expect(surfaces()).toEqual({ sessionPane: true, analyzeIsland: false });
  });

  // #1646: no room mic → Analyze listens on the system default input, and
  // leaving for Session stops that Analyze-only listen so Session's room feed
  // keeps metering the board channel.
  it('the no-room-mic system-default listen also leaves Session with the pane and no island, and stops on exit', async () => {
    useLiveCaptureStore.setState({
      appMode: 'live',
      secondaryMeasurement: { status: 'off', deviceName: '' },
    });
    const stopSecondaryMeasurement = vi.spyOn(useLiveCaptureStore.getState(), 'stopSecondaryMeasurement')
      .mockResolvedValue(undefined);

    switchMode('live');
    await enterAnalyzeFromTab();

    expect(useAnalyzeEntryStore.getState().listening).toBe(true);
    expect(surfaces()).toEqual({ sessionPane: false, analyzeIsland: true });

    switchMode('live');

    expect(surfaces()).toEqual({ sessionPane: true, analyzeIsland: false });
    await vi.waitFor(() => expect(stopSecondaryMeasurement).toHaveBeenCalledTimes(1));
    expect(useAnalyzeEntryStore.getState().listening).toBe(false);
  });
});

describe('applyInitialMode (#1510)', () => {
  it("'analyze' shows the stage and never writes settings", () => {
    const settingsSpy = vi.spyOn(mock.api, 'updateSettings');

    applyInitialMode('analyze');

    expect(useLiveCaptureStore.getState().appMode).toBe('analyze');
    expect(useAnalyzeEntryStore.getState().analyzeStage).toBe(true);
    expect(settingsSpy).not.toHaveBeenCalled();
  });

  it('a workspace mode boots through switchMode without auto-start or a settings write', () => {
    useRigStore.setState({ activeRigId: 'rig-1' });
    const startCapture = vi.spyOn(useLiveCaptureStore.getState(), 'startCapture').mockResolvedValue(undefined);
    const settingsSpy = vi.spyOn(mock.api, 'updateSettings');

    applyInitialMode('live');

    expect(useLiveCaptureStore.getState().appMode).toBe('live');
    expect(startCapture).not.toHaveBeenCalled();
    expect(settingsSpy).not.toHaveBeenCalled();
  });

  it('an unknown mode is a no-op', () => {
    applyInitialMode('bogus');

    expect(useLiveCaptureStore.getState().appMode).toBe('reportcard');
  });
});

// #1579: regression guard for the ADR-0146 amendment — restoreBootMode's tail
// is the ONE permitted auto-listen call site. Every redirect route that also
// reaches showAnalyzeStage (History/File>Open/onboarding, the Simple-mode and
// flag-off Report Card redirects, openReportCard, restoreBootMode's own
// restored-mode redirect) and the pre-hydration boot paint
// (applyInitialMode('analyze')) must stay silent even with a configured
// measurement device present — the exact state in which auto-listen would
// otherwise fire.
describe('silent showAnalyzeStage redirects (#1579)', () => {
  let startSecondaryMeasurement: ReturnType<typeof vi.fn>;
  let logSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.mocked(decideAnalyzeHomeAutoListen).mockClear();
    // The exact state in which maybeAutoListenAnalyzeHome would decide 'startListening'.
    useLiveCaptureStore.setState({ appMode: 'recent', secondaryMeasurement: { status: 'off', deviceName: 'UMIK-1' } });
    startSecondaryMeasurement = vi.spyOn(useLiveCaptureStore.getState(), 'startSecondaryMeasurement')
      .mockResolvedValue(undefined);
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  function expectSilent() {
    expect(useLiveCaptureStore.getState().appMode).toBe('analyze');
    expect(vi.mocked(decideAnalyzeHomeAutoListen)).not.toHaveBeenCalled();
    expect(logSpy).not.toHaveBeenCalledWith('analyze-auto-listen', expect.anything());
    expect(useAnalyzeEntryStore.getState().listening).toBe(false);
    expect(startSecondaryMeasurement).not.toHaveBeenCalled();
  }

  it('showAnalyzeStage() — the History, File > Open and onboarding route — never runs the auto-listen decision', () => {
    showAnalyzeStage();

    expectSilent();
  });

  it('Simple-mode Report Card redirect stays silent', () => {
    useSettingsStore.setState({ settings: settings({ advancedFeaturesEnabled: false }) });

    switchMode('reportcard');

    expectSilent();
  });

  it('flag-off Report Card redirect stays silent', () => {
    useSettingsStore.setState({
      settings: settings({ advancedFeaturesEnabled: true }),
      featureFlags: ALL_FEATURE_FLAGS_OFF,
    });

    switchMode('reportcard');

    expectSilent();
  });

  it('openReportCard() in Simple mode stays silent', () => {
    useSettingsStore.setState({ settings: settings({ advancedFeaturesEnabled: false }) });

    openReportCard();

    expectSilent();
  });

  // #1619: the flag-off redirect's openReportCard() variant — the direct
  // switchMode('reportcard') call above already pins the flag-off path, but
  // openReportCard() is the other real caller (#1508) and had no dedicated
  // flag-off case yet.
  it('flag-off Report Card redirect via openReportCard() stays silent', () => {
    useSettingsStore.setState({
      settings: settings({ advancedFeaturesEnabled: true }),
      featureFlags: ALL_FEATURE_FLAGS_OFF,
    });
    useLiveCaptureStore.setState({ appMode: 'recent', secondaryMeasurement: { status: 'off', deviceName: 'UMIK-1' } });

    openReportCard();

    expectSilent();
  });

  // #1619: the REAL History caller — #1579 above only exercises
  // showAnalyzeStage() directly as a stand-in. RecentServicesPanel's row
  // click calls loadHistoryEntry(), which does its own store writes before
  // landing on showAnalyzeStage(); this proves that real route stays silent
  // too, and that it actually ran (not just a vacuous pass) via the
  // historySummary assertion.
  it('History route: loadHistoryEntry() stays silent with a configured measurement device', () => {
    const summary: AnalysisSummary = {
      date: '2026-08-01T12:00:00Z', sourceFilename: 'sunday.wav', gradeLetter: 'A', score: 95,
      recordingType: 'Full Mix', topFixes: [],
    };

    loadHistoryEntry(summary, null);

    expectSilent();
    expect(useAnalysisStore.getState().historySummary).toEqual(summary);
  });

  // #1619: the REAL onboarding caller — createOnboardingStore(getApi)'s
  // runFirstAnalysis, exercised on both its demo and no-demo (file-picker
  // fallback) branches. Neither branch may consult the auto-listen decision.
  describe('onboarding redirect (runFirstAnalysis)', () => {
    function onboardingApi(overrides: Partial<OnboardingApi> = {}): OnboardingApi {
      return {
        isOnboardingDisabled: vi.fn().mockResolvedValue(false),
        getDemoAudio: vi.fn().mockResolvedValue('/demo/first-run.wav'),
        openFileDialog: vi.fn().mockResolvedValue(null),
        ...overrides,
      };
    }

    it('runFirstAnalysis with the bundled demo stays silent', async () => {
      useAnalysisStore.setState({ startAnalysis: vi.fn().mockResolvedValue(undefined) });
      const store = createOnboardingStore(() => onboardingApi());

      await store.getState().runFirstAnalysis();

      expectSilent();
      expect(useAnalysisStore.getState().selectedFilePath).toBe('/demo/first-run.wav');
    });

    it('runFirstAnalysis with no bundled demo (file-picker fallback) stays silent', async () => {
      useAnalysisStore.setState({ startAnalysis: vi.fn().mockResolvedValue(undefined) });
      const openFileDialog = vi.fn().mockResolvedValue(null);
      const store = createOnboardingStore(() => onboardingApi({ getDemoAudio: vi.fn().mockResolvedValue(null), openFileDialog }));

      await store.getState().runFirstAnalysis();

      expectSilent();
      expect(openFileDialog).toHaveBeenCalledTimes(1);
    });
  });

  // #1619: static guard keeping the auto-listen call site (and the decision
  // helper it consults) unique, so a future redirect can't silently re-wire
  // itself onto the cold-boot auto-listen path without this suite going red.
  // It reads every renderer source file twice. On a loaded machine or a slow
  // disk that outruns vitest's 5 s default, so it gets its own budget. The scan
  // is synchronous, so this cannot hide a hang.
  const TREE_SCAN_TIMEOUT_MS = 60_000;
  it('redirect guard: maybeAutoListenAnalyzeHome is called only from restoreBootMode and decideAnalyzeHomeAutoListen only from mode-switch.ts', () => {
    const srcDir = fileURLToPath(new URL('.', import.meta.url));

    function listRendererSources(dir: string): string[] {
      const out: string[] = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'node_modules') continue;
        const full = `${dir}/${entry.name}`;
        if (entry.isDirectory()) {
          out.push(...listRendererSources(full));
        } else if (/\.(ts|tsx|js)$/.test(entry.name) && !/\.test\.(ts|tsx|js)$/.test(entry.name)) {
          out.push(full);
        }
      }
      return out;
    }

    const files = listRendererSources(srcDir);
    const modeSwitchFile = files.find((f) => f.endsWith('/mode-switch.ts'));
    if (!modeSwitchFile) throw new Error('mode-switch.ts not found under renderer src');
    const modeSwitchSrc = fs.readFileSync(modeSwitchFile, 'utf8');

    // Auto-listen call sites: exactly one, and it lives in mode-switch.ts.
    let callSiteCount = 0;
    let callSiteFile = '';
    let callSiteIndexInModeSwitch = -1;
    for (const file of files) {
      const src = file === modeSwitchFile ? modeSwitchSrc : fs.readFileSync(file, 'utf8');
      const matches = src.match(/\bmaybeAutoListenAnalyzeHome\(\)/g) ?? [];
      // Exclude the function's own definition site.
      const defMarker = 'function maybeAutoListenAnalyzeHome()';
      const defIdx = src.indexOf(defMarker);
      const callCount = defIdx === -1 ? matches.length : matches.length - 1;
      if (callCount <= 0) continue;
      callSiteCount += callCount;
      callSiteFile = file;
      if (file === modeSwitchFile) {
        callSiteIndexInModeSwitch = src.indexOf('maybeAutoListenAnalyzeHome()', defIdx + defMarker.length);
      }
    }
    expect(callSiteCount).toBe(1);
    expect(callSiteFile).toBe(modeSwitchFile);

    // The call must fall inside restoreBootMode, the last function in the file.
    const restoreBootModeStart = modeSwitchSrc.indexOf('export async function restoreBootMode(');
    expect(restoreBootModeStart).toBeGreaterThan(-1);
    expect(callSiteIndexInModeSwitch).toBeGreaterThan(restoreBootModeStart);

    // decideAnalyzeHomeAutoListen is referenced by no non-test renderer module
    // other than analyze-entry.ts (its definition) and mode-switch.ts (its
    // one consumer).
    const referencingFiles = files.filter((file) => {
      const src = file === modeSwitchFile ? modeSwitchSrc : fs.readFileSync(file, 'utf8');
      return src.includes('decideAnalyzeHomeAutoListen');
    });
    const referencingBasenames = referencingFiles.map((f) => f.slice(f.lastIndexOf('/') + 1)).sort();
    expect(referencingBasenames).toEqual(['analyze-entry.ts', 'mode-switch.ts']);
  }, TREE_SCAN_TIMEOUT_MS);

  it("restoreBootMode's restored-analyze redirect stays silent", async () => {
    useSettingsStore.setState({ settings: settings({ lastAppMode: 'reportcard', advancedFeaturesEnabled: false }) });

    await restoreBootMode({
      hydration: Promise.resolve(),
      getLastAppMode: () => useSettingsStore.getState().settings?.lastAppMode,
      getCurrentMode: () => useLiveCaptureStore.getState().appMode,
      getSettings: () => useSettingsStore.getState().settings,
    });

    expectSilent();
  });

  it("pre-hydration boot paint (applyInitialMode('analyze')) stays silent", () => {
    applyInitialMode('analyze');

    expectSilent();
    expect(useAnalyzeEntryStore.getState().analyzeStage).toBe(true);
  });

  it('showAnalyzeStage({ boot: true }) stays silent', () => {
    showAnalyzeStage({ boot: true });

    expectSilent();
  });

  // Positive control: proves the spy is wired and the negative assertions
  // above are not passing vacuously.
  it('restoreBootMode on the still-analyze boot home is the one path that consults the decision', async () => {
    useLiveCaptureStore.setState({ appMode: 'analyze', secondaryMeasurement: { status: 'off', deviceName: 'UMIK-1' } });
    useSettingsStore.setState({ settings: settings({ lastAppMode: 'analyze' }) });

    await restoreBootMode({
      hydration: Promise.resolve(),
      getLastAppMode: () => useSettingsStore.getState().settings?.lastAppMode,
      getCurrentMode: () => useLiveCaptureStore.getState().appMode,
      getSettings: () => useSettingsStore.getState().settings,
    });

    expect(vi.mocked(decideAnalyzeHomeAutoListen)).toHaveBeenCalledTimes(1);
    expect(logSpy).toHaveBeenCalledWith('analyze-auto-listen', { decision: 'startListening' });
  });
});

describe('maybeAutoStartLive', () => {
  it('logs a live-auto-start line with the start decision', () => {
    useRigStore.setState({ activeRigId: 'rig-1' });
    vi.spyOn(useLiveCaptureStore.getState(), 'startCapture').mockResolvedValue(undefined);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    maybeAutoStartLive();

    expect(logSpy).toHaveBeenCalledWith('live-auto-start', { type: 'start' });
  });

  it('logs a live-auto-start line with the skip reason', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    maybeAutoStartLive();

    expect(logSpy).toHaveBeenCalledWith('live-auto-start', { type: 'skip', reason: 'no-last-used-device' });
  });
});

describe('maybeAutoListenAnalyzeHome (#1577, #1578)', () => {
  it('logs and starts listening when on the Analyze home with a configured device', () => {
    useLiveCaptureStore.setState({ appMode: 'analyze', secondaryMeasurement: { status: 'off', deviceName: 'UMIK-1' } });
    const startSecondaryMeasurement = vi.spyOn(useLiveCaptureStore.getState(), 'startSecondaryMeasurement')
      .mockResolvedValue(undefined);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    maybeAutoListenAnalyzeHome();

    expect(logSpy).toHaveBeenCalledWith('analyze-auto-listen', { decision: 'startListening' });
    expect(useAnalyzeEntryStore.getState().listening).toBe(true);
    expect(startSecondaryMeasurement).toHaveBeenCalledTimes(1);
  });

  it('with no device configured, logs startListening and listens on the system default input, never Settings (#1646)', () => {
    useLiveCaptureStore.setState({ appMode: 'analyze', secondaryMeasurement: { status: 'off', deviceName: '' } });
    const startSecondaryMeasurement = vi.spyOn(useLiveCaptureStore.getState(), 'startSecondaryMeasurement')
      .mockResolvedValue(undefined);
    const openDialog = vi.spyOn(useSettingsStore.getState(), 'openDialog');
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    maybeAutoListenAnalyzeHome();

    expect(logSpy).toHaveBeenCalledWith('analyze-auto-listen', { decision: 'startListening' });
    expect(useAnalyzeEntryStore.getState().listening).toBe(true);
    expect(startSecondaryMeasurement).toHaveBeenCalledTimes(1);
    expect(openDialog).not.toHaveBeenCalled();
  });

  it('does not start a second listen when already listening', () => {
    useLiveCaptureStore.setState({ appMode: 'analyze', secondaryMeasurement: { status: 'active', deviceName: 'UMIK-1' } });
    useAnalyzeEntryStore.setState({ listening: true });
    const startSecondaryMeasurement = vi.spyOn(useLiveCaptureStore.getState(), 'startSecondaryMeasurement')
      .mockResolvedValue(undefined);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    maybeAutoListenAnalyzeHome();

    expect(startSecondaryMeasurement).not.toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalledWith('analyze-auto-listen', { decision: 'skip' });
  });

  it.each([
    ['a file analysis is in flight', { isAnalyzing: true }],
    ['a file result is on the stage', { currentAnalysis: { sox: {}, spectrum: {}, ffprobe: { format: {} } } as never }],
    ['a history entry is on the stage', { historySummary: { file: 'x' } as never }],
  ])('does not start when %s', (_label, analysis) => {
    useLiveCaptureStore.setState({ appMode: 'analyze', secondaryMeasurement: { status: 'off', deviceName: 'UMIK-1' } });
    useAnalysisStore.setState(analysis);
    vi.spyOn(useLiveCaptureStore.getState(), 'startSecondaryMeasurement').mockResolvedValue(undefined);
    vi.spyOn(console, 'log').mockImplementation(() => {});

    maybeAutoListenAnalyzeHome();

    expect(useAnalyzeEntryStore.getState().listening).toBe(false);
  });

  it('does nothing when the current mode is not analyze', () => {
    useLiveCaptureStore.setState({ appMode: 'live', secondaryMeasurement: { status: 'off', deviceName: 'UMIK-1' } });
    const startSecondaryMeasurement = vi.spyOn(useLiveCaptureStore.getState(), 'startSecondaryMeasurement')
      .mockResolvedValue(undefined);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    maybeAutoListenAnalyzeHome();

    expect(startSecondaryMeasurement).not.toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalledWith('analyze-auto-listen', { decision: 'skip' });
  });
});

describe('restoreBootMode', () => {
  it('awaits hydration before reading settings or rigStore state', async () => {
    let resolveHydration!: () => void;
    const hydration = new Promise<void>((resolve) => { resolveHydration = resolve; });
    useSettingsStore.setState({ settings: settings({ lastAppMode: 'live' }) });
    const spy = vi.spyOn(mock.api, 'recordAppEvent');

    const done = restoreBootMode({
      hydration,
      getLastAppMode: () => useSettingsStore.getState().settings?.lastAppMode,
      getCurrentMode: () => useLiveCaptureStore.getState().appMode,
      getSettings: () => useSettingsStore.getState().settings,
    });

    expect(spy).not.toHaveBeenCalled();
    resolveHydration();
    await done;
    expect(spy).toHaveBeenCalledWith('screen.live');
  });

  it('restores a saved mode that differs from the current (boot-default) mode', async () => {
    useSettingsStore.setState({ settings: settings({ lastAppMode: 'live' }) });

    await restoreBootMode({
      hydration: Promise.resolve(),
      getLastAppMode: () => useSettingsStore.getState().settings?.lastAppMode,
      getCurrentMode: () => 'reportcard',
      getSettings: () => useSettingsStore.getState().settings,
    });

    expect(useLiveCaptureStore.getState().appMode).toBe('live');
  });

  it('runs the auto-start decision (no mode switch) when the saved mode matches the current mode', async () => {
    useLiveCaptureStore.setState({ appMode: 'live' });
    useSettingsStore.setState({ settings: settings({ lastAppMode: 'live' }) });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await restoreBootMode({
      hydration: Promise.resolve(),
      getLastAppMode: () => useSettingsStore.getState().settings?.lastAppMode,
      getCurrentMode: () => useLiveCaptureStore.getState().appMode,
      getSettings: () => useSettingsStore.getState().settings,
    });

    expect(logSpy).toHaveBeenCalledWith('live-auto-start', expect.anything());
  });

  it('does nothing when no mode was ever saved and the current mode is not live', async () => {
    useSettingsStore.setState({ settings: settings({ lastAppMode: '' }) });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await restoreBootMode({
      hydration: Promise.resolve(),
      getLastAppMode: () => useSettingsStore.getState().settings?.lastAppMode,
      getCurrentMode: () => 'reportcard',
      getSettings: () => useSettingsStore.getState().settings,
    });

    expect(useLiveCaptureStore.getState().appMode).toBe('reportcard');
    expect(logSpy).not.toHaveBeenCalled();
  });

  // #1510: clampBootMode's fallback is 'analyze' for every unrecognized mode
  // now, not just hidden Simple-mode ones — a stale saved value lands on the
  // Analyze stage rather than silently staying on the boot default.
  it('clamps a stale/unrecognized saved mode to analyze', async () => {
    useSettingsStore.setState({ settings: settings({ lastAppMode: 'retired-mode' }) });

    await restoreBootMode({
      hydration: Promise.resolve(),
      getLastAppMode: () => useSettingsStore.getState().settings?.lastAppMode,
      getCurrentMode: () => 'reportcard',
      getSettings: () => useSettingsStore.getState().settings,
    });

    expect(useLiveCaptureStore.getState().appMode).toBe('analyze');
  });

  // Builds before #1103 saved 'soundcheck' for a tab that was then removed.
  it('lands a saved soundcheck mode on analyze while the virtualSoundcheck flag is off (ADR-0176)', async () => {
    useSettingsStore.setState({ settings: settings({ lastAppMode: 'soundcheck' }), featureFlags: resolveFeatureFlags({}) });

    await restoreBootMode({
      hydration: Promise.resolve(),
      getLastAppMode: () => useSettingsStore.getState().settings?.lastAppMode,
      getCurrentMode: () => 'reportcard',
      getSettings: () => useSettingsStore.getState().settings,
    });

    expect(useLiveCaptureStore.getState().appMode).toBe('analyze');
  });

  it('clamps a saved hidden mode to analyze in Simple mode (#1510)', async () => {
    useSettingsStore.setState({ settings: settings({ advancedFeaturesEnabled: false, lastAppMode: 'live' }) });

    await restoreBootMode({
      hydration: Promise.resolve(),
      getLastAppMode: () => useSettingsStore.getState().settings?.lastAppMode,
      getCurrentMode: () => 'reportcard',
      getSettings: () => useSettingsStore.getState().settings,
    });

    expect(useLiveCaptureStore.getState().appMode).toBe('analyze');
  });

  // #1510: a Simple-mode user's persisted 'reportcard' (saved before #1512
  // hid the tab, or written by a stale build) must clamp to 'analyze' and
  // land there, never on a tab-less Report Card workspace.
  it('a saved reportcard mode in Simple mode with current already analyze stays put with no switch', async () => {
    useSettingsStore.setState({ settings: settings({ advancedFeaturesEnabled: false, lastAppMode: 'reportcard' }) });
    useLiveCaptureStore.setState({ appMode: 'analyze' });
    const spy = vi.spyOn(mock.api, 'recordAppEvent');

    await restoreBootMode({
      hydration: Promise.resolve(),
      getLastAppMode: () => useSettingsStore.getState().settings?.lastAppMode,
      getCurrentMode: () => useLiveCaptureStore.getState().appMode,
      getSettings: () => useSettingsStore.getState().settings,
    });

    expect(useLiveCaptureStore.getState().appMode).toBe('analyze');
    expect(spy).not.toHaveBeenCalledWith('screen.analyze');
  });

  it('a saved reportcard mode in Simple mode with a different current mode shows the Analyze stage', async () => {
    useSettingsStore.setState({ settings: settings({ advancedFeaturesEnabled: false, lastAppMode: 'reportcard' }) });

    await restoreBootMode({
      hydration: Promise.resolve(),
      getLastAppMode: () => useSettingsStore.getState().settings?.lastAppMode,
      getCurrentMode: () => 'recent',
      getSettings: () => useSettingsStore.getState().settings,
    });

    expect(useLiveCaptureStore.getState().appMode).toBe('analyze');
    expect(useAnalyzeEntryStore.getState().analyzeStage).toBe(true);
  });

  it('a saved reportcard mode in Advanced mode lands on the Analyze stage (#1507)', async () => {
    useSettingsStore.setState({ settings: settings({ advancedFeaturesEnabled: true, lastAppMode: 'reportcard' }) });

    await restoreBootMode({
      hydration: Promise.resolve(),
      getLastAppMode: () => useSettingsStore.getState().settings?.lastAppMode,
      getCurrentMode: () => 'recent',
      getSettings: () => useSettingsStore.getState().settings,
    });

    expect(useLiveCaptureStore.getState().appMode).toBe('analyze');
    expect(useAnalyzeEntryStore.getState().analyzeStage).toBe(true);
    expect(bodyClassList.contains('rc-active')).toBe(false);
  });

  // #1507: hydration is a real IPC round trip (settings + devices/rigs) that
  // can outlast a user who navigates to Report Card (Recent/Build
  // Guide/Live/onboarding) before it settles. Advanced now clamps a
  // persisted 'reportcard' to 'analyze' same as Simple, so without the
  // boot-mode snapshot guard this would yank that real navigation back to
  // Analyze the moment hydration finally resolves.
  it('does not clobber a mode the user already switched to while hydration was still pending', async () => {
    useLiveCaptureStore.setState({ appMode: 'analyze' });
    useSettingsStore.setState({ settings: settings({ advancedFeaturesEnabled: true, lastAppMode: 'reportcard' }) });
    let resolveHydration!: () => void;
    const hydration = new Promise<void>((resolve) => { resolveHydration = resolve; });

    const done = restoreBootMode({
      hydration,
      getLastAppMode: () => useSettingsStore.getState().settings?.lastAppMode,
      getCurrentMode: () => useLiveCaptureStore.getState().appMode,
      getSettings: () => useSettingsStore.getState().settings,
    });

    // The user reaches Report Card on their own (not via restoreBootMode)
    // while hydration is still in flight.
    switchMode('reportcard');
    resolveHydration();
    await done;

    expect(useLiveCaptureStore.getState().appMode).toBe('reportcard');
    expect(bodyClassList.contains('rc-active')).toBe(true);
  });

  // #1520: restoreBootMode's restore flows entirely through switchMode, so a
  // persisted mode whose flag is off lands on Analyze exactly like a live
  // programmatic switchMode('console') call would.
  it('a persisted lastAppMode whose flag is off ends on analyze (#1520)', async () => {
    useSettingsStore.setState({
      settings: settings({ advancedFeaturesEnabled: true, lastAppMode: 'console' }),
      featureFlags: ALL_FEATURE_FLAGS_OFF,
    });

    await restoreBootMode({
      hydration: Promise.resolve(),
      getLastAppMode: () => useSettingsStore.getState().settings?.lastAppMode,
      getCurrentMode: () => 'reportcard',
      getSettings: () => useSettingsStore.getState().settings,
    });

    expect(useLiveCaptureStore.getState().appMode).toBe('analyze');
  });

  // #1577: ADR-0146 amendment's one permitted auto-listen — the tail branch
  // runs only after the #1507 boot-mode-unchanged guard passes and only when
  // no restore switch/redirect happened, landing squarely on the still-analyze
  // boot home.
  describe('configured-device auto-listen on the Analyze home (#1577)', () => {
    it('starts listening when landed on analyze with a configured device', async () => {
      useLiveCaptureStore.setState({ appMode: 'analyze', secondaryMeasurement: { status: 'off', deviceName: 'UMIK-1' } });
      useSettingsStore.setState({ settings: settings({ lastAppMode: 'analyze' }) });
      const startSecondaryMeasurement = vi.spyOn(useLiveCaptureStore.getState(), 'startSecondaryMeasurement')
        .mockResolvedValue(undefined);
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      await restoreBootMode({
        hydration: Promise.resolve(),
        getLastAppMode: () => useSettingsStore.getState().settings?.lastAppMode,
        getCurrentMode: () => useLiveCaptureStore.getState().appMode,
        getSettings: () => useSettingsStore.getState().settings,
      });

      expect(useAnalyzeEntryStore.getState().listening).toBe(true);
      expect(startSecondaryMeasurement).toHaveBeenCalledTimes(1);
      expect(logSpy).toHaveBeenCalledWith('analyze-auto-listen', { decision: 'startListening' });
    });

    it('starts listening on the system default input with no device configured, never Settings (#1646)', async () => {
      useLiveCaptureStore.setState({ appMode: 'analyze', secondaryMeasurement: { status: 'off', deviceName: '' } });
      useSettingsStore.setState({ settings: settings({ lastAppMode: 'analyze' }) });
      useAnalyzeEntryStore.setState({ analyzeStage: true });
      const startSecondaryMeasurement = vi.spyOn(useLiveCaptureStore.getState(), 'startSecondaryMeasurement')
        .mockResolvedValue(undefined);
      const openDialog = vi.spyOn(useSettingsStore.getState(), 'openDialog');
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      await restoreBootMode({
        hydration: Promise.resolve(),
        getLastAppMode: () => useSettingsStore.getState().settings?.lastAppMode,
        getCurrentMode: () => useLiveCaptureStore.getState().appMode,
        getSettings: () => useSettingsStore.getState().settings,
      });

      expect(useAnalyzeEntryStore.getState().listening).toBe(true);
      expect(useAnalyzeEntryStore.getState().analyzeStage).toBe(true);
      expect(startSecondaryMeasurement).toHaveBeenCalledTimes(1);
      expect(openDialog).not.toHaveBeenCalled();
      expect(logSpy).toHaveBeenCalledWith('analyze-auto-listen', { decision: 'startListening' });
    });

    it('does not start a second listen when Analyze is already listening', async () => {
      useLiveCaptureStore.setState({ appMode: 'analyze', secondaryMeasurement: { status: 'active', deviceName: 'UMIK-1' } });
      useAnalyzeEntryStore.setState({ listening: true });
      useSettingsStore.setState({ settings: settings({ lastAppMode: 'analyze' }) });
      const startSecondaryMeasurement = vi.spyOn(useLiveCaptureStore.getState(), 'startSecondaryMeasurement')
        .mockResolvedValue(undefined);

      await restoreBootMode({
        hydration: Promise.resolve(),
        getLastAppMode: () => useSettingsStore.getState().settings?.lastAppMode,
        getCurrentMode: () => useLiveCaptureStore.getState().appMode,
        getSettings: () => useSettingsStore.getState().settings,
      });

      expect(startSecondaryMeasurement).not.toHaveBeenCalled();
    });

    it('does not auto-listen when the user navigated away before hydration settled (#1507)', async () => {
      useLiveCaptureStore.setState({ appMode: 'analyze', secondaryMeasurement: { status: 'off', deviceName: 'UMIK-1' } });
      useSettingsStore.setState({ settings: settings({ lastAppMode: 'analyze' }) });
      const startSecondaryMeasurement = vi.spyOn(useLiveCaptureStore.getState(), 'startSecondaryMeasurement')
        .mockResolvedValue(undefined);
      let resolveHydration!: () => void;
      const hydration = new Promise<void>((resolve) => { resolveHydration = resolve; });

      const done = restoreBootMode({
        hydration,
        getLastAppMode: () => useSettingsStore.getState().settings?.lastAppMode,
        getCurrentMode: () => useLiveCaptureStore.getState().appMode,
        getSettings: () => useSettingsStore.getState().settings,
      });
      useLiveCaptureStore.setState({ appMode: 'live' });
      resolveHydration();
      await done;

      expect(startSecondaryMeasurement).not.toHaveBeenCalled();
    });

    it('does not auto-listen when restoreBootMode switches to another mode', async () => {
      useLiveCaptureStore.setState({ appMode: 'analyze', secondaryMeasurement: { status: 'off', deviceName: 'UMIK-1' } });
      useSettingsStore.setState({ settings: settings({ advancedFeaturesEnabled: true, lastAppMode: 'live' }) });
      const startSecondaryMeasurement = vi.spyOn(useLiveCaptureStore.getState(), 'startSecondaryMeasurement')
        .mockResolvedValue(undefined);

      await restoreBootMode({
        hydration: Promise.resolve(),
        getLastAppMode: () => useSettingsStore.getState().settings?.lastAppMode,
        getCurrentMode: () => useLiveCaptureStore.getState().appMode,
        getSettings: () => useSettingsStore.getState().settings,
      });

      expect(useLiveCaptureStore.getState().appMode).toBe('live');
      expect(startSecondaryMeasurement).not.toHaveBeenCalled();
    });
  });
});

// #1618 pinned the real two-phase cold boot (applyInitialMode('analyze') then
// restoreBootMode) with no secondary device configured. #1646 inverts its
// verdict — that boot used to land on the File-mode stage, which was the bug:
// it now lands on Live, listening on the system default input, without the
// Analyze tab's enterAnalyze() and without ever opening Settings. Every `it`
// title contains "no secondary device".
describe('cold Analyze home with no secondary device defaults to Live (#1618, #1646)', () => {
  let enterAnalyze: ReturnType<typeof vi.fn>;
  let listenLive: ReturnType<typeof vi.fn>;
  let startSecondaryMeasurement: ReturnType<typeof vi.fn>;
  let openDialog: ReturnType<typeof vi.fn>;
  let logSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    enterAnalyze = vi.spyOn(useAnalyzeEntryStore.getState(), 'enterAnalyze');
    listenLive = vi.spyOn(useAnalyzeEntryStore.getState(), 'listenLive');
    // Spies persist across tests in this file (no restoreAllMocks) — clear so
    // exact call counts are per-test.
    enterAnalyze.mockClear();
    listenLive.mockClear();
    startSecondaryMeasurement = vi.spyOn(useLiveCaptureStore.getState(), 'startSecondaryMeasurement')
      .mockResolvedValue(undefined);
    openDialog = vi.spyOn(useSettingsStore.getState(), 'openDialog');
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  async function coldBoot(lastAppMode: AppSettings['lastAppMode'] | undefined) {
    useSettingsStore.setState({ settings: settings({ lastAppMode, measurementDeviceName: '' }) });
    useLiveCaptureStore.setState({ secondaryMeasurement: { status: 'off', deviceName: '' } });
    applyInitialMode('analyze');
    await restoreBootMode({
      hydration: Promise.resolve(),
      getLastAppMode: () => useSettingsStore.getState().settings?.lastAppMode,
      getCurrentMode: () => useLiveCaptureStore.getState().appMode,
      getSettings: () => useSettingsStore.getState().settings,
    });
  }

  function expectLiveOnSystemDefaultInput() {
    expect(enterAnalyze).not.toHaveBeenCalled();
    expect(listenLive).toHaveBeenCalledTimes(1);
    expect(startSecondaryMeasurement).toHaveBeenCalledTimes(1);
    expect(openDialog).not.toHaveBeenCalled();
    expect(useLiveCaptureStore.getState().secondaryMeasurement.deviceName).toBe('');
    expect(useAnalyzeEntryStore.getState().listening).toBe(true);
    expect(analyzeModeOf(useAnalyzeEntryStore.getState().listening)).toBe('live');
    expect(useLiveCaptureStore.getState().appMode).toBe('analyze');
  }

  it('fresh install (no lastAppMode) with no secondary device: cold boot lands on Live, never Settings', async () => {
    await coldBoot(undefined);

    expectLiveOnSystemDefaultInput();
  });

  it('persisted analyze lastAppMode with no secondary device: cold boot lands on Live, never Settings', async () => {
    await coldBoot('analyze');

    expectLiveOnSystemDefaultInput();
  });

  it('no secondary device: the cold-boot Analyze stage is the Live RTA, not the File dropzone', async () => {
    await coldBoot('analyze');

    const live = useLiveCaptureStore.getState();
    const entry = useAnalyzeEntryStore.getState();
    expect(entry.analyzeStage).toBe(true);
    expect(analyzeLiveEqView({
      listening: entry.listening, analyzeStage: entry.analyzeStage, appMode: live.appMode,
      secondary: { status: 'active', deviceName: '' },
      override: { ch: { index: 0 } as never, label: 'System default input' },
    }).kind).toBe('room');
    expect(logSpy).toHaveBeenCalledWith('analyze-auto-listen', { decision: 'startListening' });
  });
});

// #1620: mirrors #1618's real two-phase cold boot, but with a configured
// secondary device — in-memory, persisted-only, or both — closing the gap
// where maybeAutoListenAnalyzeHome only read the in-memory name and missed a
// persisted-only device (#1604's "configured" is in-memory OR persisted).
// Every `it` title contains "auto-listen".
describe('cold Analyze home auto-listen with a configured device (#1620)', () => {
  let enterAnalyze: ReturnType<typeof vi.fn>;
  let listenLive: ReturnType<typeof vi.fn>;
  let startSecondaryMeasurement: ReturnType<typeof vi.fn>;
  let openDialog: ReturnType<typeof vi.fn>;
  let logSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    enterAnalyze = vi.spyOn(useAnalyzeEntryStore.getState(), 'enterAnalyze');
    listenLive = vi.spyOn(useAnalyzeEntryStore.getState(), 'listenLive');
    // Spies persist across tests in this file (no restoreAllMocks) — clear so
    // exact call counts are per-test.
    enterAnalyze.mockClear();
    listenLive.mockClear();
    startSecondaryMeasurement = vi.spyOn(useLiveCaptureStore.getState(), 'startSecondaryMeasurement')
      .mockResolvedValue(undefined);
    openDialog = vi.spyOn(useSettingsStore.getState(), 'openDialog');
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  async function coldBoot(
    lastAppMode: AppSettings['lastAppMode'] | undefined,
    inMemoryName: string,
    persistedName: string,
  ) {
    useSettingsStore.setState({ settings: settings({ lastAppMode, measurementDeviceName: persistedName }) });
    useLiveCaptureStore.setState({ secondaryMeasurement: { status: 'off', deviceName: inMemoryName } });
    applyInitialMode('analyze');
    await restoreBootMode({
      hydration: Promise.resolve(),
      getLastAppMode: () => useSettingsStore.getState().settings?.lastAppMode,
      getCurrentMode: () => useLiveCaptureStore.getState().appMode,
      getSettings: () => useSettingsStore.getState().settings,
    });
  }

  it('auto-listen: cold boot with a configured in-memory device starts listening without the entry dialog', async () => {
    await coldBoot('analyze', 'UMIK-1', 'UMIK-1');

    expect(listenLive).toHaveBeenCalledTimes(1);
    expect(startSecondaryMeasurement).toHaveBeenCalledTimes(1);
    expect(enterAnalyze).not.toHaveBeenCalled();
    expect(openDialog).not.toHaveBeenCalled();
    expect(useAnalyzeEntryStore.getState().listening).toBe(true);
    expect(useLiveCaptureStore.getState().appMode).toBe('analyze');
    expect(logSpy).toHaveBeenCalledWith('analyze-auto-listen', { decision: 'startListening' });
  });

  it('auto-listen: cold boot with only a persisted device name still starts listening and adopts the name', async () => {
    await coldBoot('analyze', '', 'UMIK-1');

    expect(startSecondaryMeasurement).toHaveBeenCalledTimes(1);
    expect(useAnalyzeEntryStore.getState().listening).toBe(true);
    expect(openDialog).not.toHaveBeenCalled();
    expect(useLiveCaptureStore.getState().secondaryMeasurement.deviceName).toBe('UMIK-1');
    expect(logSpy).toHaveBeenCalledWith('analyze-auto-listen', { decision: 'startListening' });
  });

  it('auto-listen: analyzeLiveEqView returns the live kind, not file, after a configured cold boot', async () => {
    await coldBoot('analyze', 'UMIK-1', 'UMIK-1');

    const entry = useAnalyzeEntryStore.getState();
    const live = useLiveCaptureStore.getState();
    const notice = analyzeLiveEqView({
      listening: entry.listening,
      analyzeStage: entry.analyzeStage,
      appMode: live.appMode,
      secondary: live.secondaryMeasurement,
      override: null,
    });
    expect(notice.kind).not.toBe('file');
    expect(notice.kind).not.toBe('hidden');
    expect(notice.kind).toBe('notice');

    useLiveCaptureStore.setState({ secondaryMeasurement: { status: 'active', deviceName: 'UMIK-1' } });
    const room = analyzeLiveEqView({
      listening: useAnalyzeEntryStore.getState().listening,
      analyzeStage: useAnalyzeEntryStore.getState().analyzeStage,
      appMode: useLiveCaptureStore.getState().appMode,
      secondary: useLiveCaptureStore.getState().secondaryMeasurement,
      override: OVERRIDE,
    });
    expect(room.kind).toBe('room');
  });

  it('auto-listen: fresh install (no lastAppMode) with a configured device starts listening', async () => {
    await coldBoot(undefined, 'UMIK-1', 'UMIK-1');

    expect(startSecondaryMeasurement).toHaveBeenCalledTimes(1);
  });
});

// Record tab (decisions B, C, D, K): a full stage workspace. Entering it starts
// the track monitor lazily; leaving it never stops the monitor or the take.
describe('Record tab', () => {
  const RECORD_ON = resolveFeatureFlags({ SOUND_BUDDY_FEATURES: 'record' });
  const FREE = { tier: 'free', status: 'none' } as const;
  const PRO = { tier: 'pro', status: 'valid' } as const;
  const REAL = (() => {
    const s = useRecordTakeStore.getState();
    return { ensureMonitor: s.ensureMonitor, suspendMonitor: s.suspendMonitor, hydrate: s.hydrate };
  })();
  let calls: string[];
  let ensureMonitor: Mock<() => Promise<void>>;
  let suspendMonitor: Mock<() => Promise<void>>;
  let hydrate: Mock<() => Promise<void>>;

  beforeEach(() => {
    calls = [];
    ensureMonitor = vi.fn(async () => { calls.push('ensureMonitor'); });
    suspendMonitor = vi.fn(async () => { calls.push('suspendMonitor'); });
    hydrate = vi.fn(async () => { calls.push('hydrate'); });
    useRecordTakeStore.setState({ phase: 'idle', ensureMonitor, suspendMonitor, hydrate });
    useSettingsStore.setState({ settings: settings(), featureFlags: RECORD_ON });
    useLicensingStore.setState({ licenseStatus: null });
  });

  afterEach(() => {
    useRecordTakeStore.setState({ phase: 'idle', ...REAL });
    useLicensingStore.setState({ licenseStatus: null });
  });

  function recordIpcSpies() {
    return [
      vi.spyOn(mock.api, 'startRecordTake'),
      vi.spyOn(mock.api, 'stopRecordTake'),
      vi.spyOn(mock.api, 'startRecordMonitor'),
      vi.spyOn(mock.api, 'stopRecordMonitor'),
    ];
  }

  describe('switchMode', () => {
    it('lands on #tab-record with body.record-active and starts the monitor once', () => {
      switchMode('record');

      expect(useLiveCaptureStore.getState().appMode).toBe('record');
      expect(bodyClassList.contains('record-active')).toBe(true);
      expect(elements['tab-record'].classList.contains('active')).toBe(true);
      expect(ensureMonitor).toHaveBeenCalledTimes(1);
    });

    it('persists record as the last mode and leaves a screen breadcrumb', () => {
      const update = vi.spyOn(mock.api, 'updateSettings');
      const event = vi.spyOn(mock.api, 'recordAppEvent');

      switchMode('record');

      expect(update).toHaveBeenCalledWith({ lastAppMode: 'record' });
      expect(event).toHaveBeenCalledWith('screen.record');
    });

    it('does not start the monitor on the synchronous boot paint', () => {
      switchMode('record', { boot: true });
      expect(useLiveCaptureStore.getState().appMode).toBe('record');
      expect(ensureMonitor).not.toHaveBeenCalled();
    });

    it('leaving for another workspace or Analyze drops record-active and never stops the monitor or the take', () => {
      const spies = recordIpcSpies();
      switchMode('record');
      switchMode('recent');
      expect(bodyClassList.contains('record-active')).toBe(false);
      switchMode('record');
      showAnalyzeStage();
      expect(bodyClassList.contains('record-active')).toBe(false);
      switchMode('record');
      void enterAnalyzeFromTab();
      expect(bodyClassList.contains('record-active')).toBe(false);

      expect(suspendMonitor).not.toHaveBeenCalled();
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    });

    it('keeps a running take untouched across Record to Analyze to Record', () => {
      useRecordTakeStore.setState({ phase: 'recording', startedAt: 1234 });
      const spies = recordIpcSpies();

      for (let i = 0; i < 3; i += 1) {
        switchMode('record');
        showAnalyzeStage();
      }
      switchMode('record');

      expect(useRecordTakeStore.getState().phase).toBe('recording');
      expect(useRecordTakeStore.getState().startedAt).toBe(1234);
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
      expect(suspendMonitor).not.toHaveBeenCalled();
    });

    it('redirects to the Analyze stage with the record flag off and no take running', () => {
      useSettingsStore.setState({ featureFlags: ALL_FEATURE_FLAGS_OFF });

      switchMode('record');

      expect(useLiveCaptureStore.getState().appMode).toBe('analyze');
      expect(bodyClassList.contains('record-active')).toBe(false);
      expect(ensureMonitor).not.toHaveBeenCalled();
    });

    it('still lands on Record with the flag off while a take is running, so Stop stays reachable', () => {
      useSettingsStore.setState({ featureFlags: ALL_FEATURE_FLAGS_OFF });
      useRecordTakeStore.setState({ phase: 'recording' });

      switchMode('record');

      expect(useLiveCaptureStore.getState().appMode).toBe('record');
    });

    it('lands a known Free user on the Analyze stage instead of the hidden tab', () => {
      useLicensingStore.setState({ licenseStatus: FREE });

      switchMode('record');

      expect(useLiveCaptureStore.getState().appMode).toBe('analyze');
      expect(ensureMonitor).not.toHaveBeenCalled();
    });

    it('lets a Pro user, or one whose license is still loading, onto the tab', () => {
      useLicensingStore.setState({ licenseStatus: PRO });
      switchMode('record');
      expect(useLiveCaptureStore.getState().appMode).toBe('record');

      showAnalyzeStage();
      useLicensingStore.setState({ licenseStatus: null });
      switchMode('record');
      expect(useLiveCaptureStore.getState().appMode).toBe('record');
    });

    it('keeps a lapsed user on the tab while their take is still running (the Pro gate holds)', () => {
      useLicensingStore.setState({ licenseStatus: FREE });
      useRecordTakeStore.setState({ phase: 'recording' });

      switchMode('record');

      expect(useLiveCaptureStore.getState().appMode).toBe('record');
    });
  });

  describe('restoreBootMode', () => {
    it('restores a saved record tab for a Simple mode user', async () => {
      useSettingsStore.setState({ settings: settings({ advancedFeaturesEnabled: false, lastAppMode: 'record' }) });

      await restoreBootMode({
        hydration: Promise.resolve(),
        getLastAppMode: () => useSettingsStore.getState().settings?.lastAppMode,
        getCurrentMode: () => useLiveCaptureStore.getState().appMode,
        getSettings: () => useSettingsStore.getState().settings,
      });

      expect(useLiveCaptureStore.getState().appMode).toBe('record');
    });

    it('lands a known Free user whose last tab was Record on the Analyze stage', async () => {
      useLicensingStore.setState({ licenseStatus: FREE });
      useLiveCaptureStore.setState({ appMode: 'reportcard' });
      useSettingsStore.setState({ settings: settings({ lastAppMode: 'record' }) });

      await restoreBootMode({
        hydration: Promise.resolve(),
        getLastAppMode: () => useSettingsStore.getState().settings?.lastAppMode,
        getCurrentMode: () => useLiveCaptureStore.getState().appMode,
        getSettings: () => useSettingsStore.getState().settings,
      });

      expect(useLiveCaptureStore.getState().appMode).toBe('analyze');
    });
  });

  describe('installRecordTabGuard', () => {
    it('turning the record setting off on the Record tab suspends the monitor, then lands on Analyze', () => {
      switchMode('record');
      const stop = installRecordTabGuard();
      try {
        useSettingsStore.setState({ featureFlags: ALL_FEATURE_FLAGS_OFF });
        expect(calls).toEqual(['ensureMonitor', 'suspendMonitor']);
        expect(useLiveCaptureStore.getState().appMode).toBe('analyze');
        expect(bodyClassList.contains('record-active')).toBe(false);
      } finally {
        stop();
      }
    });

    it('keeps the tab while a take runs with the setting off, and leaves once the take ends', () => {
      useRecordTakeStore.setState({ phase: 'recording' });
      switchMode('record');
      const stop = installRecordTabGuard();
      try {
        useSettingsStore.setState({ featureFlags: ALL_FEATURE_FLAGS_OFF });
        expect(useLiveCaptureStore.getState().appMode).toBe('record');
        expect(suspendMonitor).not.toHaveBeenCalled();

        useRecordTakeStore.setState({ phase: 'stopping' });
        expect(useLiveCaptureStore.getState().appMode).toBe('record');

        useRecordTakeStore.setState({ phase: 'idle' });
        expect(useLiveCaptureStore.getState().appMode).toBe('analyze');
        expect(suspendMonitor).toHaveBeenCalledTimes(1);
      } finally {
        stop();
      }
    });

    it('suspends the monitor but leaves the current tab alone when the flag goes off elsewhere', () => {
      switchMode('recent');
      const stop = installRecordTabGuard();
      try {
        useSettingsStore.setState({ featureFlags: ALL_FEATURE_FLAGS_OFF });
        expect(suspendMonitor).toHaveBeenCalledTimes(1);
        expect(useLiveCaptureStore.getState().appMode).toBe('recent');
        // Further notifications while still unavailable do not suspend again.
        useSettingsStore.setState({ settings: settings({ mixerTabEnabled: false }) });
        expect(suspendMonitor).toHaveBeenCalledTimes(1);
      } finally {
        stop();
      }
    });

    it('leaves the Record tab once the first license check reports Free', () => {
      switchMode('record');
      const stop = installRecordTabGuard();
      try {
        useLicensingStore.setState({ licenseStatus: FREE });
        expect(useLiveCaptureStore.getState().appMode).toBe('analyze');
        expect(suspendMonitor).toHaveBeenCalledTimes(1);
      } finally {
        stop();
      }
    });

    it('stays on the Record tab when the license check reports Pro', () => {
      switchMode('record');
      const stop = installRecordTabGuard();
      try {
        useLicensingStore.setState({ licenseStatus: PRO });
        expect(useLiveCaptureStore.getState().appMode).toBe('record');
        expect(suspendMonitor).not.toHaveBeenCalled();
      } finally {
        stop();
      }
    });

    it('stops reacting after unsubscribe', () => {
      switchMode('record');
      const stop = installRecordTabGuard();
      stop();
      useSettingsStore.setState({ featureFlags: ALL_FEATURE_FLAGS_OFF });
      expect(useLiveCaptureStore.getState().appMode).toBe('record');
      expect(suspendMonitor).not.toHaveBeenCalled();
    });
  });

  describe('installRecordHydration', () => {
    function deferred() {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => { resolve = r; });
      return { promise, resolve };
    }

    it('hydrates once renderer hydration settles with the record flag on', async () => {
      const gate = deferred();
      const done = installRecordHydration(gate.promise);
      expect(hydrate).not.toHaveBeenCalled();
      gate.resolve();
      await done.ready;
      expect(hydrate).toHaveBeenCalledTimes(1);
      done.stop();
    });

    it('waits for the flag when it is off, then hydrates exactly once', async () => {
      useSettingsStore.setState({ featureFlags: ALL_FEATURE_FLAGS_OFF });
      const done = installRecordHydration(Promise.resolve());
      await done.ready;
      expect(hydrate).not.toHaveBeenCalled();

      useSettingsStore.setState({ featureFlags: RECORD_ON });
      useSettingsStore.setState({ featureFlags: ALL_FEATURE_FLAGS_OFF });
      useSettingsStore.setState({ featureFlags: RECORD_ON });
      await Promise.resolve();
      expect(hydrate).toHaveBeenCalledTimes(1);
      done.stop();
    });

    it('never hydrates before renderer hydration settles, even if the flag turns on first', async () => {
      useSettingsStore.setState({ featureFlags: ALL_FEATURE_FLAGS_OFF });
      const gate = deferred();
      const done = installRecordHydration(gate.promise);
      useSettingsStore.setState({ featureFlags: RECORD_ON });
      await Promise.resolve();
      expect(hydrate).not.toHaveBeenCalled();
      gate.resolve();
      await done.ready;
      expect(hydrate).toHaveBeenCalledTimes(1);
      done.stop();
    });

    it('starts the monitor after hydrating when the user is already on the Record tab', async () => {
      switchMode('record');
      calls = [];
      const done = installRecordHydration(Promise.resolve());
      await done.ready;
      await Promise.resolve();
      expect(calls).toEqual(['hydrate', 'ensureMonitor']);
      done.stop();
    });

    it('does not start the monitor after hydrating on another tab', async () => {
      switchMode('recent');
      const done = installRecordHydration(Promise.resolve());
      await done.ready;
      await Promise.resolve();
      expect(hydrate).toHaveBeenCalledTimes(1);
      expect(ensureMonitor).not.toHaveBeenCalled();
      done.stop();
    });

    it('logs and carries on when hydrate fails', async () => {
      hydrate.mockRejectedValueOnce(Object.assign(new Error('boom'), { code: 'E_TEST' }));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const done = installRecordHydration(Promise.resolve());
      await done.ready;
      await Promise.resolve();
      expect(warn).toHaveBeenCalledWith('record-hydrate', expect.objectContaining({ code: 'E_TEST' }));
      done.stop();
    });

    it('logs the error name when a failed hydrate carries no code', async () => {
      hydrate.mockRejectedValueOnce(new TypeError('boom'));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const done = installRecordHydration(Promise.resolve());
      await done.ready;
      expect(warn).toHaveBeenCalledWith('record-hydrate', { code: 'TypeError' });
      expect(ensureMonitor).not.toHaveBeenCalled();
      done.stop();
    });

    it('stop() before renderer hydration settles never hydrates or subscribes', async () => {
      const gate = deferred();
      const done = installRecordHydration(gate.promise);
      done.stop();
      gate.resolve();
      await done.ready;
      useSettingsStore.setState({ featureFlags: RECORD_ON });
      await Promise.resolve();
      expect(hydrate).not.toHaveBeenCalled();
    });

    it('stop() before the flag turns on cancels the pending hydrate', async () => {
      useSettingsStore.setState({ featureFlags: ALL_FEATURE_FLAGS_OFF });
      const done = installRecordHydration(Promise.resolve());
      await done.ready;
      done.stop();
      useSettingsStore.setState({ featureFlags: RECORD_ON });
      await Promise.resolve();
      expect(hydrate).not.toHaveBeenCalled();
    });
  });
});
