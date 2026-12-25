// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs';

// Importing './preload' below executes its module-level
// `contextBridge.exposeInMainWorld` call. In plain Node (no Electron
// sandbox) the real `electron` package resolves to a path string, so that
// call would throw — mock it before the import.
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: vi.fn() },
  ipcRenderer: { invoke: vi.fn(), on: vi.fn(), removeAllListeners: vi.fn() },
  webUtils: { getPathForFile: vi.fn(() => '') },
}));

import { createBridge, type IpcRendererLike } from './preload';
import { virtualSoundcheckApi } from '../renderer/src/stores/virtualSoundcheckStore';
import type {
  UpdateSettingsPatch,
  AnalyzeFileOpts,
  AnalysisSummaryInput,
  SetSummaryNoteInput,
  StartLiveOpts,
  StartMeasurementOpts,
  StartRecordTakeOpts,
  StartRecordMonitorOpts,
  StartPlaybackOpts,
  SetPlaybackRoutesOpts,
  SessionMixDto,
  FeedbackSubmission,
  DiffScenesOpts,
  FilePathResolver,
  VocalEqApplyRequest,
  VocalEqUndoRequest,
} from './ipc/api';
import { SOUNDCHECK_IPC, SOUNDCHECK_STATE_CHANNEL, type StartSoundcheckSessionRequest } from './ipc/virtual-soundcheck-contract';

function mockIpc(): IpcRendererLike & {
  invoke: ReturnType<typeof vi.fn>;
  on: ReturnType<typeof vi.fn>;
  removeAllListeners: ReturnType<typeof vi.fn>;
} {
  return {
    invoke: vi.fn().mockResolvedValue(undefined),
    on: vi.fn(),
    removeAllListeners: vi.fn(),
  };
}

type BridgeKey = keyof ReturnType<typeof createBridge>;

// Every method backed by `ipc.invoke`, paired with its real channel name and
// a sample argument list. Kept exhaustive by the completeness guard below.
const MIX: SessionMixDto = {
  version: 1,
  tracks: [],
  buses: [],
  main: { gainDb: 0, mute: false, output: [0, 1], inserts: [] },
};

const INVOKE_TABLE: Array<{ method: BridgeKey; channel: string; args: unknown[] }> = [
  { method: 'getAppVersion', channel: 'get-app-version', args: [] },
  { method: 'getSettings', channel: 'get-settings', args: [] },
  { method: 'toFileUrl', channel: 'to-file-url', args: ['/tmp/a.wav'] },
  {
    method: 'updateSettings',
    channel: 'update-settings',
    args: [{ storageDir: '/tmp/rec' } satisfies UpdateSettingsPatch],
  },
  {
    method: 'grantConsoleNetworkConsent',
    channel: 'grant-console-network-consent',
    args: [],
  },
  { method: 'getFeatureFlags', channel: 'get-feature-flags', args: [] },
  { method: 'saveCustomIdealProfiles', channel: 'save-custom-ideal-profiles', args: [[]] },
  { method: 'saveRecordRigs', channel: 'save-record-rigs', args: [[]] },
  { method: 'saveVocalProfiles', channel: 'save-vocal-profiles', args: [[]] },
  { method: 'getStorageUsage', channel: 'get-storage-usage', args: [] },
  { method: 'getLicense', channel: 'get-license', args: [] },
  { method: 'activateLicense', channel: 'activate-license', args: ['SB-TEST-KEY'] },
  { method: 'removeLicense', channel: 'remove-license', args: [] },
  { method: 'refreshLicense', channel: 'refresh-license', args: [] },
  { method: 'openCheckout', channel: 'open-checkout', args: ['monthly'] },
  { method: 'openFeedback', channel: 'open-feedback', args: [] },
  { method: 'openCaptureGuide', channel: 'open-capture-guide', args: [] },
  { method: 'revealDiagnostics', channel: 'reveal-diagnostics', args: [] },
  {
    method: 'submitFeedback',
    channel: 'submit-feedback',
    args: [{ message: 'it broke', category: 'bug' } satisfies FeedbackSubmission],
  },
  { method: 'listRigs', channel: 'list-rigs', args: [] },
  { method: 'saveRig', channel: 'save-rig', args: [{ id: 'r1' }] },
  { method: 'deleteRig', channel: 'delete-rig', args: ['r1'] },
  { method: 'setActiveRig', channel: 'set-active-rig', args: [null] },
  {
    method: 'analyzeFile',
    channel: 'analyze-file',
    args: [{ filePath: '/tmp/a.wav' } satisfies AnalyzeFileOpts],
  },
  {
    method: 'saveAnalysisSummary',
    channel: 'save-analysis-summary',
    args: [
      {
        sourceFilename: 'a.wav',
        gradeLetter: 'B',
        score: 80,
        recordingType: 'live',
        topFixes: [],
      } satisfies AnalysisSummaryInput,
    ],
  },
  {
    method: 'setAnalysisSummaryNote',
    channel: 'set-analysis-summary-note',
    args: [{ file: 'x.json', note: 'used the new wireless pack today' } satisfies SetSummaryNoteInput],
  },
  { method: 'listAnalysisSummaries', channel: 'list-analysis-summaries', args: [] },
  { method: 'listFolderAudio', channel: 'list-folder-audio', args: ['/recordings'] },
  { method: 'cancelAnalysis', channel: 'cancel-analysis', args: [] },
  { method: 'getDemoAudio', channel: 'get-demo-audio', args: [] },
  { method: 'getWhatsNew', channel: 'get-whats-new', args: [] },
  {
    method: 'diffScenes',
    channel: 'diff-scenes',
    args: [{ pathA: '/tmp/before.scn', pathB: '/tmp/after.scn' } satisfies DiffScenesOpts],
  },
  { method: 'scanConsoles', channel: 'scan-consoles', args: [] },
  { method: 'fetchConsoleIdentity', channel: 'fetch-console-identity', args: ['192.168.1.50'] },
  { method: 'startConsoleLiveState', channel: 'start-console-live-state', args: ['192.168.1.50'] },
  { method: 'stopConsoleLiveState', channel: 'stop-console-live-state', args: [] },
  { method: 'startConsoleSceneCapture', channel: 'start-console-scene-capture', args: ['192.168.1.50'] },
  { method: 'cancelConsoleSceneCapture', channel: 'cancel-console-scene-capture', args: [] },
  { method: 'readConsoleCardMap', channel: 'read-console-card-map', args: ['192.168.1.50'] },
  {
    method: 'applyVocalEqToConsole',
    channel: 'apply-vocal-eq-to-console',
    args: [{ ip: '192.168.1.50', channel: 3, hpf: { freqHz: 100, slope: 18 }, bands: [] } satisfies VocalEqApplyRequest],
  },
  {
    method: 'undoVocalEqOnConsole',
    channel: 'undo-vocal-eq-on-console',
    args: [{ ip: '192.168.1.50', channel: 3 } satisfies VocalEqUndoRequest],
  },
  // The literals in preload.ts must stay equal to the contract main registers.
  { method: 'startSoundcheckSession', channel: SOUNDCHECK_IPC.startSession, args: [{ sessionDir: '/tmp/session', mode: 'suggest', ip: null, tracks: [] } satisfies StartSoundcheckSessionRequest] },
  { method: 'stopSoundcheckSession', channel: SOUNDCHECK_IPC.stopSession, args: [] },
  { method: 'startSoundcheckChannel', channel: SOUNDCHECK_IPC.startChannel, args: [{ channel: 3 }] },
  { method: 'stopSoundcheckChannel', channel: SOUNDCHECK_IPC.stopChannel, args: [{ channel: 3 }] },
  { method: 'armSoundcheckApply', channel: SOUNDCHECK_IPC.armApply, args: [] },
  { method: 'disarmSoundcheckApply', channel: SOUNDCHECK_IPC.disarmApply, args: [] },
  { method: 'applySoundcheckStep', channel: SOUNDCHECK_IPC.applyStep, args: [{ stepId: 'step-1' }] },
  { method: 'runSoundcheckAutoMix', channel: SOUNDCHECK_IPC.runAutoMix, args: [] },
  { method: 'revertSoundcheckChannel', channel: SOUNDCHECK_IPC.revertChannel, args: [{ fxReturn: 1 }] },
  { method: 'revertSoundcheckSession', channel: SOUNDCHECK_IPC.revertSession, args: [] },
  { method: 'getSoundcheckState', channel: SOUNDCHECK_IPC.getState, args: [] },
  { method: 'isOnboardingDisabled', channel: 'onboarding-disabled', args: [] },
  { method: 'areTestHooksEnabled', channel: 'test-hooks-enabled', args: [] },
  { method: 'listDevices', channel: 'list-devices', args: [] },
  { method: 'listOutputDevices', channel: 'list-output-devices', args: [] },
  { method: 'openFileDialog', channel: 'open-file-dialog', args: [] },
  { method: 'openDirDialog', channel: 'open-dir-dialog', args: [] },
  {
    method: 'saveReportImage',
    channel: 'save-report-image',
    args: [new Uint8Array([1, 2]), 'card.png'],
  },
  {
    method: 'startLive',
    channel: 'start-live',
    args: [{ windowSecs: 5 } satisfies StartLiveOpts],
  },
  { method: 'stopLive', channel: 'stop-live', args: [] },
  {
    method: 'startMeasurement',
    channel: 'start-measurement',
    args: [{ device: '2', windowSecs: 5 } satisfies StartMeasurementOpts],
  },
  { method: 'stopMeasurement', channel: 'stop-measurement', args: [] },
  {
    method: 'startRecordTake',
    channel: 'start-record-take',
    args: [{ main: { device: '3', channels: '0-1' }, measurement: { channels: '0' }, windowSecs: 5 } satisfies StartRecordTakeOpts],
  },
  { method: 'stopRecordTake', channel: 'stop-record-take', args: [] },
  {
    method: 'startRecordMonitor',
    channel: 'start-record-monitor',
    args: [{ inputs: [{ device: '7', channels: '2', label: 'Kick' }], hear: true, windowSecs: 5 } satisfies StartRecordMonitorOpts],
  },
  { method: 'stopRecordMonitor', channel: 'stop-record-monitor', args: [] },
  { method: 'startTakePlayback', channel: 'start-take-playback', args: ['/tmp/take'] },
  { method: 'stopTakePlayback', channel: 'stop-take-playback', args: [] },
  { method: 'getInputLevel', channel: 'get-input-level', args: ['USB Audio Device'] },
  { method: 'setInputLevel', channel: 'set-input-level', args: ['USB Audio Device', 0.5] },
  { method: 'setInputTrim', channel: 'set-input-trim', args: [-6] },
  { method: 'revealPath', channel: 'reveal-path', args: ['/tmp/session'] },
  {
    method: 'startPlayback',
    channel: 'start-playback',
    args: [{ sessionDir: '/tmp/session' } satisfies StartPlaybackOpts],
  },
  { method: 'stopPlayback', channel: 'stop-playback', args: [] },
  {
    method: 'setPlaybackRoutes',
    channel: 'set-playback-routes',
    args: [{ route: '0:1,1:2-3' } satisfies SetPlaybackRoutesOpts],
  },
  { method: 'readSession', channel: 'read-session', args: ['/tmp/session'] },
  { method: 'loadSessionMix', channel: 'load-session-mix', args: ['/tmp/session'] },
  { method: 'saveSessionMix', channel: 'save-session-mix', args: [{ sessionDir: '/tmp/session', mix: null }] },
  { method: 'setPlaybackMix', channel: 'set-playback-mix', args: [{ sessionDir: '/tmp/session', mix: MIX }] },
  { method: 'startBounce', channel: 'start-bounce', args: [{ sessionDir: '/tmp/session', mix: MIX }] },
  { method: 'cancelBounce', channel: 'cancel-bounce', args: [] },
  { method: 'listRecordedSessions', channel: 'list-recorded-sessions', args: [] },
  { method: 'generateSessionPeaks', channel: 'generate-session-peaks', args: ['/tmp/session'] },
  { method: 'listMixPlugins', channel: 'list-mix-plugins', args: [] },
  { method: 'renderMixNative', channel: 'render-mix-native', args: [{ sessionDir: '/tmp/session' }] },
  { method: 'cancelRenderMixNative', channel: 'cancel-render-mix-native', args: [] },
  {
    method: 'setRecordPrintMix',
    channel: 'set-record-print-mix',
    args: [{ version: 1, tracks: [], buses: [], main: { gainDb: 0, mute: false, output: [0, 1], inserts: [] } }],
  },
  { method: 'checkForUpdates', channel: 'check-for-updates', args: [] },
  { method: 'openReleasePage', channel: 'open-release-page', args: ['https://example.com'] },
  { method: 'downloadUpdate', channel: 'download-update', args: [] },
  { method: 'installUpdate', channel: 'install-update', args: [] },
  {
    method: 'reportRendererError',
    channel: 'report-renderer-error',
    args: [{ message: 'boom', stack: 'Error: boom' }],
  },
  { method: 'recordAppEvent', channel: 'record-app-event', args: ['screen.live'] },
  { method: 'recordUsageSignal', channel: 'record-usage-signal', args: ['eq_change', { band: 'mid', source: 'coaching' }] },
  { method: 'getMixerAssistStatus', channel: 'get-mixer-assist-status', args: [true] },
  { method: 'setMixerAssistToken', channel: 'set-mixer-assist-token', args: ['fake-token-for-preload-table'] },
  { method: 'clearMixerAssistToken', channel: 'clear-mixer-assist-token', args: [] },
  { method: 'askMixerAssist', channel: 'ask-mixer-assist', args: [{ trigger: 'question', question: 'Why is 02 flagged?', channels: [] }] },
  { method: 'cancelMixerAssist', channel: 'cancel-mixer-assist', args: [] },
];

// Methods backed by `ipc.on` rather than `ipc.invoke` — excluded from the
// completeness guard's "every non-listener key is in the table" check.
const LISTENERS: BridgeKey[] = [
  'onOpenLicenseDialog',
  'onOpenFeedbackDialog',
  'onOpenSkillTreeDialog',
  'onAnalysisProgress',
  'onPlaybackEvent',
  'onMixRenderEvent',
  'onBounceEvent',
  'onLiveEvent',
  'onMeasurementEvent',
  'onRecordMonitorEvent',
  'onTakePlaybackEvent',
  'onRecordPrintEvent',
  'onAnalysisResult',
  'onMenuOpenFile',
  'onUpdateAvailable',
  'onUpdateStatus',
  'onUpdateDownloadStatus',
  'onConsoleLiveState',
  'onConsoleSceneCaptureProgress',
  'onSoundcheckState',
  'removeAllListeners',
];

// #1522: synchronous methods backed by the injected FilePathResolver rather
// than ipc.invoke or ipc.on — also excluded from the completeness guard.
const SYNC_METHODS: BridgeKey[] = ['getPathForFile'];

function fakeFileUtils(): FilePathResolver & { getPathForFile: ReturnType<typeof vi.fn> } {
  return { getPathForFile: vi.fn(() => '/tmp/dropped.wav') };
}

describe('createBridge — invoke-backed methods', () => {
  it.each(INVOKE_TABLE)('$method forwards to ipc.invoke($channel, ...args)', ({ method, channel, args }) => {
    const ipc = mockIpc();
    const bridge = createBridge(ipc, fakeFileUtils());
    (bridge[method] as (...a: unknown[]) => unknown)(...args);

    expect(ipc.invoke).toHaveBeenCalledTimes(1);
    expect(ipc.invoke).toHaveBeenCalledWith(channel, ...args);
  });

  it('forwards object arguments by reference, unmodified', () => {
    const ipc = mockIpc();
    const bridge = createBridge(ipc, fakeFileUtils());
    const patch = { storageDir: '/tmp/rec' } satisfies UpdateSettingsPatch;

    bridge.updateSettings(patch);

    expect(ipc.invoke.mock.calls[0][1]).toBe(patch);
  });

  it('is exhaustive: every non-listener, non-sync bridge key has a table row', () => {
    const bridge = createBridge(mockIpc(), fakeFileUtils());
    const nonListenerKeys = Object.keys(bridge).filter(
      (k) => !LISTENERS.includes(k as BridgeKey) && !SYNC_METHODS.includes(k as BridgeKey)
    );

    expect(new Set(INVOKE_TABLE.map((r) => r.method))).toEqual(new Set(nonListenerKeys));
  });
});

describe('createBridge — Virtual Soundcheck (ADR-0176 §16)', () => {
  it('bridges every contract channel exactly once', () => {
    const channels = INVOKE_TABLE.filter((r) => (Object.values(SOUNDCHECK_IPC) as string[]).includes(r.channel)).map((r) => r.channel);
    expect(channels.sort()).toEqual(Object.values(SOUNDCHECK_IPC).sort());
  });

  it('satisfies the renderer store, so the panel is available', () => {
    expect(virtualSoundcheckApi(createBridge(mockIpc(), fakeFileUtils()))).not.toBeNull();
  });

  it('loads no local module at run time: a sandboxed preload can require only electron', () => {
    const src = fs.readFileSync(new URL('./preload.ts', import.meta.url), 'utf8');
    const runtime = [...src.matchAll(/^import (?!type\b)[\s\S]*?from '([^']+)';/gm)].map((m) => m[1]);
    expect(runtime).toEqual(['electron']);
  });
});

describe('createBridge — getPathForFile (#1522)', () => {
  it('forwards the File to the injected resolver and returns its result', () => {
    const fileUtils = fakeFileUtils();
    const bridge = createBridge(mockIpc(), fileUtils);
    const file = new File([], 'a.wav');

    const result = bridge.getPathForFile(file);

    expect(fileUtils.getPathForFile).toHaveBeenCalledWith(file);
    expect(result).toBe('/tmp/dropped.wav');
  });

  it('does not touch ipc.invoke', () => {
    const ipc = mockIpc();
    const bridge = createBridge(ipc, fakeFileUtils());

    bridge.getPathForFile(new File([], 'a.wav'));

    expect(ipc.invoke).not.toHaveBeenCalled();
  });
});

describe('createBridge — event listeners', () => {
  const LISTENER_TABLE: Array<{
    method: BridgeKey;
    channel: string;
    payload: unknown;
    expectsPayload: boolean;
  }> = [
    { method: 'onOpenLicenseDialog', channel: 'open-license-dialog', payload: undefined, expectsPayload: false },
    { method: 'onOpenFeedbackDialog', channel: 'open-feedback-dialog', payload: undefined, expectsPayload: false },
    { method: 'onOpenSkillTreeDialog', channel: 'open-skill-tree-dialog', payload: undefined, expectsPayload: false },
    { method: 'onAnalysisProgress', channel: 'analysis-progress', payload: { status: 'running' }, expectsPayload: true },
    { method: 'onPlaybackEvent', channel: 'playback-event', payload: { kind: 'level' }, expectsPayload: true },
    { method: 'onBounceEvent', channel: 'bounce-event', payload: { type: 'progress' }, expectsPayload: true },
    { method: 'onLiveEvent', channel: 'live-event', payload: { kind: 'meter' }, expectsPayload: true },
    { method: 'onMeasurementEvent', channel: 'measurement-event', payload: { kind: 'meter' }, expectsPayload: true },
    { method: 'onRecordMonitorEvent', channel: 'record-monitor-event', payload: { type: 'levels', levels: [] }, expectsPayload: true },
    { method: 'onTakePlaybackEvent', channel: 'take-playback-event', payload: { type: 'ended' }, expectsPayload: true },
    {
      method: 'onRecordPrintEvent',
      channel: 'record-print-event',
      payload: { type: 'mix-applied', rebuilt: false },
      expectsPayload: true,
    },
    { method: 'onAnalysisResult', channel: 'analysis-result', payload: { grade: 'B' }, expectsPayload: true },
    { method: 'onMenuOpenFile', channel: 'menu-open-file', payload: '/tmp/file.wav', expectsPayload: true },
    {
      method: 'onUpdateAvailable',
      channel: 'update-available',
      payload: { version: '1.2.3', url: 'https://example.com', notes: 'notes' },
      expectsPayload: true,
    },
    { method: 'onUpdateStatus', channel: 'update-status', payload: { state: 'downloading' }, expectsPayload: true },
    {
      method: 'onUpdateDownloadStatus',
      channel: 'update-download-status',
      payload: { state: 'done', version: '1.2.3' },
      expectsPayload: true,
    },
    { method: 'onConsoleLiveState', channel: 'console-live-state', payload: { channels: [] }, expectsPayload: true },
    {
      method: 'onConsoleSceneCaptureProgress',
      channel: 'console-scene-capture-progress',
      payload: { done: 1, total: 2103 },
      expectsPayload: true,
    },
    { method: 'onSoundcheckState', channel: SOUNDCHECK_STATE_CHANNEL, payload: { sessionId: 's1' }, expectsPayload: true },
  ];

  it.each(LISTENER_TABLE)(
    '$method registers ipc.on($channel, ...) and forwards the payload',
    ({ method, channel, payload, expectsPayload }) => {
      const ipc = mockIpc();
      const bridge = createBridge(ipc, fakeFileUtils());
      const cb = vi.fn();

      (bridge[method] as (cb: (...a: unknown[]) => void) => void)(cb);

      expect(ipc.on).toHaveBeenCalledTimes(1);
      expect(ipc.on).toHaveBeenCalledWith(channel, expect.any(Function));

      const wrapper = ipc.on.mock.calls[0][1];
      wrapper({}, payload);

      if (expectsPayload) {
        expect(cb).toHaveBeenCalledWith(payload);
      } else {
        expect(cb).toHaveBeenCalledWith();
      }
    }
  );

  it('removeAllListeners forwards the channel to ipc.removeAllListeners', () => {
    const ipc = mockIpc();
    const bridge = createBridge(ipc, fakeFileUtils());

    bridge.removeAllListeners('live-event');

    expect(ipc.removeAllListeners).toHaveBeenCalledTimes(1);
    expect(ipc.removeAllListeners).toHaveBeenCalledWith('live-event');
  });
});

describe('createBridge — no key material', () => {
  it('exposes no key-material getters on the bridge surface', () => {
    const bridge = createBridge(mockIpc(), fakeFileUtils());

    expect(Object.keys(bridge).filter((k) => /key/i.test(k))).toEqual([]);
    expect(bridge).not.toHaveProperty('getApiKey');
  });
});

describe('preload module wiring', () => {
  it('exposes the bridge on window.soundBuddy via contextBridge', async () => {
    const { contextBridge } = await import('electron');

    expect(contextBridge.exposeInMainWorld).toHaveBeenCalledWith(
      'soundBuddy',
      expect.objectContaining({ getAppVersion: expect.any(Function) })
    );
  });
});
