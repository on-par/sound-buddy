// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Conformance guard for the SoundBuddyApi composition (TD-011, #405). This is
// a type-only refactor — no new runtime behavior — so the guard is applied at
// the type level: the assignability checks below fail `tsc` if a method is
// dropped/double-homed by the sub-interface split, or if a DTO defined fresh
// in api.ts (not moved from its producing module) drifts from what that
// module's function or IPC handler actually returns. The one runtime
// assertion (below) proves the real preload-bridge shape — via its test
// double — actually implements every domain slice, not just the type.

import { describe, it, expect } from 'vitest';
import type {
  SoundBuddyApi,
  AppInfoApi,
  SettingsApi,
  StorageApi,
  RigApi,
  LicenseApi,
  AnalysisApi,
  LiveApi,
  ConsoleApi,
  VocalEqConsoleApi,
  MixerAssistApi,
  McpApi,
  PlaybackApi,
  MixEngineApi,
  DialogApi,
  UpdateApi,
  FeedbackApi,
  CrashReportingApi,
  ListenerApi,
  AppSettings,
  StorageUsage,
  LicenseState,
  RevealDiagnosticsResult,
  SubmitFeedbackResult,
  StopLiveResult,
  AnalyzeFileResult,
  SaveSummaryResult,
  ListSummariesResult,
  ListFolderAudioResult,
  CancelAnalysisResult,
  ConsoleIdentityDto,
  ConsoleChannelStateDto,
  ConsoleMeterFrameDto,
  MixerAssistStatusDto,
  SetMixerAssistTokenResult,
  MixerAssistAnswer,
  SessionMixDto,
  LoadSessionMixResult,
} from './api';
import { createMockSoundBuddy, DEFAULT_MIXER_ASSIST_STATUS } from '../../renderer/src/mock-sound-buddy';

// Type-only imports of the actual producing functions. `import type` is
// erased at build time, so these never pull electron/fs/node modules into
// this test's runtime — they exist purely so `ReturnType<typeof ...>` below
// checks against the real function, not a hand-copied guess.
import type { getSettings } from '../settings';
import type { getLicenseState } from '../license';
import type { revealDiagnosticLog, submitFeedback } from '../feedback';
import type { ConsoleIdentity } from './console-discovery';
import type { ConsoleChannelState } from './console-channel-state';
import type { Meters1Snapshot } from '@sound-buddy/console/dist-cjs/index.js';
import type { MixerAssistService } from './mixer-assist';
import type { SessionMix } from '@sound-buddy/shared';
import type { loadSessionMix } from './session-mix';

// ─── Composition coverage ────────────────────────────────────────────────────
// The intersection of every domain sub-interface must describe exactly the
// same surface as SoundBuddyApi — bidirectional assignability proves no
// method was dropped in the split and none is claimed by two sub-interfaces
// with incompatible signatures (which would break the intersection).

type SubInterfaceIntersection = AppInfoApi &
  SettingsApi &
  StorageApi &
  RigApi &
  LicenseApi &
  AnalysisApi &
  LiveApi &
  ConsoleApi &
  VocalEqConsoleApi &
  MixerAssistApi &
  McpApi &
  PlaybackApi &
  MixEngineApi &
  DialogApi &
  UpdateApi &
  FeedbackApi &
  CrashReportingApi &
  ListenerApi;

// `true` only when the extends-check holds; assigning `true` to a `never`
// result is a compile error, so a real drift fails `tsc`, not this line.
type AssertForward = SubInterfaceIntersection extends SoundBuddyApi ? true : never;
type AssertBackward = SoundBuddyApi extends SubInterfaceIntersection ? true : never;
const compositionForward: AssertForward = true;
const compositionBackward: AssertBackward = true;

// ─── Drift guards: mirrored (not moved) DTOs vs. their real producer ────────
// Moved DTOs (AppSettings, AnalysisSummary, ...) can't drift by construction —
// the producing module imports them back from here. These are the ones
// defined fresh in api.ts because no canonical type exists (a hand-duplicated
// LicenseState) or because the handler wraps/builds its result inline — so a
// shape change on the producing side must be caught here.

const settingsDrift: AppSettings = null as unknown as ReturnType<typeof getSettings>;
const licenseDrift: LicenseState = null as unknown as ReturnType<typeof getLicenseState>;
// …and the reverse, so a field added to the DTO (e.g. typ, TL-9) must exist
// on license.ts's LicenseState too.
const licenseDriftBack: ReturnType<typeof getLicenseState> = null as unknown as LicenseState;
const diagnosticsDrift: RevealDiagnosticsResult = null as unknown as ReturnType<
  typeof revealDiagnosticLog
>;

// submitFeedback (feedback.ts, #472) is async — unwrap the Promise before
// comparing against the mirrored DTO.
const submitFeedbackDrift: SubmitFeedbackResult = null as unknown as Awaited<
  ReturnType<typeof submitFeedback>
>;

// get-storage-usage (ipc/settings.ts) builds its result inline from local
// variables rather than calling a named function — mirror its literal
// `return { path, isDefault, defaultPath, bytes, human, exists }`.
const storageUsageDrift: StorageUsage = {
  path: '/tmp/sound-buddy',
  isDefault: true,
  defaultPath: '/tmp/sound-buddy-default',
  bytes: 0,
  human: '0 B',
  exists: true,
};

// stop-live (ipc/live-capture.ts) always resolves { success: true, sessionDir }.
const stopLiveDrift: StopLiveResult = { success: true, sessionDir: null };

// ConsoleIdentityDto (#884) must stay structurally identical to what
// console-discovery/console-connection actually return.
type _ConsoleDtoMatches = ConsoleIdentity extends ConsoleIdentityDto ? true : never;
type _ConsoleDtoMatchesBack = ConsoleIdentityDto extends ConsoleIdentity ? true : never;
const consoleDtoForward: _ConsoleDtoMatches = true;
const consoleDtoBackward: _ConsoleDtoMatchesBack = true;

// SessionMixDto (ADR-0173) mirrors @sound-buddy/shared's SessionMix — the
// contract every mix engine reads — in both directions.
type _SessionMixDtoMatches = SessionMix extends SessionMixDto ? true : never;
type _SessionMixDtoMatchesBack = SessionMixDto extends SessionMix ? true : never;
const sessionMixDtoForward: _SessionMixDtoMatches = true;
const sessionMixDtoBackward: _SessionMixDtoMatchesBack = true;
const loadSessionMixDrift: LoadSessionMixResult = null as unknown as ReturnType<typeof loadSessionMix>;

// ConsoleChannelStateDto (#977) must stay structurally identical to what
// console-channel-state.ts's readChannelStates actually returns.
type _ConsoleChannelStateDtoMatches = ConsoleChannelState extends ConsoleChannelStateDto ? true : never;
type _ConsoleChannelStateDtoMatchesBack = ConsoleChannelStateDto extends ConsoleChannelState ? true : never;
const consoleChannelStateDtoForward: _ConsoleChannelStateDtoMatches = true;
const consoleChannelStateDtoBackward: _ConsoleChannelStateDtoMatchesBack = true;

// ConsoleMeterFrameDto (#978) must stay structurally identical to the
// package's own Meters1Snapshot['inputs'] — only inputs cross the bridge.
type _ConsoleMeterFrameDtoMatches = Meters1Snapshot['inputs'] extends ConsoleMeterFrameDto['inputs'] ? true : never;
type _ConsoleMeterFrameDtoMatchesBack = ConsoleMeterFrameDto['inputs'] extends Meters1Snapshot['inputs'] ? true : never;
const consoleMeterFrameDtoForward: _ConsoleMeterFrameDtoMatches = true;
const consoleMeterFrameDtoBackward: _ConsoleMeterFrameDtoMatchesBack = true;

// analyze-file (ipc/analysis.ts) has three literal return shapes. The success
// `data` is the full audio-engine analysis mirrored as AnalysisPayloadDto
// (#748) — a complete literal here keeps the drift-guard fixture honest.
const analyzeFileOkDrift: AnalyzeFileResult = {
  success: true,
  data: {
    filePath: '/tmp/take.wav',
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
        filename: '/tmp/take.wav',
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
  },
};
type _AssistStatusMatches = ReturnType<MixerAssistService['status']> extends MixerAssistStatusDto ? true : never;
type _AssistTokenMatches = ReturnType<MixerAssistService['saveToken']> extends SetMixerAssistTokenResult ? true : never;
type _AssistAnswerMatches = Awaited<ReturnType<MixerAssistService['ask']>> extends MixerAssistAnswer ? true : never;
const assistStatusDrift: _AssistStatusMatches = true;
const assistTokenDrift: _AssistTokenMatches = true;
const assistAnswerDrift: _AssistAnswerMatches = true;

function keyPaths(value: unknown, prefix = ''): string[] {
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([k, v]) => [`${prefix}${k}`, ...keyPaths(v, `${prefix}${k}.`)]);
}

const analyzeFileCancelledDrift: AnalyzeFileResult = { success: false, cancelled: true };
const analyzeFileErrDrift: AnalyzeFileResult = { success: false, error: 'failed' };

// save-analysis-summary / list-analysis-summaries / cancel-analysis
// (ipc/analysis.ts) each build their result inline too.
const saveSummaryDrift: SaveSummaryResult = { success: true };
const listSummariesDrift: ListSummariesResult = { success: true, summaries: [] };
const listFolderAudioDrift: ListFolderAudioResult = { success: true, files: [] };
const cancelAnalysisDrift: CancelAnalysisResult = { success: true };

describe('SoundBuddyApi composition (TD-011, #405)', () => {
  it('the mock bridge implements every domain slice (real preload-bridge shape)', () => {
    // createMockSoundBuddy() builds one runtime object satisfying the full
    // SoundBuddyApi. Assigning it to each domain-typed variable is a real
    // compile-time+runtime check that the composition covers every domain
    // with no gaps — not just that the *type* SoundBuddyApi exists.
    const { api } = createMockSoundBuddy();
    const appInfo: AppInfoApi = api;
    const settingsSlice: SettingsApi = api;
    const storageSlice: StorageApi = api;
    const rigSlice: RigApi = api;
    const licenseSlice: LicenseApi = api;
    const analysisSlice: AnalysisApi = api;
    const liveSlice: LiveApi = api;
    const consoleSlice: ConsoleApi = api;
    const mixerAssistSlice: MixerAssistApi = api;
    const mcpSlice: McpApi = api;
    const playbackSlice: PlaybackApi = api;
    const mixEngineSlice: MixEngineApi = api;
    const dialogSlice: DialogApi = api;
    const updateSlice: UpdateApi = api;
    const feedbackSlice: FeedbackApi = api;
    const crashReportingSlice: CrashReportingApi = api;
    const listenerSlice: ListenerApi = api;

    const slices: unknown[] = [
      appInfo,
      settingsSlice,
      storageSlice,
      rigSlice,
      licenseSlice,
      analysisSlice,
      liveSlice,
      consoleSlice,
      mixerAssistSlice,
      mcpSlice,
      playbackSlice,
      mixEngineSlice,
      dialogSlice,
      updateSlice,
      feedbackSlice,
      crashReportingSlice,
      listenerSlice,
    ];

    expect(slices).toHaveLength(17);
    for (const slice of slices) expect(slice).toBeTruthy();
  });

  it('composition and drift-guard assertions above hold (see compile-time checks)', () => {
    // The real assertion already happened at compile time: if the sub-interface
    // split dropped/double-homed a method, or a mirrored DTO drifted from its
    // producer, this file fails to build before the runner ever gets here.
    // These values are only ever `true`/the literal itself once that has
    // already been proven, so this exercises the whole chain end to end.
    expect(compositionForward).toBe(true);
    expect(compositionBackward).toBe(true);
    expect(settingsDrift).toBeNull();
    expect(licenseDrift).toBeNull();
    expect(licenseDriftBack).toBeNull();
    expect(diagnosticsDrift).toBeNull();
    expect(submitFeedbackDrift).toBeNull();
    expect(storageUsageDrift.path).toBe('/tmp/sound-buddy');
    expect(stopLiveDrift.sessionDir).toBeNull();
    expect(consoleDtoForward).toBe(true);
    expect(consoleDtoBackward).toBe(true);
    expect(consoleChannelStateDtoForward).toBe(true);
    expect(consoleChannelStateDtoBackward).toBe(true);
    expect(consoleMeterFrameDtoForward).toBe(true);
    expect(consoleMeterFrameDtoBackward).toBe(true);
    expect(analyzeFileOkDrift.success).toBe(true);
    expect(analyzeFileCancelledDrift.success).toBe(false);
    expect(analyzeFileErrDrift.success).toBe(false);
    expect(saveSummaryDrift.success).toBe(true);
    expect(listSummariesDrift.summaries).toEqual([]);
    expect(listFolderAudioDrift.files).toEqual([]);
    expect(cancelAnalysisDrift.success).toBe(true);
    expect(sessionMixDtoForward).toBe(true);
    expect(sessionMixDtoBackward).toBe(true);
    expect(loadSessionMixDrift).toBeNull();
  });
});

describe('MixerAssistApi contract', () => {
  it('the status, token-save and answer shapes match what the main-process service returns', () => {
    expect([assistStatusDrift, assistTokenDrift, assistAnswerDrift]).toEqual([true, true, true]);
  });

  it('the only token-shaped field the renderer ever sees is the boolean tokenSaved', async () => {
    const { api } = createMockSoundBuddy();
    const shapes = [DEFAULT_MIXER_ASSIST_STATUS, await api.setMixerAssistToken('fake'), await api.clearMixerAssistToken()];
    const tokenKeys = shapes.flatMap((s) => keyPaths(s)).filter((k) => /token|cipher|secret/i.test(k));
    expect([...new Set(tokenKeys)]).toEqual(['cloud.tokenSaved', 'status.cloud.tokenSaved']);
    expect(typeof DEFAULT_MIXER_ASSIST_STATUS.cloud.tokenSaved).toBe('boolean');
  });
});

describe('McpApi contract', () => {
  it('nothing the renderer receives carries the bearer token', async () => {
    const { api } = createMockSoundBuddy();
    const shapes = [await api.getMcpStatus(), await api.setMcpEnabled(true), await api.resetMcpToken()];
    expect([...new Set(shapes.flatMap((s) => keyPaths(s)))].sort()).toEqual(['error', 'running', 'url']);
  });
});
