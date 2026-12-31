// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, afterEach, beforeAll, vi } from 'vitest';
import { useMixerStore } from './mixerStore';
import { installStoreBridge, type RendererStores } from './bridge';
import { useLicensingStore } from './licensingStore';
import { useSettingsStore } from './settingsStore';
import { useAnalysisStore } from './analysisStore';
import { useSpectrumStore } from './spectrumStore';
import { useLiveCaptureStore } from './liveCaptureStore';
import { useSceneDiffStore } from './sceneDiffStore';
import { useIdealProfilesStore } from './idealProfilesStore';
import { useRigStore } from './rigStore';
import { useSoundcheckStore } from './soundcheckStore';
import { useSessionMixStore } from './sessionMixStore';
import { useRingoutStore } from './ringoutStore';
import { useAnalyzeEntryStore } from './analyzeEntryStore';
import { useMixerListenStore } from './mixerListenStore';
import { useRecordTakeStore } from './recordTakeStore';
import { useRecordPrintStore } from './recordPrintStore';
import { ALL_FEATURE_FLAGS_OFF } from '../../../electron/feature-flags';
import { createMockSoundBuddy } from '../mock-sound-buddy';
import { spectrumTransport, type SpectrumTransport } from '../spectrum-transport';
import type { IdealCurvesApi } from '../ideal-profiles';
import type { AppSettings } from '../../../electron/ipc/api';

const ORIGINAL_STOP_LISTENING = useAnalyzeEntryStore.getState().stopListening;

// ideal-curves is a plain classic script (window.idealCurves / module.exports)
// — idealProfilesStore's default deps read it off window, same as the running app.
const curves = require('../../ideal-curves.js') as IdealCurvesApi;
// grading is a plain classic script (window.grading / module.exports) — the
// #266 settings→CONFIG sync subscription in bridge.ts reads it off window,
// same as the running app.
const grading = require('../../grading.js') as {
  getGradingProfile(): { id: string; label: string };
  setGradingProfile(id: string): void;
  setRubricOverrides(overrides: unknown): void;
  getRubricOverrides(): Record<string, number>;
  CONFIG: { rms: { acceptableMin: number }; bandBalance: { severeHotDiff: number } };
};

// installStoreBridge()'s cross-store subscription install (guarded by the
// module-level crossStoreSubscriptionInstalled flag) binds the DEFAULT
// liveCapture store instance's IPC listeners exactly once — it reads
// window.soundBuddy via getSoundBuddy(), so it must exist before the first
// installStoreBridge() call in this file.
const bridgeMock = createMockSoundBuddy();

beforeAll(() => {
  (globalThis as { window?: unknown }).window = {
    soundBuddy: bridgeMock.api,
    idealCurves: curves,
    grading,
  };
});

afterEach(() => {
  useAnalysisStore.setState({
    currentAnalysis: null,
    isAnalyzing: false,
    status: 'idle',
    analysisProgress: null,
    analysisError: null,
    selectedFilePath: null,
    historySummary: null,
    liveSource: null,
  });
  useSpectrumStore.setState({
    spectrumData: null,
    bands: {},
    spectralCentroid: null,
    rolloff: null,
    idealProfile: null,
    isAutoProfile: false,
  });
  useLiveCaptureStore.setState({
    liveWindows: [], measurementSource: null, channelConfig: [],
    secondaryMeasurement: { status: 'off', deviceName: '' },
  });
  useSceneDiffStore.setState({
    status: 'idle',
    scenePaths: [],
    diff: null,
    nameA: null,
    nameB: null,
    sceneError: null,
  });
  useSettingsStore.setState({ settings: null, settingsError: null, dialogOpen: false });
  useAnalyzeEntryStore.setState({ listening: false, stopListening: ORIGINAL_STOP_LISTENING });
  useAnalysisStore.setState({ isAnalyzing: false, historySummary: null });
  useIdealProfilesStore.setState({
    selectedId: '',
    customProfiles: [],
    editor: useIdealProfilesStore.getInitialState().editor,
  });
  // #266 — reset grading.js's shared CONFIG singleton so a profile switch in
  // one test never leaks into the next.
  grading.setGradingProfile('casual');
  grading.setRubricOverrides(null);
});

describe('installStoreBridge', () => {
  it('installs all ten stores on the injected target and returns them', () => {
    const target: { rendererStores?: RendererStores } = {};

    const stores = installStoreBridge(target);

    expect(stores.licensing).toBe(useLicensingStore);
    expect(stores.settings).toBe(useSettingsStore);
    expect(stores.analysis).toBe(useAnalysisStore);
    expect(stores.spectrum).toBe(useSpectrumStore);
    expect(stores.liveCapture).toBe(useLiveCaptureStore);
    expect(stores.idealProfiles).toBe(useIdealProfilesStore);
    expect(stores.rig).toBe(useRigStore);
    expect(stores.soundcheck).toBe(useSoundcheckStore);
    expect(stores.ringout).toBe(useRingoutStore);
    expect(stores.directory).toBeDefined();
    expect(target.rendererStores).toBe(stores);
  });

  it('installs the session mixer store (ADR-0173) for the Session tab and e2e specs', () => {
    const target: { rendererStores?: RendererStores } = {};
    expect(installStoreBridge(target).sessionMix).toBe(useSessionMixStore);
  });

  it('installs the Mixer store so e2e specs can feed it fixtures', () => {
    const target: { rendererStores?: RendererStores } = {};
    expect(installStoreBridge(target).mixer).toBe(useMixerStore);
  });

  it('#1825 feeds an already-running board capture into the mixerListen extractor only with the flag on, and clears on stop', () => {
    vi.useFakeTimers();
    try {
      installStoreBridge({});
      const tick = () => useLiveCaptureStore.setState({ lastLiveChannels: [{ name: 'Main', peak: -10, rms: -20, bands: {} }] });
      useLiveCaptureStore.setState({ isCapturing: true });
      tick();
      vi.advanceTimersByTime(1000);
      tick();
      expect(useMixerListenStore.getState().snapshots).toEqual({});

      useSettingsStore.setState({ featureFlags: { ...ALL_FEATURE_FLAGS_OFF, mixerListen: true } });
      tick();
      vi.advanceTimersByTime(1000);
      tick();
      expect(useMixerListenStore.getState().snapshots['main:0'].features.crestDb).toBeCloseTo(10, 10);

      useLiveCaptureStore.setState({ isCapturing: false });
      expect(useMixerListenStore.getState().snapshots).toEqual({});
    } finally {
      vi.useRealTimers();
      useSettingsStore.setState({ featureFlags: ALL_FEATURE_FLAGS_OFF });
      useLiveCaptureStore.setState({ isCapturing: false, lastLiveChannels: null });
    }
  });

  it('installs the spectrumTransport singleton on the injected target', () => {
    const target: { rendererStores?: RendererStores; spectrumTransport?: SpectrumTransport } = {};

    installStoreBridge(target);

    expect(target.spectrumTransport).toBe(spectrumTransport);
  });

  it('exposes getState/subscribe on the installed target', () => {
    const target: { rendererStores?: RendererStores } = {};

    installStoreBridge(target);

    expect(target.rendererStores!.licensing.getState().isLicensed).toBe(false);
    expect(typeof target.rendererStores!.settings.subscribe).toBe('function');
  });

  it('wires currentAnalysis changes through to the spectrum store', () => {
    installStoreBridge({});

    useAnalysisStore.getState().setAnalysisFromEvent({ type: 'stats', data: { spectrum: { bands: { bass: -3 } } } });

    expect(useSpectrumStore.getState().spectrumData).toEqual({ bands: { bass: -3 } });
  });

  it('clearing currentAnalysis clears the spectrum store', () => {
    installStoreBridge({});
    useAnalysisStore.getState().setAnalysisFromEvent({ type: 'stats', data: { spectrum: { bands: { bass: -3 } } } });

    useAnalysisStore.getState().clearAnalysis();

    expect(useSpectrumStore.getState().spectrumData).toBeNull();
  });

  it('clearAnalysis (#264) also clears a stale scene-file comparison, since SceneChanges renders alongside whatever report card is showing', () => {
    installStoreBridge({});
    useAnalysisStore.setState({ status: 'done' });
    useSceneDiffStore.setState({
      status: 'done',
      scenePaths: ['/scenes/before.scn', '/scenes/after.scn'],
      diff: { changes: [], summary: '0 changes found', bySection: { channels: [], dcas: [], main: [] } },
      nameA: 'Before',
      nameB: 'After',
      sceneError: null,
    });

    useAnalysisStore.getState().clearAnalysis();

    expect(useSceneDiffStore.getState().status).toBe('idle');
    expect(useSceneDiffStore.getState().scenePaths).toEqual([]);
    expect(useSceneDiffStore.getState().nameA).toBeNull();
  });

  it('does not clear an in-progress scene comparison on transitions that are not a Clear (e.g. a fresh analysis starting)', () => {
    installStoreBridge({});
    useSceneDiffStore.setState({ status: 'one-loaded', scenePaths: ['/scenes/before.scn'] });

    useAnalysisStore.getState().selectFile('/tmp/service.wav');
    void useAnalysisStore.getState().startAnalysis('/tmp/service.wav');

    expect(useSceneDiffStore.getState().status).toBe('one-loaded');
    expect(useSceneDiffStore.getState().scenePaths).toEqual(['/scenes/before.scn']);
  });

  it('binds the Analyze record inputs\' monitor and take-playback events once (#1844)', () => {
    installStoreBridge({});
    installStoreBridge({});
    useRecordTakeStore.setState({ playback: 'playing', monitorError: null });

    bridgeMock.emit('onRecordMonitorEvent', { type: 'error', device: '3', error: 'gone' });
    bridgeMock.emit('onTakePlaybackEvent', { type: 'ended' });

    expect(useRecordTakeStore.getState()).toMatchObject({ monitorError: 'gone', playback: 'stopped' });
    expect(bridgeMock.calls.filter((c) => c.method === 'onRecordMonitorEvent')).toHaveLength(1);
    useRecordTakeStore.setState(useRecordTakeStore.getInitialState());
  });

  it('binds the processed print events once (ADR-0174)', () => {
    installStoreBridge({});
    installStoreBridge({});

    bridgeMock.emit('onRecordPrintEvent', { type: 'warning', message: 'Kept the current mix.' });

    expect(useRecordPrintStore.getState().status.warning).toBe('Kept the current mix.');
    expect(bridgeMock.calls.filter((c) => c.method === 'onRecordPrintEvent')).toHaveLength(1);
    useRecordPrintStore.setState(useRecordPrintStore.getInitialState());
  });

  it('installs the cross-store subscription at most once across repeated calls', () => {
    installStoreBridge({});
    installStoreBridge({});

    // Spy on the specific action the analysis→spectrum subscription calls
    // (rather than counting every spectrumStore fire) since a single analysis
    // change now legitimately touches spectrumStore twice — once via this
    // subscription, once via the analysis→idealProfiles→spectrum glue below.
    const spy = vi.spyOn(useSpectrumStore.getState(), 'setSpectrumFromAnalysis');

    useAnalysisStore.getState().setAnalysisFromEvent({ type: 'stats', data: { spectrum: { bands: { bass: -1 } } } });

    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('wires liveCaptureStore.liveWindows through to analysisStore.liveSource', () => {
    installStoreBridge({});

    useLiveCaptureStore.setState({
      liveWindows: [{
        type: 'window', window: 1, ts: 0, masking: [],
        channels: [{ index: 0, name: 'Main', rms: -18, peak: -6, clipping: false, centroid: 1200, rolloff: 8000, bands: { sub_bass: -50, bass: -20, low_mid: -22, mid: -16, high_mid: -25, presence: -30, brilliance: -60 } }],
      }],
    });

    const source = useAnalysisStore.getState().liveSource as { filename: string } | null;
    expect(source?.filename).toBe('Live capture — Main (window #1)');
  });

  it('clears analysisStore.liveSource once liveWindows empties out', () => {
    installStoreBridge({});
    useLiveCaptureStore.setState({
      liveWindows: [{
        type: 'window', window: 1, ts: 0, masking: [],
        channels: [{ index: 0, name: 'Main', rms: -1, peak: -1, clipping: false, centroid: 1, rolloff: 1, bands: {} }],
      }],
    });
    expect(useAnalysisStore.getState().liveSource).not.toBeNull();

    useLiveCaptureStore.getState().clearLiveWindows();

    expect(useAnalysisStore.getState().liveSource).toBeNull();
  });

  it('re-derives analysisStore.liveSource from the current liveWindows when measurementSource changes', () => {
    installStoreBridge({});
    useLiveCaptureStore.setState({
      liveWindows: [{
        type: 'window', window: 1, ts: 0, masking: [],
        channels: [
          { index: 0, name: 'Main', rms: -1, peak: -1, clipping: false, centroid: 1, rolloff: 1, bands: {} },
          { index: 1, name: 'Vocals', rms: -18, peak: -6, clipping: true, centroid: 1800, rolloff: 8000, bands: {} },
        ],
      }],
    });
    expect((useAnalysisStore.getState().liveSource as { filename: string } | null)?.filename)
      .toBe('Live capture — Main (window #1)');

    useLiveCaptureStore.setState({ measurementSource: 1 });

    const source = useAnalysisStore.getState().liveSource as { filename: string } | null;
    expect(source?.filename).toBe('Live capture — Vocals (window #1)');
  });

  it('re-derives analysisStore.liveSource from the current liveWindows when channelConfig changes', () => {
    installStoreBridge({});
    useLiveCaptureStore.setState({
      liveWindows: [{
        type: 'window', window: 1, ts: 0, masking: [],
        channels: [{ index: 0, name: 'Main', rms: -1, peak: -1, clipping: false, centroid: 1, rolloff: 1, bands: {} }],
      }],
    });
    expect((useAnalysisStore.getState().liveSource as { filename: string } | null)?.filename)
      .toBe('Live capture — Main (window #1)');

    useLiveCaptureStore.setState({ channelConfig: [{ kind: 'mono', a: 0, b: 1, label: 'Crowd Mic' }] });

    const source = useAnalysisStore.getState().liveSource as { filename: string } | null;
    expect(source?.filename).toBe('Live capture — Crowd Mic (window #1)');
  });

  it('uses the strip label from channelConfig when measurementSource selects a labeled strip', () => {
    installStoreBridge({});
    useLiveCaptureStore.setState({
      channelConfig: [
        { kind: 'mono', a: 0, b: 1 },
        { kind: 'mono', a: 1, b: 2, label: 'Crowd Mic' },
      ],
    });
    useLiveCaptureStore.setState({
      liveWindows: [{
        type: 'window', window: 1, ts: 0, masking: [],
        channels: [
          { index: 0, name: 'Main', rms: -1, peak: -1, clipping: false, centroid: 1, rolloff: 1, bands: {} },
          { index: 1, name: 'Vocals', rms: -18, peak: -6, clipping: true, centroid: 1800, rolloff: 8000, bands: {} },
        ],
      }],
      measurementSource: 1,
    });

    const source = useAnalysisStore.getState().liveSource as { filename: string } | null;
    expect(source?.filename).toBe('Live capture — Crowd Mic (window #1)');
  });

  const APP_SETTINGS: AppSettings = {
    idealProfile: 'flat',
    customIdealProfiles: [],
    storageDir: '',
    rigs: [],
    activeRigId: null,
    usageSignalEnabled: false,
    channelLabels: {},
    channelGroups: {},
    inputInstrumentProfiles: {},
    crashReportingEnabled: false,
    liveAdjustmentsEnabled: false,
    vocalAutoEqEnabled: false,
    vocalAutoEqConsoleWriteEnabled: false,
    virtualSoundcheckApplyEnabled: false,
    vocalProfiles: [],
    advancedFeaturesEnabled: true,
    lineCheckCalibrationEnabled: false,
    shareChurchName: '',
    weeklyReminderEnabled: false,
    weeklyReminderServiceDay: 0,
    liveEqPaneWidth: 360,
    measurementDeviceName: '',
    gradingProfile: 'casual', gradingRubric: {},
    consoleNetworkConsentGranted: false,
    soundcheckBuses: [],
    splCalibrationOffsetDb: null, mixerAttentionCap: 3, mixerCloudAssistEnabled: false, mixerLocalAssistEnabled: false, mixerCloudAssistBinaryPath: '', mixerLocalAssistEndpoint: '', mixerLocalAssistModel: '', mixerTabEnabled: true, multitrackRecordEnabled: false, featureFlagOverrides: {}, recordRigs: [], recordTracks: { tracks: [], rigId: null }, lastAppMode: '',
  };

  it('seeds idealProfilesStore from settings once they first load, and pushes the resolved profile into spectrumStore', () => {
    installStoreBridge({});

    useSettingsStore.setState({ settings: APP_SETTINGS });

    expect(useIdealProfilesStore.getState().selectedId).toBe('flat');
    expect(useSpectrumStore.getState().idealProfile).toEqual(expect.objectContaining({ id: 'flat' }));
  });

  it('#266 — syncs grading.js CONFIG to the casual profile on first settings load', () => {
    installStoreBridge({});

    useSettingsStore.setState({ settings: APP_SETTINGS });

    expect(grading.getGradingProfile().id).toBe('casual');
  });

  it('#266 — switching gradingProfile to broadcast shifts grading.js CONFIG, and switching back restores it', () => {
    installStoreBridge({});
    useSettingsStore.setState({ settings: APP_SETTINGS });

    useSettingsStore.setState({ settings: { ...APP_SETTINGS, gradingProfile: 'broadcast' } });

    expect(grading.getGradingProfile().id).toBe('broadcast');
    expect(grading.CONFIG.rms.acceptableMin).toBe(-18);

    useSettingsStore.setState({ settings: { ...APP_SETTINGS, gradingProfile: 'casual' } });

    expect(grading.getGradingProfile().id).toBe('casual');
    expect(grading.CONFIG.rms.acceptableMin).toBe(-20);
  });

  it('syncs grading.js rubric overrides from settings.gradingRubric, and {} clears them', () => {
    installStoreBridge({});
    useSettingsStore.setState({ settings: { ...APP_SETTINGS, gradingRubric: { 'bandBalance.severeHotDiff': 22 } } });

    expect(grading.CONFIG.bandBalance.severeHotDiff).toBe(22);
    expect(grading.getRubricOverrides()).toEqual({ 'bandBalance.severeHotDiff': 22 });

    useSettingsStore.setState({ settings: { ...APP_SETTINGS, gradingRubric: {} } });

    expect(grading.CONFIG.bandBalance.severeHotDiff).toBe(15);
  });

  it('rubric overrides survive a strictness-profile switch and vice versa', () => {
    installStoreBridge({});
    useSettingsStore.setState({ settings: { ...APP_SETTINGS, gradingRubric: { 'rms.acceptableMin': -30 } } });
    useSettingsStore.setState({ settings: { ...APP_SETTINGS, gradingRubric: { 'rms.acceptableMin': -30 }, gradingProfile: 'broadcast' } });

    expect(grading.getGradingProfile().id).toBe('broadcast');
    expect(grading.CONFIG.rms.acceptableMin).toBe(-30);
    expect(grading.CONFIG.bandBalance.severeHotDiff).toBe(13);
  });

  it('attaches the live grading baseline (worship service on Auto) to the derived live source', () => {
    installStoreBridge({});
    useLiveCaptureStore.setState({
      liveWindows: [{
        type: 'window', window: 1, ts: 0, masking: [],
        channels: [{ index: 0, name: 'Main', rms: -18, peak: -6, clipping: false, centroid: 1800, rolloff: 8000,
          bands: { sub_bass: -50, bass: -20, low_mid: -22, mid: -14, high_mid: -24, presence: -30, brilliance: -60 } }],
      }],
    });

    const source = useAnalysisStore.getState().liveSource as { baseline?: { label: string; isAuto?: boolean } } | null;
    expect(source?.baseline?.label).toBe('Worship – Classic');
    expect(source?.baseline?.isAuto).toBe(true);
  });

  it('re-baselines the live source in place when the ideal-curve selection changes, keeping the source otherwise intact', () => {
    installStoreBridge({});
    useAnalysisStore.getState().setLiveSource({
      filename: 'Live capture — Main (3 windows)', rms: -18, peak: -6, dynamicRange: null, clipping: false, centroid: 1800, bands: {},
    });

    useIdealProfilesStore.setState({ selectedId: 'flat' });

    const source = useAnalysisStore.getState().liveSource as { filename: string; baseline?: { label: string; isAuto?: boolean } } | null;
    expect(source?.filename).toBe('Live capture — Main (3 windows)');
    expect(source?.baseline?.label).toBe('Flat');
    expect(source?.baseline?.isAuto).toBe(false);
  });

  it('#460/#724 — seeds liveCaptureStore.secondaryMeasurement.deviceName from persisted measurementDeviceName on first settings load, while idle', () => {
    installStoreBridge({});

    useSettingsStore.setState({ settings: { ...APP_SETTINGS, measurementDeviceName: 'USB Measurement Mic' } });

    expect(useLiveCaptureStore.getState().secondaryMeasurement).toEqual({
      status: 'off',
      deviceName: 'USB Measurement Mic',
    });
  });

  it('#460/#724 — does not overwrite deviceName while a live selection or reconnect is in flight (status !== off)', () => {
    installStoreBridge({});
    useSettingsStore.setState({ settings: APP_SETTINGS });
    useLiveCaptureStore.setState({ secondaryMeasurement: { status: 'active', deviceName: 'USB Measurement Mic' } });

    useSettingsStore.setState({ settings: { ...APP_SETTINGS, measurementDeviceName: 'Some Other Mic' } });

    expect(useLiveCaptureStore.getState().secondaryMeasurement).toEqual({
      status: 'active',
      deviceName: 'USB Measurement Mic',
    });
  });

  it('#460/#724 — a settings update that leaves measurementDeviceName unchanged is a no-op', () => {
    installStoreBridge({});
    useSettingsStore.setState({ settings: { ...APP_SETTINGS, measurementDeviceName: 'USB Measurement Mic' } });
    const before = useLiveCaptureStore.getState().secondaryMeasurement;

    useSettingsStore.setState({ settings: { ...APP_SETTINGS, measurementDeviceName: 'USB Measurement Mic', crashReportingEnabled: true } });

    expect(useLiveCaptureStore.getState().secondaryMeasurement).toBe(before);
  });

  it('does not re-hydrate idealProfilesStore on a later settings update (only the null→non-null transition seeds it)', async () => {
    installStoreBridge({});
    useSettingsStore.setState({ settings: APP_SETTINGS });
    await useIdealProfilesStore.getState().select('broadcast');

    useSettingsStore.setState({ settings: { ...APP_SETTINGS, crashReportingEnabled: true } });

    expect(useIdealProfilesStore.getState().selectedId).toBe('broadcast');
  });

  it('wires currentAnalysis changes through to idealProfilesStore, re-resolving the auto profile by content type', () => {
    installStoreBridge({});

    useAnalysisStore.getState().setAnalysisFromEvent({ type: 'stats', data: { spectrum: { contentType: 'speech' } } });

    expect(useSpectrumStore.getState().idealProfile).toEqual(expect.objectContaining({ id: 'speech-podcast' }));
    expect(useSpectrumStore.getState().isAutoProfile).toBe(true);
  });

  it('wires idealProfilesStore selection changes through to spectrumStore', async () => {
    installStoreBridge({});

    await useIdealProfilesStore.getState().select('worship-service');

    expect(useSpectrumStore.getState().idealProfile).toEqual(expect.objectContaining({ id: 'worship-service' }));
    expect(useSpectrumStore.getState().isAutoProfile).toBe(false);
  });

  // #1646: Analyze defaults to Live, and its mode is derived from listening —
  // so any file-derived result (a started analysis or a loaded history entry)
  // must hand the stage to File, or the Live rail would hide it.
  describe('a file-derived result yields the Analyze stage to File (#1646)', () => {
    function spyStopListening() {
      const stopListening = vi.fn(async () => {});
      useAnalyzeEntryStore.setState({ stopListening });
      return stopListening;
    }

    it('a file analysis starting while Analyze is listening stops the listen', () => {
      installStoreBridge({});
      const stopListening = spyStopListening();
      useAnalyzeEntryStore.setState({ listening: true });

      useAnalysisStore.setState({ isAnalyzing: true });

      expect(stopListening).toHaveBeenCalledTimes(1);
    });

    it('a history entry loading while Analyze is listening stops the listen', () => {
      installStoreBridge({});
      const stopListening = spyStopListening();
      useAnalyzeEntryStore.setState({ listening: true });

      useAnalysisStore.getState().setHistorySummary({ file: 'a.json' } as never);

      expect(stopListening).toHaveBeenCalledTimes(1);
    });

    it('a file result while not listening stops nothing', () => {
      installStoreBridge({});
      const stopListening = spyStopListening();
      useAnalyzeEntryStore.setState({ listening: false });

      useAnalysisStore.setState({ isAnalyzing: true });

      expect(stopListening).not.toHaveBeenCalled();
    });

    it('an unrelated analysis-store update while listening stops nothing', () => {
      installStoreBridge({});
      const stopListening = spyStopListening();
      useAnalyzeEntryStore.setState({ listening: true });

      useAnalysisStore.setState({ analysisProgress: null, selectedFilePath: '/x.wav' });

      expect(stopListening).not.toHaveBeenCalled();
    });
  });
});
