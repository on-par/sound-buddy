// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type {
  SoundBuddyApi,
  FilePathResolver,
  AnalyzeFileOpts,
  StartLiveOpts,
  StartMeasurementOpts,
  StartRecordTakeOpts,
  StartRecordMonitorOpts,
  RecordMonitorEvent,
  TakePlaybackEvent,
  StartPlaybackOpts,
  SetPlaybackRoutesOpts,
  SaveSessionMixOpts,
  SetPlaybackMixOpts,
  StartBounceOpts,
  UpdateSettingsPatch,
  AnalysisSummaryInput,
  SetSummaryNoteInput,
  AnalysisProgress,
  UpdateInfo,
  UpdateStatus,
  UpdateDownloadStatus,
  FeedbackSubmission,
  DiffScenesOpts,
  ConsoleLiveStateEvent,
  ConsoleSceneCaptureProgressDto,
  CustomIdealProfile,
  VocalProfileRecord,
  VocalEqApplyRequest,
  VocalEqUndoRequest,
  MixerAssistRequest,
  RecordRig,
  RenderMixNativeOpts,
  MixEngineEvent,
  LivePrintEvent,
  SessionMixDto,
} from './ipc/api';
import type {
  ApplySoundcheckStepRequest,
  RevertSoundcheckChannelRequest,
  SoundcheckChannelRequest,
  SoundcheckSessionState,
  StartSoundcheckSessionRequest,
} from './ipc/virtual-soundcheck-contract';

// The slice of Electron's IpcRenderer the bridge actually uses. Injected so
// the bridge can be built and exercised in unit tests without an Electron
// sandbox (#332).
export interface IpcRendererLike {
  // `any` mirrors Electron's own IpcRenderer.invoke signature; the concrete
  // per-channel return types are asserted by `satisfies SoundBuddyApi` below.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  invoke(channel: string, ...args: unknown[]): Promise<any>;
  // `any` mirrors Electron's own IpcRenderer.on listener payload; the
  // concrete per-channel argument types are asserted by `satisfies
  // SoundBuddyApi` below.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(channel: string, listener: (event: unknown, ...args: any[]) => void): unknown;
  removeAllListeners(channel: string): unknown;
}

export function createBridge(ipc: IpcRendererLike, fileUtils: FilePathResolver) {
  return {
    getAppVersion: () => ipc.invoke('get-app-version'),

    getSettings: () => ipc.invoke('get-settings'),

    // Playback transport (#180) — a file:// URL an <audio> element can load
    // directly. Computed in the main process: the sandboxed preload's `url`
    // polyfill lacks pathToFileURL.
    toFileUrl: (filePath: string) => ipc.invoke('to-file-url', filePath),

    updateSettings: (patch: UpdateSettingsPatch) =>
      ipc.invoke('update-settings', patch),

    // ADR-0006 (#747) — the consent modal's Allow click routes here instead of
    // the update-settings patch path, which is permanently revoke-only.
    grantConsoleNetworkConsent: () => ipc.invoke('grant-console-network-consent'),

    // #1520 — the non-hedgehog workspace gate: defaults, Settings ▸ Labs
    // overrides, then SOUND_BUDDY_FEATURES. See electron/feature-flags.ts.
    getFeatureFlags: () => ipc.invoke('get-feature-flags'),

    // #1523 — dedicated Pro-gated CRUD for custom ideal EQ curves; the
    // generic update-settings patch above always drops customIdealProfiles.
    saveCustomIdealProfiles: (profiles: CustomIdealProfile[]) =>
      ipc.invoke('save-custom-ideal-profiles', profiles),

    // Record rigs: dedicated Pro-gated full-list replace, validated in main;
    // the generic update-settings patch path always drops recordRigs.
    saveRecordRigs: (rigs: RecordRig[]) => ipc.invoke('save-record-rigs', rigs),

    // #1939 — saved vocalist fingerprints, validated and capped in main.
    saveVocalProfiles: (profiles: VocalProfileRecord[]) => ipc.invoke('save-vocal-profiles', profiles),

    // Storage location + disk usage (#91). Informational only — Sound Buddy caps
    // nothing; this reports where recordings live and how much disk they use.
    getStorageUsage: () => ipc.invoke('get-storage-usage'),

    // License (#54) — offline key validation + feature gating. Free/Pro state
    // drives the renderer's lock icons, badge, and grace banner.
    getLicense: () => ipc.invoke('get-license'),
    activateLicense: (key: string) => ipc.invoke('activate-license', key),
    removeLicense: () => ipc.invoke('remove-license'),
    // Automatic license refresh (#117) — the manual "Refresh license" button and
    // the paywall-evaluation trigger both call this; the launch trigger fires
    // from the main process directly.
    refreshLicense: () => ipc.invoke('refresh-license'),
    onOpenLicenseDialog: (cb: () => void) =>
      ipc.on('open-license-dialog', () => cb()),

    // Upgrade checkout (#58) — open the hosted Stripe checkout for a plan
    // ('monthly' | 'annual') in the user's browser. No card data touches the app.
    openCheckout: (plan: 'monthly' | 'annual') => ipc.invoke('open-checkout', plan),

    // Feedback mailto (#143) — opens the user's mail client; the app sends nothing.
    openFeedback: () => ipc.invoke('open-feedback'),
    // Capture guidance (#142) — opens the hosted "record your service" docs page in
    // the user's browser. The app sends nothing; fixed URL resolved in main.
    openCaptureGuide: () => ipc.invoke('open-capture-guide'),
    // Attach diagnostics (#144) — reveals the log file in Finder so the user can
    // drag it into the feedback email themselves. Never attached automatically.
    revealDiagnostics: () => ipc.invoke('reveal-diagnostics'),
    // In-app feedback submission (#472) — POSTs a strictly-allowlisted payload
    // to the worker ingestion endpoint; the main process attaches the safe
    // diagnostic summary itself. onOpenFeedbackDialog mirrors
    // onOpenLicenseDialog: the Help menu pushes the renderer open instead of
    // firing a mailto directly.
    submitFeedback: (input: FeedbackSubmission) => ipc.invoke('submit-feedback', input),
    onOpenFeedbackDialog: (cb: () => void) => ipc.on('open-feedback-dialog', () => cb()),
    // Skill-tree onboarding dialog (#382) — Help ▸ "Skill Tree…" pushes the
    // renderer open, same menu-push shape as onOpenFeedbackDialog.
    onOpenSkillTreeDialog: (cb: () => void) => ipc.on('open-skill-tree-dialog', () => cb()),

    // Capture rigs (#36) — backend only for now; the Live-tab UI arrives in #37.
    listRigs: () => ipc.invoke('list-rigs'),
    saveRig: (rig: unknown) => ipc.invoke('save-rig', rig),
    deleteRig: (id: string) => ipc.invoke('delete-rig', id),
    setActiveRig: (id: string | null) => ipc.invoke('set-active-rig', id),

    analyzeFile: (opts: AnalyzeFileOpts) =>
      ipc.invoke('analyze-file', opts),

    // Batch analysis (#270) — the whole-mix audio files found in a chosen folder.
    listFolderAudio: (dir: string) => ipc.invoke('list-folder-audio', dir),

    // Persist a report-card summary after a successful analysis (#146). Fire-and-
    // forget from the renderer's perspective; failures are logged in main.
    saveAnalysisSummary: (summary: AnalysisSummaryInput) =>
      ipc.invoke('save-analysis-summary', summary),

    // Patch the optional handoff note on an already-saved summary record
    // (#267) — the note is entered after the fire-and-forget save above
    // resolves, so it's always a follow-up patch, never part of the initial write.
    setAnalysisSummaryNote: (input: SetSummaryNoteInput) =>
      ipc.invoke('set-analysis-summary-note', input),

    // Last 10 persisted report-card summaries, newest-first, for the Recent
    // Services list (#147).
    listAnalysisSummaries: () => ipc.invoke('list-analysis-summaries'),

    // Cancel (#125) — aborts the in-flight analyze-file run for this renderer.
    cancelAnalysis: () => ipc.invoke('cancel-analysis'),
    onAnalysisProgress: (cb: (data: AnalysisProgress) => void) =>
      ipc.on('analysis-progress', (_event, d) => cb(d)),

    // Path to the bundled demo recording for the first-run onboarding flow (#69).
    // Resolves to null when the asset is absent so the renderer can fall back.
    getDemoAudio: () => ipc.invoke('get-demo-audio'),

    // Bundled "what's new" note (#271), or null when the build ships none.
    getWhatsNew: () => ipc.invoke('get-whats-new'),

    // Scene-file diff (#264) — parses and diffs two dropped M32R .scn files.
    diffScenes: (opts: DiffScenesOpts) => ipc.invoke('diff-scenes', opts),

    // Console reads (#884) — READ-ONLY: scan the network for a console and
    // read one console's identity. No write channel exists in this domain.
    scanConsoles: () => ipc.invoke('scan-consoles'),
    fetchConsoleIdentity: (ip: string) => ipc.invoke('fetch-console-identity', ip),

    // Live channel state (#977) — READ-ONLY: start/stop a poll of the console's
    // channel table; snapshots arrive on the `console-live-state` channel.
    startConsoleLiveState: (ip: string) => ipc.invoke('start-console-live-state', ip),
    stopConsoleLiveState: () => ipc.invoke('stop-console-live-state'),
    onConsoleLiveState: (cb: (data: ConsoleLiveStateEvent) => void) =>
      ipc.on('console-live-state', (_event, d) => cb(d)),
    startConsoleSceneCapture: (ip: string) => ipc.invoke('start-console-scene-capture', ip),
    cancelConsoleSceneCapture: () => ipc.invoke('cancel-console-scene-capture'),
    onConsoleSceneCaptureProgress: (cb: (data: ConsoleSceneCaptureProgressDto) => void) =>
      ipc.on('console-scene-capture-progress', (_event, d) => cb(d)),
    // Card channel map (#1942) — READ-ONLY: what each recorder channel carries.
    readConsoleCardMap: (ip: string) => ipc.invoke('read-console-card-map', ip),

    // Vocal EQ coach "Apply to console" (#1940, ADR-0171) — the one console
    // WRITE. Main re-checks consent + the Labs opt-in, validates the payload,
    // and holds the undo snapshot; undo carries no EQ values.
    applyVocalEqToConsole: (request: VocalEqApplyRequest) => ipc.invoke('apply-vocal-eq-to-console', request),
    undoVocalEqOnConsole: (request: VocalEqUndoRequest) => ipc.invoke('undo-vocal-eq-on-console', request),

    // Virtual Soundcheck (ADR-0176 §16). Requests name a step or a strip; main
    // holds every value it writes. The channels are literals because a sandboxed
    // preload cannot require the contract; preload.test.ts pins them to it.
    startSoundcheckSession: (request: StartSoundcheckSessionRequest) => ipc.invoke('start-soundcheck-session', request),
    stopSoundcheckSession: () => ipc.invoke('stop-soundcheck-session'),
    startSoundcheckChannel: (request: SoundcheckChannelRequest) => ipc.invoke('start-soundcheck-channel', request),
    stopSoundcheckChannel: (request: SoundcheckChannelRequest) => ipc.invoke('stop-soundcheck-channel', request),
    armSoundcheckApply: () => ipc.invoke('arm-soundcheck-apply'),
    disarmSoundcheckApply: () => ipc.invoke('disarm-soundcheck-apply'),
    applySoundcheckStep: (request: ApplySoundcheckStepRequest) => ipc.invoke('apply-soundcheck-step', request),
    runSoundcheckAutoMix: () => ipc.invoke('run-soundcheck-auto-mix'),
    revertSoundcheckChannel: (request: RevertSoundcheckChannelRequest) => ipc.invoke('revert-soundcheck-channel', request),
    revertSoundcheckSession: () => ipc.invoke('revert-soundcheck-session'),
    getSoundcheckState: () => ipc.invoke('get-soundcheck-state'),
    onSoundcheckState: (cb: (state: SoundcheckSessionState) => void) =>
      ipc.on('soundcheck-state', (_event, d) => cb(d)),

    getMixerAssistStatus: (recheck?: boolean) => ipc.invoke('get-mixer-assist-status', recheck === true),
    setMixerAssistToken: (token: string) => ipc.invoke('set-mixer-assist-token', token),
    clearMixerAssistToken: () => ipc.invoke('clear-mixer-assist-token'),
    askMixerAssist: (request: MixerAssistRequest) => ipc.invoke('ask-mixer-assist', request),
    cancelMixerAssist: () => ipc.invoke('cancel-mixer-assist'),

    // Dev/e2e switch (SOUND_BUDDY_DISABLE_ONBOARDING) for the first-run overlay (#69).
    isOnboardingDisabled: () => ipc.invoke('onboarding-disabled'),

    // Dev/e2e switch (SOUND_BUDDY_TEST_HOOKS) gating renderer test hooks (#1294).
    areTestHooksEnabled: () => ipc.invoke('test-hooks-enabled'),

    listDevices: () => ipc.invoke('list-devices'),

    // Playback (output) devices for virtual-soundcheck (#44). No micAccess field —
    // choosing an output interface doesn't require the microphone grant.
    listOutputDevices: () => ipc.invoke('list-output-devices'),

    openFileDialog: () => ipc.invoke('open-file-dialog'),

    openDirDialog: () => ipc.invoke('open-dir-dialog'),

    // #1522: synchronous, no IPC round trip — webUtils.getPathForFile runs
    // entirely in the preload context.
    getPathForFile: (file: File) => fileUtils.getPathForFile(file),

    // Local-only save of the Export PNG button's rasterized report card (#368).
    saveReportImage: (bytes: Uint8Array, suggestedName: string) =>
      ipc.invoke('save-report-image', bytes, suggestedName),

    startLive: (opts: StartLiveOpts) => ipc.invoke('start-live', opts),

    stopLive: () => ipc.invoke('stop-live'),

    // Secondary measurement-only stream (#460, ADR 0003) — a second stream.py
    // monitor reading a dedicated room mic independently of the board capture.
    // Events arrive on the separate `measurement-event` channel, never mixed
    // with `live-event`.
    startMeasurement: (opts: StartMeasurementOpts) => ipc.invoke('start-measurement', opts),

    stopMeasurement: () => ipc.invoke('stop-measurement'),

    onMeasurementEvent: (cb: (data: unknown) => void) =>
      ipc.on('measurement-event', (_event, d) => cb(d)),

    // Header Record take (#1648): Main + Measurement on their own record
    // processes — independent of start-live and the measurement stream.
    startRecordTake: (opts: StartRecordTakeOpts) => ipc.invoke('start-record-take', opts),

    stopRecordTake: () => ipc.invoke('stop-record-take'),

    // #1844: monitor the inputs armed on Analyze (meters, plus speaker output
    // when hearing) on processes of their own; never the Live RTA stream.
    startRecordMonitor: (opts: StartRecordMonitorOpts) => ipc.invoke('start-record-monitor', opts),

    stopRecordMonitor: () => ipc.invoke('stop-record-monitor'),

    onRecordMonitorEvent: (cb: (data: RecordMonitorEvent) => void) =>
      ipc.on('record-monitor-event', (_event, d) => cb(d as RecordMonitorEvent)),

    // #1844: play the last finished take back as one, always from the start.
    startTakePlayback: (takeDir: string) => ipc.invoke('start-take-playback', takeDir),

    stopTakePlayback: () => ipc.invoke('stop-take-playback'),

    onTakePlaybackEvent: (cb: (data: TakePlaybackEvent) => void) =>
      ipc.on('take-playback-event', (_event, d) => cb(d as TakePlaybackEvent)),

    // Analyze Live Input level control: CoreAudio input volume + software trim.
    getInputLevel: (deviceName: string) => ipc.invoke('get-input-level', deviceName),

    setInputLevel: (deviceName: string, volume: number) => ipc.invoke('set-input-level', deviceName, volume),

    setInputTrim: (db: number) => ipc.invoke('set-input-trim', db),

    // Reveal a captured session folder in the OS file manager (#43). Paves the way
    // for "Open in Virtual Soundcheck" (epic #35); for now it opens the folder.
    revealPath: (targetPath: string) => ipc.invoke('reveal-path', targetPath),

    // Virtual-soundcheck playback (#45). Play a captured session's stems through
    // an output device with per-track routing (or a stereo master fold). Events
    // (mixdown/progress/level/ended) arrive on the `playback-event` channel.
    startPlayback: (opts: StartPlaybackOpts) => ipc.invoke('start-playback', opts),

    stopPlayback: () => ipc.invoke('stop-playback'),

    // Live re-route while playing (#759) — the renderer pushes the full
    // routing spec over IPC; the main process writes it to playback.py's stdin.
    setPlaybackRoutes: (opts: SetPlaybackRoutesOpts) =>
      ipc.invoke('set-playback-routes', opts),

    // Read a captured session's session.json manifest for the Soundcheck UI (#46).
    readSession: (sessionDir: string) => ipc.invoke('read-session', sessionDir),

    // Discover valid captured-session folders for the Session-tab picker (#1071).
    listRecordedSessions: () => ipc.invoke('list-recorded-sessions'),

    // Soundcheck per-track waveform peaks (#734): decode every stem into
    // ADR-0004 min/max peak buckets (background + disk-cached under userData).
    generateSessionPeaks: (sessionDir: string) => ipc.invoke('generate-session-peaks', sessionDir),

    onPlaybackEvent: (cb: (data: unknown) => void) =>
      ipc.on('playback-event', (_event, d) => cb(d)),

    // Native mix engine (#1936): installed AU effects, and an offline render
    // of mix.json through the sb-mix-engine helper. Render events (start/
    // progress/done/…) arrive on `mix-render-event`.
    listMixPlugins: () => ipc.invoke('list-mix-plugins'),
    renderMixNative: (opts: RenderMixNativeOpts) => ipc.invoke('render-mix-native', opts),
    cancelRenderMixNative: () => ipc.invoke('cancel-render-mix-native'),
    onMixRenderEvent: (cb: (event: MixEngineEvent) => void) =>
      ipc.on('mix-render-event', (_event, d) => cb(d as MixEngineEvent)),

    // Session mixer (ADR-0173): mix.json load/save, live hot-swap, and the
    // offline bounce (events on `bounce-event`).
    loadSessionMix: (sessionDir: string) => ipc.invoke('load-session-mix', sessionDir),
    saveSessionMix: (opts: SaveSessionMixOpts) => ipc.invoke('save-session-mix', opts),
    setPlaybackMix: (opts: SetPlaybackMixOpts) => ipc.invoke('set-playback-mix', opts),
    startBounce: (opts: StartBounceOpts) => ipc.invoke('start-bounce', opts),
    cancelBounce: () => ipc.invoke('cancel-bounce'),
    onBounceEvent: (cb: (data: unknown) => void) =>
      ipc.on('bounce-event', (_event, d) => cb(d)),

    // Record take processed print (ADR-0174): the take starts and stops
    // through start/stop-record-take with `print`; this hot-swaps the
    // running print's mix. Pro.
    setRecordPrintMix: (mix: SessionMixDto) => ipc.invoke('set-record-print-mix', mix),
    onRecordPrintEvent: (cb: (event: LivePrintEvent) => void) =>
      ipc.on('record-print-event', (_event, d) => cb(d as LivePrintEvent)),

    onLiveEvent: (cb: (data: unknown) => void) =>
      ipc.on('live-event', (_event, d) => cb(d)),

    onAnalysisResult: (cb: (data: unknown) => void) =>
      ipc.on('analysis-result', (_event, d) => cb(d)),

    onMenuOpenFile: (cb: (filePath: string) => void) =>
      ipc.on('menu-open-file', (_event, fp) => cb(fp)),

    // Updates
    checkForUpdates: () => ipc.invoke('check-for-updates'),
    openReleasePage: (url?: string) => ipc.invoke('open-release-page', url),
    onUpdateAvailable: (cb: (info: UpdateInfo) => void) =>
      ipc.on('update-available', (_event, info) => cb(info)),
    onUpdateStatus: (cb: (status: UpdateStatus) => void) =>
      ipc.on('update-status', (_event, s) => cb(s)),
    downloadUpdate: () => ipc.invoke('download-update'),
    installUpdate: () => ipc.invoke('install-update'),
    onUpdateDownloadStatus: (cb: (s: UpdateDownloadStatus) => void) =>
      ipc.on('update-download-status', (_event, s) => cb(s)),

    // Opt-in crash reporting (#473) — reportRendererError is validated fresh
    // in main (never trusted from the renderer); recordAppEvent pushes a
    // safe event name onto the breadcrumb ring buffer a crash payload later
    // includes.
    reportRendererError: (input: { message: string; stack?: string }) =>
      ipc.invoke('report-renderer-error', input),
    recordAppEvent: (name: string) => ipc.invoke('record-app-event', name),
    // Usage signals (v0.9.18) — main revalidates the name and props.
    recordUsageSignal: (name: string, props?: Record<string, string | boolean>) =>
      ipc.invoke('record-usage-signal', name, props),

    removeAllListeners: (ch: string) => ipc.removeAllListeners(ch),
  } satisfies SoundBuddyApi;
}

/* c8 ignore start -- Electron framework wiring: contextBridge only exists in
   a real sandboxed preload context; the bridge it exposes is fully covered
   via createBridge() in preload.test.ts. */
contextBridge.exposeInMainWorld('soundBuddy', createBridge(ipcRenderer, webUtils));
/* c8 ignore stop */
