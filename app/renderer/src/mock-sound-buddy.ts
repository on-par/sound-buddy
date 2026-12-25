// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Test double for the soundBuddy IPC bridge (#308). Lets components that call
// useElectron() be unit-tested without Electron: no window.soundBuddy stub,
// no preload, no main process.

import type {
  SoundBuddyApi,
  AnalysisProgress,
  UpdateInfo,
  UpdateStatus,
  UpdateDownloadStatus,
  AppSettings,
  LicenseState,
  StorageUsage,
  AnalysisPayloadDto,
  ConsoleLiveStateEvent,
  MixerAssistStatusDto,
  RecordMonitorEvent,
  TakePlaybackEvent,
  InputLevelResult,
  SetInputTrimResult,
  MixEngineEvent,
  LivePrintEvent,
} from '../../electron/ipc/api';
import type { SoundcheckSessionState } from '../../electron/ipc/virtual-soundcheck-contract';
import { ALL_FEATURE_FLAGS_OFF } from '../../electron/feature-flags';

/** Main's state before any Virtual Soundcheck session. */
const DEFAULT_SOUNDCHECK_STATE: SoundcheckSessionState = {
  sessionId: null, sessionDir: null, mode: 'suggest', applyEnabled: false, arm: 'disarmed', relockAt: null,
  autoMixRunning: false, channels: [], fxReturns: [], systemResponse: null, error: null,
};

export const DEFAULT_MIXER_ASSIST_STATUS: MixerAssistStatusDto = {
  cloud: { enabled: false, binaryFound: false, tokenSaved: false, encryptionAvailable: null, lastFailure: null },
  local: { enabled: false, endpoint: 'unset', modelSet: false, lastFailure: null },
  inFlight: false,
};

export interface RecordedCall {
  method: keyof SoundBuddyApi;
  args: unknown[];
}

export interface MockSoundBuddy {
  api: SoundBuddyApi;
  calls: RecordedCall[];
  // Fires every callback registered via the on* method named `event`.
  emit(event: keyof SoundBuddyApi, ...args: unknown[]): void;
}

// Valid defaults for the sharpened (no-longer-`unknown`) return types (TD-011,
// #405) — the renderer program must compile against real shapes, not `undefined`.
const DEFAULT_APP_SETTINGS: AppSettings = {
  idealProfile: '',
  customIdealProfiles: [],
  storageDir: '',
  rigs: [],
  activeRigId: null,
  usageSignalEnabled: true,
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
  splCalibrationOffsetDb: null, mixerAttentionCap: 3, mixerCloudAssistEnabled: false, mixerLocalAssistEnabled: false, mixerCloudAssistBinaryPath: '', mixerLocalAssistEndpoint: '', mixerLocalAssistModel: '', lastAppMode: '', mixerTabEnabled: true, multitrackRecordEnabled: false, featureFlagOverrides: {}, recordRigs: [], recordTracks: { tracks: [], rigId: null },
};

const DEFAULT_LICENSE_STATE: LicenseState = { tier: 'free', status: 'none' };

const DEFAULT_STORAGE_USAGE: StorageUsage = {
  path: '',
  isDefault: true,
  defaultPath: '',
  bytes: 0,
  human: '0 B',
  exists: false,
};

// A complete, representative analyze-file payload (#748) — the mock default
// must be a real contract-shaped literal now that AnalyzeFileResult.data is
// typed, so `satisfies SoundBuddyApi` below compiles and consumers never see
// `undefined` where a full analysis belongs.
const DEFAULT_ANALYSIS_PAYLOAD: AnalysisPayloadDto = {
  filePath: '/mock/path/service.wav',
  sox: {
    samplesRead: 441000,
    lengthSeconds: 10,
    scaledBy: 1,
    maximumAmplitude: 0.9,
    minimumAmplitude: -0.9,
    midlineAmplitude: 0,
    meanNorm: 0.2,
    meanAmplitude: 0.1,
    rmsAmplitude: 0.2,
    maximumDelta: 0.8,
    minimumDelta: 0,
    meanDelta: 0.1,
    rmsDelta: 0.15,
    roughFrequency: 440,
    volumeAdjustment: 0,
    rmsDbfs: -18,
    peakDbfs: -6,
    dynamicRangeDb: 12,
    clipping: false,
  },
  ffprobe: {
    format: {
      filename: '/mock/path/service.wav',
      formatName: 'wav',
      formatLongName: 'WAV / WAVE (Waveform Audio)',
      durationSeconds: 10,
      sizeBytes: 441000,
      bitRate: 1411200,
      tags: {},
    },
    stream: {
      codecName: 'pcm_s16le',
      codecLongName: 'PCM signed 16-bit little-endian',
      channels: 1,
      channelLayout: 'mono',
      sampleRate: 44100,
      bitDepth: 16,
      bitRate: 705600,
      durationSeconds: 10,
    },
  },
  spectrum: {
    bands: {
      subBass: -30,
      bass: -22,
      lowMid: -18,
      mid: -16,
      highMid: -18,
      presence: -20,
      brilliance: -24,
    },
    spectralCentroid: 1200,
    spectralRolloff85: 4800,
    dynamicRange: 12,
  },
  loudness: { integratedLufs: -20, loudnessRange: 5, truePeakDbtp: -1 },
};

export function createMockSoundBuddy(overrides: Partial<SoundBuddyApi> = {}): MockSoundBuddy {
  const calls: RecordedCall[] = [];
  const listeners = new Map<keyof SoundBuddyApi, Array<(...args: unknown[]) => void>>();

  function record(method: keyof SoundBuddyApi, args: unknown[]): void {
    calls.push({ method, args });
  }

  function invoke<T>(method: keyof SoundBuddyApi, value: T) {
    return (...args: unknown[]) => {
      record(method, args);
      return Promise.resolve(value);
    };
  }

  function listen<Args extends unknown[]>(method: keyof SoundBuddyApi) {
    return (cb: (...args: Args) => void) => {
      record(method, [cb]);
      const existing = listeners.get(method) ?? [];
      existing.push(cb as (...args: unknown[]) => void);
      listeners.set(method, existing);
    };
  }

  const defaults = {
    getAppVersion: invoke('getAppVersion', ''),
    getSettings: invoke('getSettings', DEFAULT_APP_SETTINGS),
    toFileUrl: invoke('toFileUrl', ''),
    updateSettings: invoke('updateSettings', DEFAULT_APP_SETTINGS),
    grantConsoleNetworkConsent: invoke('grantConsoleNetworkConsent', DEFAULT_APP_SETTINGS),
    getFeatureFlags: invoke('getFeatureFlags', ALL_FEATURE_FLAGS_OFF),
    saveCustomIdealProfiles: invoke('saveCustomIdealProfiles', DEFAULT_APP_SETTINGS),
    saveRecordRigs: invoke('saveRecordRigs', DEFAULT_APP_SETTINGS),
    saveVocalProfiles: invoke('saveVocalProfiles', DEFAULT_APP_SETTINGS),
    getStorageUsage: invoke('getStorageUsage', DEFAULT_STORAGE_USAGE),
    getLicense: invoke('getLicense', DEFAULT_LICENSE_STATE),
    activateLicense: invoke('activateLicense', DEFAULT_LICENSE_STATE),
    removeLicense: invoke('removeLicense', DEFAULT_LICENSE_STATE),
    refreshLicense: invoke('refreshLicense', DEFAULT_LICENSE_STATE),
    onOpenLicenseDialog: listen<[]>('onOpenLicenseDialog'),
    openCheckout: invoke('openCheckout', undefined),
    openFeedback: invoke('openFeedback', undefined),
    openCaptureGuide: invoke('openCaptureGuide', undefined),
    revealDiagnostics: invoke('revealDiagnostics', { revealed: true }),
    submitFeedback: invoke('submitFeedback', { ok: true as const }),
    onOpenFeedbackDialog: listen<[]>('onOpenFeedbackDialog'),
    // Skill-tree onboarding dialog (#382) — Help-menu push channel, same
    // event-map registration as the other on* dialog listeners.
    onOpenSkillTreeDialog: listen<[]>('onOpenSkillTreeDialog'),
    listRigs: invoke('listRigs', []),
    saveRig: invoke('saveRig', DEFAULT_APP_SETTINGS),
    deleteRig: invoke('deleteRig', DEFAULT_APP_SETTINGS),
    setActiveRig: invoke('setActiveRig', DEFAULT_APP_SETTINGS),
    analyzeFile: invoke('analyzeFile', { success: true, data: DEFAULT_ANALYSIS_PAYLOAD }),
    saveAnalysisSummary: invoke('saveAnalysisSummary', { success: true, file: 'mock-summary.json' }),
    setAnalysisSummaryNote: invoke('setAnalysisSummaryNote', { success: true }),
    listAnalysisSummaries: invoke('listAnalysisSummaries', { success: true, summaries: [] }),
    listFolderAudio: invoke('listFolderAudio', { success: true, files: [] }),
    cancelAnalysis: invoke('cancelAnalysis', { success: false }),
    onAnalysisProgress: listen<[AnalysisProgress]>('onAnalysisProgress'),
    getDemoAudio: invoke('getDemoAudio', null),
    getWhatsNew: invoke('getWhatsNew', null),
    diffScenes: invoke('diffScenes', { ok: false as const, error: '' }),
    scanConsoles: invoke('scanConsoles', { success: true as const, consoles: [] }),
    fetchConsoleIdentity: invoke('fetchConsoleIdentity', { success: false as const, error: 'not mocked' }),
    startConsoleLiveState: invoke('startConsoleLiveState', { success: true as const }),
    stopConsoleLiveState: invoke('stopConsoleLiveState', { success: true }),
    onConsoleLiveState: listen<[ConsoleLiveStateEvent]>('onConsoleLiveState'),
    startConsoleSceneCapture: invoke('startConsoleSceneCapture', {
      success: true as const,
      filePath: '/mock/userData/console-captures/capture.local.scn',
    }),
    cancelConsoleSceneCapture: invoke('cancelConsoleSceneCapture', { success: true }),
    onConsoleSceneCaptureProgress: listen<[{ done: number; total: number }]>('onConsoleSceneCaptureProgress'),
    readConsoleCardMap: invoke('readConsoleCardMap', { success: false as const, error: 'not mocked' }),
    applyVocalEqToConsole: invoke('applyVocalEqToConsole', { success: true as const, mismatches: [], undoAvailable: true }),
    undoVocalEqOnConsole: invoke('undoVocalEqOnConsole', { success: true as const, mismatches: [], undoAvailable: false }),
    startSoundcheckSession: invoke('startSoundcheckSession', { success: true as const }),
    stopSoundcheckSession: invoke('stopSoundcheckSession', { success: true as const }),
    startSoundcheckChannel: invoke('startSoundcheckChannel', { success: true as const }),
    stopSoundcheckChannel: invoke('stopSoundcheckChannel', { success: true as const }),
    armSoundcheckApply: invoke('armSoundcheckApply', { success: true as const }),
    disarmSoundcheckApply: invoke('disarmSoundcheckApply', { success: true as const }),
    applySoundcheckStep: invoke('applySoundcheckStep', { success: true as const }),
    runSoundcheckAutoMix: invoke('runSoundcheckAutoMix', { success: true as const }),
    revertSoundcheckChannel: invoke('revertSoundcheckChannel', { success: true as const }),
    revertSoundcheckSession: invoke('revertSoundcheckSession', { success: true as const }),
    getSoundcheckState: invoke('getSoundcheckState', DEFAULT_SOUNDCHECK_STATE),
    onSoundcheckState: listen<[SoundcheckSessionState]>('onSoundcheckState'),
    getMixerAssistStatus: invoke('getMixerAssistStatus', DEFAULT_MIXER_ASSIST_STATUS),
    setMixerAssistToken: invoke('setMixerAssistToken', { ok: true as const, status: DEFAULT_MIXER_ASSIST_STATUS }),
    clearMixerAssistToken: invoke('clearMixerAssistToken', DEFAULT_MIXER_ASSIST_STATUS),
    askMixerAssist: invoke('askMixerAssist', { ok: false as const, trigger: 'question' as const, issueKey: null, reason: 'disabled' as const, attempts: [] }),
    cancelMixerAssist: invoke('cancelMixerAssist', { success: true }),
    isOnboardingDisabled: invoke('isOnboardingDisabled', false),
    areTestHooksEnabled: invoke('areTestHooksEnabled', false),
    listDevices: invoke('listDevices', undefined),
    listOutputDevices: invoke('listOutputDevices', undefined),
    openFileDialog: invoke('openFileDialog', null),
    openDirDialog: invoke('openDirDialog', null),
    getPathForFile: (file: File) => {
      record('getPathForFile', [file]);
      return '';
    },
    startLive: invoke('startLive', undefined),
    stopLive: invoke('stopLive', { success: true, sessionDir: null }),
    startMeasurement: invoke('startMeasurement', { success: true }),
    stopMeasurement: invoke('stopMeasurement', { success: true }),
    startRecordTake: invoke('startRecordTake', { success: true }),
    stopRecordTake: invoke('stopRecordTake', {
      success: true, takeDir: null, files: { main: null, measurement: null }, armed: [], playable: false, playbackSkipped: [],
    }),
    startRecordMonitor: invoke('startRecordMonitor', { success: true }),
    stopRecordMonitor: invoke('stopRecordMonitor', { success: true }),
    onRecordMonitorEvent: listen<[RecordMonitorEvent]>('onRecordMonitorEvent'),
    startTakePlayback: invoke('startTakePlayback', { success: true }),
    stopTakePlayback: invoke('stopTakePlayback', { success: true }),
    onTakePlaybackEvent: listen<[TakePlaybackEvent]>('onTakePlaybackEvent'),
    getInputLevel: invoke('getInputLevel', { success: true, state: { name: 'Mock Input', id: 1, settable: true, volume: 0.75 } } as InputLevelResult),
    setInputLevel: invoke('setInputLevel', { success: true, state: { name: 'Mock Input', id: 1, settable: true, volume: 0.75 } } as InputLevelResult),
    setInputTrim: invoke('setInputTrim', { success: true, db: 0 } as SetInputTrimResult),
    onMeasurementEvent: listen<[unknown]>('onMeasurementEvent'),
    revealPath: invoke('revealPath', { success: true }),
    startPlayback: invoke('startPlayback', undefined),
    stopPlayback: invoke('stopPlayback', { success: true }),
    setPlaybackRoutes: invoke('setPlaybackRoutes', { success: true }),
    readSession: invoke('readSession', undefined),
    listRecordedSessions: invoke('listRecordedSessions', { success: true, sessions: [] }),
    generateSessionPeaks: invoke('generateSessionPeaks', { success: false as const, error: 'not mocked' }),
    onPlaybackEvent: listen<[unknown]>('onPlaybackEvent'),
    listMixPlugins: invoke('listMixPlugins', { success: true as const, plugins: [] }),
    renderMixNative: invoke('renderMixNative', { success: false as const, error: 'not mocked' }),
    cancelRenderMixNative: invoke('cancelRenderMixNative', { success: false as const, error: 'No render is running.' }),
    onMixRenderEvent: listen<[MixEngineEvent]>('onMixRenderEvent'),
    loadSessionMix: invoke('loadSessionMix', { success: false as const, error: 'not mocked' }),
    saveSessionMix: invoke('saveSessionMix', { success: true }),
    setPlaybackMix: invoke('setPlaybackMix', { success: true }),
    startBounce: invoke('startBounce', { success: true }),
    cancelBounce: invoke('cancelBounce', { success: true }),
    onBounceEvent: listen<[unknown]>('onBounceEvent'),
    setRecordPrintMix: invoke('setRecordPrintMix', { success: true }),
    onRecordPrintEvent: listen<[LivePrintEvent]>('onRecordPrintEvent'),
    onLiveEvent: listen<[unknown]>('onLiveEvent'),
    onAnalysisResult: listen<[unknown]>('onAnalysisResult'),
    onMenuOpenFile: listen<[string]>('onMenuOpenFile'),
    checkForUpdates: invoke('checkForUpdates', undefined),
    openReleasePage: invoke('openReleasePage', undefined),
    onUpdateAvailable: listen<[UpdateInfo]>('onUpdateAvailable'),
    onUpdateStatus: listen<[UpdateStatus]>('onUpdateStatus'),
    downloadUpdate: invoke('downloadUpdate', { success: true }),
    installUpdate: invoke('installUpdate', undefined),
    onUpdateDownloadStatus: listen<[UpdateDownloadStatus]>('onUpdateDownloadStatus'),
    reportRendererError: invoke('reportRendererError', undefined),
    recordAppEvent: invoke('recordAppEvent', undefined),
    recordUsageSignal: invoke('recordUsageSignal', undefined),
    removeAllListeners: (ch: string) => record('removeAllListeners', [ch]),
    saveReportImage: invoke('saveReportImage', { saved: false }),
  } satisfies SoundBuddyApi;

  const api: SoundBuddyApi = { ...defaults, ...overrides };

  function emit(event: keyof SoundBuddyApi, ...args: unknown[]): void {
    for (const cb of listeners.get(event) ?? []) cb(...args);
  }

  return { api, calls, emit };
}
