// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// The typed IPC contract shared between the Electron preload bridge
// (electron/preload.ts), the main-process handlers (electron/ipc/*.ts), and
// the renderer's useElectron() hook (renderer/src/useElectron.ts). This file
// is pulled into BOTH tsc programs (app/tsconfig.json's CommonJS/node
// program and app/renderer/tsconfig.json's Bundler/DOM program), so it MUST
// stay dependency-free — no imports of `electron`, node builtins, or any
// main-process module.
//
// This is also the renderer-safe DTO home (TD-011, #405): node-side modules
// that produce these shapes (settings.ts, storage.ts, ...)
// import their DTOs back from here — a one-way dependency toward the
// boundary type — so the shape is defined exactly once and can't drift.
// `SoundBuddyApi` itself is decomposed into cohesive per-domain
// sub-interfaces (AnalysisApi, LiveApi, ...) so a client can depend on a
// narrow slice instead of the full ~50-method surface; the runtime bridge
// stays a single `window.soundBuddy` object (see api.contract.test.ts for the
// coverage/drift guards).
//
// A few payloads stay `Promise<unknown>` deliberately: the streaming event
// callbacks (`onLiveEvent`, `onPlaybackEvent`, `onAnalysisResult`) —
// sharpening those would drag a large heterogeneous event union into the
// renderer program. `analyzeFile`'s `data` is typed now (#748): it carries the
// mirrored AnalysisPayloadDto, so audio-engine's node-only types still never
// enter the renderer program. See the TD-011 PR for the full list.

import type { FeatureFlagOverrides, FeatureFlags } from '../feature-flags';

export interface UpdateSettingsPatch {
  idealProfile?: string;
  customIdealProfiles?: unknown[];
  storageDir?: string;
  usageSignalEnabled?: boolean;
  channelLabels?: Record<string, Record<string, string>>;
  channelGroups?: Record<string, PersistedChannelGroup[]>;
  inputInstrumentProfiles?: Record<string, Record<string, string>>;
  inputLevels?: Record<string, InputLevelSetting>;
  crashReportingEnabled?: boolean;
  liveAdjustmentsEnabled?: boolean;
  vocalAutoEqEnabled?: boolean;
  vocalAutoEqConsoleWriteEnabled?: boolean;
  advancedFeaturesEnabled?: boolean;
  lineCheckCalibrationEnabled?: boolean;
  shareChurchName?: string;
  weeklyReminderEnabled?: boolean;
  weeklyReminderServiceDay?: number;
  liveEqPaneWidth?: number;
  measurementDeviceName?: string;
  lastAppMode?: string;
  gradingProfile?: 'casual' | 'broadcast';
  gradingRubric?: GradingRubricOverrides;
  consoleNetworkConsentGranted?: boolean;
  soundcheckBuses?: SoundcheckBus[];
  splCalibrationOffsetDb?: number | null;
  mixerAttentionCap?: MixerAttentionCap;
  mixerCloudAssistEnabled?: boolean;
  mixerLocalAssistEnabled?: boolean;
  mixerCloudAssistBinaryPath?: string;
  mixerLocalAssistEndpoint?: string;
  mixerLocalAssistModel?: string;
  mixerTabEnabled?: boolean;
  multitrackRecordEnabled?: boolean;
  featureFlagOverrides?: FeatureFlagOverrides;
  recordTracks?: RecordTrackSet;
}

export const MIXER_ASSIST_BINARY_PATH_MAX_LEN = 1024;
export const MIXER_ASSIST_ENDPOINT_MAX_LEN = 512;
export const MIXER_ASSIST_MODEL_MAX_LEN = 128;

export const MIXER_ATTENTION_CAPS = [2, 3] as const;
export type MixerAttentionCap = (typeof MIXER_ATTENTION_CAPS)[number];
export const DEFAULT_MIXER_ATTENTION_CAP: MixerAttentionCap = 3;

/**
 * The user-editable grading rubric (Settings ▸ Grading ▸ Rubric). Each key is a
 * grading.js CONFIG leaf path ("section.key") — the graded thresholds the
 * Settings editor exposes — plus `symptoms.thresholdOffsetDb`, a uniform dB
 * shift applied to every rules-engine symptom threshold (the rules engine keeps
 * owning the per-rule numbers, per ADR-0098). Values are ABSOLUTE thresholds
 * layered over the active strictness profile; an absent key means "use the
 * profile's default". The list is the single source both the main-process
 * sanitizer and the renderer editor iterate, so the two can never drift.
 */
export const GRADING_RUBRIC_KEYS = [
  'rms.acceptableMin',
  'rms.acceptableMax',
  'lufs.acceptableMin',
  'lufs.acceptableMax',
  'truePeak.ceiling',
  'dynamicRange.good',
  'dynamicRange.check',
  'bandBalance.hotDiff',
  'bandBalance.severeHotDiff',
  'bandBalance.quietDiff',
  'centroid.min',
  'centroid.max',
  'symptoms.thresholdOffsetDb',
] as const;
export type GradingRubricKey = (typeof GRADING_RUBRIC_KEYS)[number];
export type GradingRubricOverrides = Partial<Record<GradingRubricKey, number>>;
/**
 * Per-key sane span, enforced by the main-process sanitizer and rendered as
 * the editor's min/max. The signs matter as much as the magnitudes: a
 * negative "band drops a letter" would fail every recording, a positive
 * "band too quiet" would flag every band. Anything outside is a corrupted or
 * nonsensical setting and is dropped, not clamped, so the profile default
 * applies.
 */
export const GRADING_RUBRIC_BOUNDS: Record<GradingRubricKey, { min: number; max: number }> = {
  'rms.acceptableMin': { min: -60, max: 0 },
  'rms.acceptableMax': { min: -60, max: 0 },
  'lufs.acceptableMin': { min: -60, max: 0 },
  'lufs.acceptableMax': { min: -60, max: 0 },
  'truePeak.ceiling': { min: -20, max: 0 },
  'dynamicRange.good': { min: 0, max: 60 },
  'dynamicRange.check': { min: 0, max: 60 },
  'bandBalance.hotDiff': { min: 0, max: 60 },
  'bandBalance.severeHotDiff': { min: 0, max: 60 },
  'bandBalance.quietDiff': { min: -60, max: 0 },
  'centroid.min': { min: 20, max: 20000 },
  'centroid.max': { min: 20, max: 20000 },
  'symptoms.thresholdOffsetDb': { min: -20, max: 20 },
};

export interface AnalyzeFileOpts {
  filePath: string;
}

/** electron/scene-diff.ts's computeSceneDiff() input for the diff-scenes IPC handler (#264). */
export interface DiffScenesOpts {
  pathA: string;
  pathB: string;
}

export interface StartLiveOpts {
  device?: string;
  // Channel-config tokens: "N" (mono) or "N-M" (stereo pair), e.g. ["0","1-2"].
  channels?: string[];
  windowSecs: number;
  // Real-time meter cadence in seconds (default 0.1 in stream.py).
  intervalSecs?: number;
  // "monitor" (default) = live view only; "record" = also capture a session.
  mode?: 'monitor' | 'record';
  // Optional output folder for Record mode (defaults to ~/Music/Sound Buddy).
  recordDir?: string;
  // Record mode: which strips to arm as session stems, as channel-config
  // tokens (e.g. ['0', '2-3']). Omitted ⇒ stream.py arms all configured strips.
  arm?: string[];
  // Record mode: per-strip display labels aligned index-for-index with
  // `channels`; '' = unlabeled. Only sent in record mode (#482).
  labels?: string[];
}

/**
 * Options for the secondary measurement-only stream (#460, ADR 0003). A second
 * stream.py monitor process reading a dedicated room mic (USB measurement mic
 * or the Mac's built-in mic) independently of the board's multitrack capture.
 * Always monitor mode — it never records stems (no session-dir), so it carries
 * neither `mode`, `recordDir`, `arm`, nor `labels`.
 */
export interface StartMeasurementOpts {
  // Input device index-as-string or name, resolved by the renderer from the
  // persisted device NAME at start time (resilient to device reordering, same
  // rationale as CaptureRig.deviceName).
  device: string;
  windowSecs: number;
  // Meter cadence in seconds (default 0.1 in stream.py), mirrors StartLiveOpts.
  intervalSecs?: number;
  // 0-based input index on `device` to meter (#1524). Omitted means 0 — the
  // Settings-started room mic never sends this, keeping it on channel 0.
  channel?: number;
}

/**
 * One input of a Record take (#1648): a device plus ONE channel-config token —
 * "N" (mono) or "N-M" (stereo pair), the same grammar as StartLiveOpts.channels.
 */
export interface RecordTakeSource {
  // Input device index-as-string; '' or omitted = the system default input.
  device?: string;
  channels: string;
}

/**
 * Options for the header Record take (#1648): exactly two sources — the
 * board's Main mix and the Measurement (room) input — each recorded by its own
 * stream.py record process into `<take>/main` and `<take>/measurement`. Runs on
 * dedicated slots, independent of start-live (Session) and start-measurement
 * (the Live RTA listen).
 */
export interface StartRecordTakeOpts {
  main: RecordTakeSource;
  measurement: RecordTakeSource;
  windowSecs: number;
  intervalSecs?: number;
  // Parent folder for the take (defaults to ~/Music/Sound Buddy, like start-live).
  recordDir?: string;
  // #1844: extra inputs armed on Analyze, recorded alongside Main +
  // Measurement. Inputs on one device share one stream.py process writing
  // `<take>/inputs-<n>/`. Omitted or empty = the Main + Measurement take.
  armed?: ArmedRecordInput[];
  // ADR-0174: "Print processed mix". When set, the armed tracks (all on one
  // device) are recorded by the native live engine instead of stream.py: the
  // same dry stems + session.json in `<take>/inputs-1/`, plus main.wav and one
  // WAV per `print: true` bus in `<take>/print/`. Omitted = nothing changes.
  print?: RecordPrintOpts;
}

/** ADR-0174: the processed print of a Record take. */
export interface RecordPrintOpts {
  // CoreAudio name of the device every armed track is on (the Record tab's
  // RecordTrack.deviceName), which the native engine opens.
  deviceName: string;
  // Track ids t1…tN in armed order (stream.py's ids). Main is always printed;
  // buses print when `print: true`.
  mix: SessionMixDto;
  // Send Main and device-routed buses to the interface's outputs.
  playOut: boolean;
}

/**
 * #1844: one input armed on Analyze beyond Main + Measurement — a device the
 * Mac can see plus ONE channel token ("N" mono / "N-M" stereo), with the label
 * its stem is named after.
 */
export interface ArmedRecordInput extends RecordTakeSource {
  label: string;
}

/** #1844: monitor the armed inputs — meters always, speaker output when `hear`. */
export interface StartRecordMonitorOpts {
  inputs: ArmedRecordInput[];
  hear: boolean;
  windowSecs: number;
  intervalSecs?: number;
}

/** One armed input's live level, keyed by its device + channel token. */
export interface RecordMonitorLevel {
  device: string;
  channels: string;
  rms: number;
  peak: number;
  clipping: boolean;
}

/** `record-monitor-event` payloads: a meter tick or a monitor/process problem. */
export type RecordMonitorEvent =
  | { type: 'levels'; levels: RecordMonitorLevel[] }
  | { type: 'hear'; device: string; active: boolean; error?: string }
  | { type: 'error'; device: string; error: string };

/** `take-playback-event` payloads from the take's playback.py child. */
export type TakePlaybackEvent =
  | { type: 'progress'; elapsed: number; duration: number }
  | { type: 'ended' }
  | { type: 'error'; error: string };

export interface StartRecordTakeResult {
  success: boolean;
  error?: string;
  micAccess?: string;
  // start-record-take only: the parent folder the take is being written to,
  // and whether the configured recording folder (storageDir) could not be
  // created so the take fell back to the platform default.
  recordDir?: string;
  usedDefaultDir?: boolean;
}

/**
 * One track of a record rig or of the persisted Record tab track list. The
 * device is matched by NAME (device indexes shift on replug, same rationale as
 * CaptureRig.deviceName); `channels` is one stream.py token ("N" mono or
 * "N-M" stereo, 0-based); `label` is the track name its stem is named after.
 */
export interface RecordRigTrack {
  deviceName: string;
  channels: string;
  label: string;
}

/**
 * A saved Record tab rig: a named, ordered track list plus the Hear choice.
 * Separate from CaptureRig (Session capture rigs): different shape and
 * consumer. Saved through the Pro-gated save-record-rigs IPC.
 */
export interface RecordRig {
  id: string;
  name: string;
  tracks: RecordRigTrack[];
  hear: boolean;
  /** ISO 8601 save time. */
  savedAt: string;
}

/** The Record tab's active track list, restored at launch (Hear always off). */
export interface RecordTrackSet {
  tracks: RecordRigTrack[];
  /** The rig the list was last recalled from or saved as, or null. */
  rigId: string | null;
}

/** Absolute stem WAV paths of a finalized take; null = that source wrote nothing. */
export interface RecordTakeFiles {
  main: string | null;
  measurement: string | null;
}

export interface StopRecordTakeResult {
  success: boolean;
  // The take folder, or null when no source finalized a stem.
  takeDir: string | null;
  files: RecordTakeFiles;
  // #1844: absolute stem paths the armed inputs wrote (empty when none armed).
  armed: string[];
  // #1844: a take-level session.json was written, so the take plays back as one.
  playable: boolean;
  // #1844: stem labels left out of playback (a different sample rate than the
  // first stem — playback.py does no sample-rate conversion).
  playbackSkipped: string[];
  // ADR-0174: absolute paths of the processed print (main.wav, bus-*.wav);
  // empty when the take did not print.
  prints?: string[];
}

export interface StartPlaybackOpts {
  // Session folder holding session.json + stem WAVs (from a Record capture).
  sessionDir: string;
  // Output device index or name; omitted ⇒ playback.py uses the default output.
  device?: string;
  // Routing spec mapping track → output channel(s), e.g. "0:0,1:2-3".
  route?: string;
  // Progress/level cadence in seconds (default 0.1 in playback.py).
  intervalSecs?: number;
  // Start playback at this many seconds into the session; omitted/≤0 plays from the start.
  startOffsetSecs?: number;
  // Force the stereo master mixdown fold even on a big-enough device.
  master?: boolean;
  // Play through this session mix (ADR-0173) instead of `route`: the main
  // process validates it, saves it as the session's mix.json, and starts
  // playback.py with --mix on it.
  mix?: SessionMixDto;
}

// ─── Session mix DTOs (ADR-0168, ADR-0173) ──────────────────────────────────
// Mirror @sound-buddy/shared's SessionMixDto (packages/shared/src/mix-model.ts).
// Deliberately duplicated rather than imported: this file must stay
// dependency-free (see the file header). Kept in sync by the bidirectional
// drift guard in api.contract.test.ts.

export interface MixSendDto {
  busId: string;
  levelDb: number;
  timing: 'pre' | 'post';
}

export interface MixInsertDto {
  kind: 'au';
  componentId: string;
  name: string;
  bypass: boolean;
  state?: string;
}

export interface MixTrackStripDto {
  trackId: string;
  gainDb: number;
  pan: number;
  mute: boolean;
  solo: boolean;
  destination: string;
  sends: MixSendDto[];
  inserts: MixInsertDto[];
  directOut: number[] | null;
}

export interface MixBusDto {
  id: string;
  name: string;
  kind: 'group' | 'aux';
  gainDb: number;
  mute: boolean;
  output: 'main' | number[];
  inserts: MixInsertDto[];
  print: boolean;
}

export interface MixMainDto {
  gainDb: number;
  mute: boolean;
  output: number[];
  inserts: MixInsertDto[];
}

export interface SessionMixDto {
  version: 1;
  tracks: MixTrackStripDto[];
  buses: MixBusDto[];
  main: MixMainDto;
}

/** load-session-mix: the saved mix.json, or (saved: false) the default mix
 *  for the session's tracks when the session has no mix yet. */
export type LoadSessionMixResult =
  | { success: true; saved: boolean; mix: SessionMixDto }
  | { success: false; error: string };

export interface SaveSessionMixOpts {
  sessionDir: string;
  // null turns the mixer off for this session (removes mix.json).
  mix: SessionMixDto | null;
}

export interface SetPlaybackMixOpts {
  sessionDir: string;
  mix: SessionMixDto;
}

export interface StartBounceOpts {
  sessionDir: string;
  mix: SessionMixDto;
}

export interface SetPlaybackRoutesOpts {
  // Full routing spec in playback.py's grammar, e.g. "0:0,1:2-3". Sent whole
  // (idempotent, last-wins) so a hot-swap can't interleave partial edits.
  route: string;
}

export interface AnalysisProgress {
  stage?: string;
  status: string;
}

export interface UpdateInfo {
  version: string;
  url: string;
  notes: string;
}

export interface UpdateStatus {
  state: string;
  version?: string;
}

/** Mirrors electron/auto-updater.ts's UpdateDownloadStatus (#625). */
export type UpdateDownloadStatus =
  | { state: 'downloading'; receivedBytes: number; totalBytes: number; percent: number }
  | { state: 'done'; version: string }
  | { state: 'cancelled' }
  | { state: 'error'; message: string };

/** Standard IPC result envelope used by mutating/side-effecting handlers. */
export interface OperationResult {
  success: boolean;
  error?: string;
}

// ─── Settings / capture-rig DTOs (moved from electron/settings.ts, TD-011) ───
// settings.ts imports these back via `import type { ... } from './ipc/api'`
// and re-exports them so its existing consumers (settings.test.ts,
// ipc/settings.ts) don't need to change their import path.

/**
 * One strip of a rig's channel config — mirrors the renderer's inline shape
 * (`{ kind, a, b }` at index.html ~896). `a`/`b` are device channel indices;
 * `b` is only meaningful for a stereo pair. `label` is written later by #39.
 */
export interface CaptureRigChannel {
  kind: 'mono' | 'stereo';
  a: number;
  b: number;
  label?: string;
}

/**
 * A saved preflight baseline (#373): the channel assignments + routing snapshot
 * the engineer confirms pre-service, later diffed against the live config to
 * surface drift. Excludes per-strip arming (a capture choice, not routing).
 */
export interface PreflightBaseline {
  deviceName: string;
  strips: Array<{ kind: 'mono' | 'stereo'; a: number; b: number; label?: string }>;
  /** ISO 8601 capture time, for "baseline saved <when>" UI. */
  savedAt: string;
}

/**
 * A saved capture setup ("rig"): a named device + channel + capture config the
 * user can reload instead of re-seeding defaults each launch. The device is
 * matched by {@link deviceName}, not index, so it survives device reordering.
 */
export interface CaptureRig {
  /** Stable id, generated on create. */
  id: string;
  name: string;
  /** Input device matched by name (resilient to reordering). */
  deviceName: string;
  channelConfig: CaptureRigChannel[];
  mode: 'monitor' | 'record';
  recordDir: string;
  /** Real-time meter cadence (ms). */
  intervalMs: number;
  /** Rolling analysis window (seconds). */
  windowSecs: number;
  /** Pre-service checklist baseline (#373); optional until an engineer saves one. */
  baseline?: PreflightBaseline;
}

/**
 * One persisted named channel group (#483): `members` are strip indices, in
 * manual display order (not sorted). `collapsed` is omitted (≡ false/expanded)
 * unless the engineer has folded the group. Mirrors the renderer's
 * `ChannelGroup` shape (live-capture-panel.ts) at the persistence boundary.
 */
export interface PersistedChannelGroup {
  name: string;
  members: number[];
  collapsed?: boolean;
}

/**
 * One persisted Virtual Soundcheck bus (#756): a label/filename match
 * `pattern` plus a saved output-channel `base`. When a multi-track session's
 * routes are (re)seeded, any track whose label or stem basename matches the
 * pattern auto-routes to that bus's output channel. A newly-defined bus does
 * NOT retro-route an already-loaded session — it applies on the next
 * import/reseed (see the chooseSession keepPriorRoutes branch, ADR-0012).
 */
export interface SoundcheckBus {
  /** Stable id, generated on create, for React keys and update/delete. */
  id: string;
  /** Display name, e.g. "Acoustic Guitar". */
  name: string;
  /** Match pattern, e.g. "ag". Lowercased at match time. */
  pattern: string;
  /** 0-indexed output-channel base the bus routes matched tracks to. */
  outputChannel: number;
}

export interface CustomIdealProfile {
  id: string;
  label: string;
  description: string;
  freqs: number[];
  dbOffsets: number[];
  source?: 'manual' | 'analysis';
  createdAt?: string;
  updatedAt?: string;
}

/** One EQ band of a stored vocal profile (mirrors audio-engine EqBand). */
export interface VocalProfileEqBand {
  type: 'lowCut' | 'lowShelf' | 'peq' | 'veq' | 'highShelf' | 'highCut';
  freqHz: number;
  gainDb: number;
  q: number;
}

/**
 * A saved vocalist fingerprint (#1939) — structurally the audio-engine
 * VocalFingerprint. What one singer on one mic sounded like when the engineer
 * approved their EQ; recalling it makes the vocal EQ coach target that sound.
 */
export interface VocalProfileRecord {
  version: 1;
  id: string;
  name: string;
  mic: string;
  createdAt: string;
  freqs: number[];
  rawDb: number[];
  approvedEq: { hpf: { freqHz: number; slope: 12 | 18 | 24 } | null; bands: VocalProfileEqBand[] } | null;
  lowFundamentalHz: number;
  persistentPeaks: Array<{ freqHz: number; prominenceDb: number; persistence: number }>;
}

export interface AppSettings {
  /** Selected ideal EQ profile id (PRD 05). Empty = auto by content type. */
  idealProfile: string;
  /** User-authored ideal EQ curves for analysis/report comparison. */
  customIdealProfiles: CustomIdealProfile[];
  /**
   * Folder where recordings, stems, and captured sessions are stored (#91).
   * Empty = the platform default (`~/Music/Sound Buddy`), resolved by the main
   * process. There is deliberately no size/count/duration cap on this folder —
   * storage is the user's own disk (#68). Users who want sync/backup point this
   * inside a folder their cloud client already syncs (iCloud/Dropbox/Drive).
   */
  storageDir: string;
  /** Saved capture setups. Default []. */
  rigs: CaptureRig[];
  /** Id of the currently selected rig, or null when none. Default null. */
  activeRigId: string | null;
  /**
   * The workspace mode (WorkspaceMode, mode-switch.ts) active when the app
   * last closed (#1405), e.g. 'live' or 'reportcard'. Default '' (= no
   * preference, boots on Report Card as before). Typed as a plain string
   * here rather than a union so the runtime mode list stays solely owned by
   * mode-switch.ts's isWorkspaceMode — an unrecognized or stale value is
   * just ignored at restore time, never rejected at the settings layer.
   */
  lastAppMode: string;
  /**
   * Opt-in anonymous usage counts (#145). Default false (off). This is a
   * persisted preference ONLY — no collection, batching, or network code
   * exists anywhere in the app, and none may be added until a receiving
   * endpoint ships in the worker (re-verify before wiring anything).
   */
  usageSignalEnabled: boolean;
  /**
   * Persisted per-device channel labels (#482): deviceName ('' = Default
   * Device) → strip token ("0" mono, "2-3" stereo) → display label. Restores
   * user-entered labels across monitor/live sessions without needing a saved
   * (Pro-gated) rig. No env layer — pure persisted data, like `rigs`.
   */
  channelLabels: Record<string, Record<string, string>>;
  /**
   * Persisted per-device named channel groups (#483): deviceName ('' =
   * Default Device) → ordered list of groups. Restores collapse state and
   * both group order and per-group member order across monitor/live sessions,
   * mirroring `channelLabels`'s per-device persistence (#482). No env layer —
   * pure persisted data, like `rigs`.
   */
  channelGroups: Record<string, PersistedChannelGroup[]>;
  /**
   * Persisted per-device instrument-profile overrides for live inputs (#524):
   * deviceName ('' = Default Device) → strip token ("0" mono, "2-3" stereo) →
   * profile id. Mirrors `channelLabels` (#482) exactly. No env layer — pure
   * persisted data, like `rigs`.
   */
  inputInstrumentProfiles: Record<string, Record<string, string>>;
  /**
   * Analyze Live Input level, remembered per input device: CoreAudio device name
   * → the hardware input volume (0..1) when the device has a settable one,
   * or the software trim in dB when it does not. No env layer. Optional in
   * the type only (getSettings always fills it, default {}) so existing
   * AppSettings literals need no edit.
   */
  inputLevels?: Record<string, InputLevelSetting>;
  /**
   * Opt-in crash reporting (#473). Default false (off). Unlike
   * usageSignalEnabled, this flag *does* gate real behavior — it controls
   * all capture and sending in crash-reporting.ts. No env layer: opt-in
   * must be an explicit user action, never a launch-time override.
   */
  crashReportingEnabled: boolean;
  /**
   * Opt-in experimental live adjustment recommendations (#522, epic #515).
   * Default false (off). Pure persisted UI gate — when false, Live Capture
   * shows no live-adjustment area; when true the renderer shows the
   * experimental (placeholder) recommendations area on the Live tab. No env
   * layer: enabling an experiment must be an explicit user action.
   */
  liveAdjustmentsEnabled: boolean;
  /**
   * Opt-in vocal auto-EQ coach (#1938, epic #1941). Default false (off). Pure
   * persisted UI gate (Settings ▸ Labs): when true, Analyze's live listening
   * view shows the deterministic vocal EQ coach for the listened channel. No
   * env layer: turning an experiment on must be an explicit user action.
   */
  vocalAutoEqEnabled: boolean;
  /**
   * Opt-in "Apply to console" for the vocal EQ coach (#1940, ADR-0171).
   * Default false. A separate Labs checkbox from vocalAutoEqEnabled because it
   * changes the live console: main refuses every channel EQ/HPF write unless
   * this AND consoleNetworkConsentGranted are both true. No env layer.
   */
  vocalAutoEqConsoleWriteEnabled: boolean;
  /**
   * Saved vocalist fingerprints (#1939). Not patchable via update-settings —
   * persisted only through the dedicated save-vocal-profiles IPC, validated
   * and capped at MAX_VOCAL_PROFILES in main.
   */
  vocalProfiles: VocalProfileRecord[];
  /**
   * Opt-in Advanced shell gate (#1421). Default true in the first Simple-mode
   * slice so shipped behavior is unchanged; false hides advanced workspace
   * tabs while leaving their routes/components in place. Has an env layer
   * (SOUND_BUDDY_ADVANCED_FEATURES) so e2e and development launches can force
   * the full shell without mutating settings.json.
   */
  advancedFeaturesEnabled: boolean;
  /**
   * Dark feature flag for the line-check calibration epic (#1463, epic #1462).
   * Default false (off). Pure persisted gate — nothing reads it yet; later
   * slices of #1462 will use it to decide whether a channel grades against a
   * per-strip line-check profile instead of today's baseline. Has an env layer
   * (SOUND_BUDDY_LINE_CHECK_CALIBRATION) so development and manual QA launches
   * can force it on without mutating settings.json, same rationale as
   * advancedFeaturesEnabled. Its Settings control is nested under
   * advancedFeaturesEnabled (#1419) — hidden, not removed, when Advanced is off.
   */
  lineCheckCalibrationEnabled: boolean;
  /**
   * Optional church name (#265) shown on the "Share Image" report-card
   * export. Default '' (blank) — an empty value means the shared image
   * carries no identifying information at all, the hard privacy constraint
   * behind the Share feature. No env layer: this is user-authored copy, not
   * a launch-time behavior toggle.
   */
  shareChurchName: string;
  /**
   * Opt-in local weekly reminder (#268). Default false (off). When true the
   * main process schedules a local OS notification the evening before
   * `weeklyReminderServiceDay`. Fully local — no server, no telemetry. No env
   * layer: opting in must be an explicit user action, same rationale as
   * crashReportingEnabled.
   */
  weeklyReminderEnabled: boolean;
  /**
   * Day of the week the user's service falls on (#268): 0 = Sunday … 6 =
   * Saturday, matching `Date.prototype.getDay()`. Default 0 (Sunday). Only
   * meaningful when `weeklyReminderEnabled` is true. No env layer — pure
   * persisted data, like `rigs`.
   */
  weeklyReminderServiceDay: number;
  /**
   * Persisted Live EQ pane width in px (#668): the shared "Room"/"Selected"
   * EQ pane replacing per-strip charts on the Live tab. Default
   * EQ_PANE_DEFAULT_W (360, live-capture-panel.ts). The renderer clamps this
   * into [EQ_PANE_MIN_W, EQ_PANE_MAX_W] on read/resize; main only sanitizes a
   * structurally invalid value (non-number, non-finite, non-positive) back to
   * the default — it does not know or enforce the renderer's clamp range.
   */
  liveEqPaneWidth: number;
  /**
   * Persisted preferred secondary measurement device, matched by NAME (#460).
   * Default '' (= none chosen). Pure persisted data like `rigs`, matched by
   * name (resilient to reordering, same rationale as `CaptureRig.deviceName`)
   * so the preference auto-resumes when the device re-enumerates. No env layer.
   */
  measurementDeviceName: string;
  /**
   * Grading-strictness profile (#266): 'casual' (default, today's fixed
   * thresholds, byte-identical) or 'broadcast' (every grade/score-gating
   * threshold tightened by the fixed BROADCAST_STRICTNESS_OFFSET_DB, see
   * grading.js). No env layer — pure persisted preference, like
   * measurementDeviceName.
   */
  gradingProfile: 'casual' | 'broadcast';
  /**
   * User rubric overrides layered over `gradingProfile` (see
   * GradingRubricOverrides). Default {} (= every threshold at the profile's
   * default). No env layer — pure persisted preference, like gradingProfile.
   */
  gradingRubric: GradingRubricOverrides;
  /**
   * Tier 2 (console-network / OSC-UDP) consent (#378). Default false (off).
   * Can only ever be set to `true` by the first-run
   * ConsoleNetworkConsentDialog's explicit "Allow" click — Settings may only
   * ever set it back to `false` (revoke). No env layer: granting console
   * network access must be an explicit user action.
   */
  consoleNetworkConsentGranted: boolean;
  /**
   * Persisted named soundcheck bus definitions (#756): a label/filename
   * pattern plus a saved output-channel base. When a multi-track session's
   * routes are (re)seeded, tracks whose label or stem basename matches a
   * bus's pattern auto-route to that bus's output (first match in definition
   * order wins). Default []. No env layer — pure persisted data, like `rigs`.
   */
  soundcheckBuses: SoundcheckBus[];
  /**
   * Room-level SPL calibration offset in dB (#846), or null when uncalibrated
   * (default). Set by the user comparing a handheld SPL meter against the live
   * Room dBFS reading: offset = meterSPL − appdBFS. When non-null the Live Room
   * stats row shows fmt(dBFS + offset) labelled "dB SPL"; when null it shows
   * relative dBFS exactly as #767 shipped it. One room-level value only — see
   * the SPL-calibration ADR. No env layer: calibrating is an explicit,
   * measured user action, never a launch-time override.
   */
  splCalibrationOffsetDb: number | null;
  mixerAttentionCap: MixerAttentionCap;
  mixerCloudAssistEnabled: boolean;
  mixerLocalAssistEnabled: boolean;
  mixerCloudAssistBinaryPath: string;
  mixerLocalAssistEndpoint: string;
  mixerLocalAssistModel: string;
  /**
   * Shows the Mixer tab, the read-only digital-mixer channel view (#1843).
   * Default true. Hidden regardless while Advanced features is off (Simple
   * mode) or the `mixer` feature flag (default on) is off. Not a feature flag
   * itself: the Suggest & Approve rail, Apply, and assist stay behind their
   * own flags. No env layer.
   */
  mixerTabEnabled: boolean;
  /** Turns the `record` feature flag on while featureFlagOverrides has no `record` entry. Default false. */
  multitrackRecordEnabled: boolean;
  /**
   * Settings ▸ Labs ▸ Feature flags: per-flag on/off choices over
   * DEFAULT_FEATURE_FLAGS. Only known FEATURE_FLAG_IDS with boolean values.
   * SOUND_BUDDY_FEATURES still wins (resolveAppFeatureFlags). Default {}.
   */
  featureFlagOverrides: FeatureFlagOverrides;
  /** Saved Record tab rigs. Default []. Written only through save-record-rigs. */
  recordRigs: RecordRig[];
  /** The Record tab's active track list. Default { tracks: [], rigId: null }. */
  recordTracks: RecordTrackSet;
}

// ─── Analysis / storage DTOs (AnalysisSummary moved from electron/storage.ts) ─

/** Max characters for a handoff note (#267) — one line of context, not a journal. */
export const MAX_NOTE_LENGTH = 200;

export interface AnalysisSummary {
  /** ISO 8601 timestamp of when the analysis completed. */
  date: string;
  sourceFilename: string;
  gradeLetter: string;
  score: number;
  recordingType: string;
  topFixes: string[];
  /** Optional one-line handoff note for the next volunteer (#267). Absent when unset. */
  note?: string;
  /** Where the card was graded from (#261). Optional so the thousands of
   *  already-written history JSON files stay valid; readers treat a missing
   *  value as 'file'. */
  source?: 'file' | 'live';
  /** Label of the grading-strictness profile active when this grade was
   *  produced (#266), e.g. "Casual / volunteer" or "Broadcast-ready".
   *  Optional so already-written history JSON files stay valid. */
  gradingProfileLabel?: string;
}

/** The renderer submits everything but the server-stamped `date`. */
export type AnalysisSummaryInput = Omit<AnalysisSummary, 'date'>;

/** `file` is the basename of the record just written (#267), so the renderer
 *  can address it in a follow-up setAnalysisSummaryNote call without ever
 *  learning the absolute storage path. */
export interface SaveSummaryResult extends OperationResult {
  file?: string;
}

export interface ListSummariesResult extends OperationResult {
  summaries: AnalysisSummary[];
}

/** list-folder-audio (#270) — the whole-mix audio files found in a chosen
 *  folder, for the Directory tab's batch-analysis file list. */
export interface ListFolderAudioResult extends OperationResult {
  files: string[];
}

/** Patch a single already-saved record's handoff note (#267). `file` is the
 *  basename SaveSummaryResult returned. */
export interface SetSummaryNoteInput {
  file: string;
  note: string;
}

export type SetSummaryNoteResult = OperationResult;

// ─── Analyze-file DTOs (new — #748) ─────────────────────────────────────────
// Mirror @sound-buddy/shared's AnalysisPayload. Deliberately duplicated rather
// than imported: this file must stay dependency-free (see the file header),
// same rationale as the SceneDiffDto block above. Kept in sync by
// app/renderer/src/analysis-payload-drift.test.ts (the only tree whose test
// files are typechecked, so a drift fails `tsc`).

export interface AnalysisPayloadSoxDto {
  samplesRead: number;
  lengthSeconds: number;
  scaledBy: number;
  maximumAmplitude: number;
  minimumAmplitude: number;
  midlineAmplitude: number;
  meanNorm: number;
  meanAmplitude: number;
  rmsAmplitude: number;
  maximumDelta: number;
  minimumDelta: number;
  meanDelta: number;
  rmsDelta: number;
  roughFrequency: number;
  volumeAdjustment: number;
  rmsDbfs: number;
  peakDbfs: number;
  dynamicRangeDb: number;
  clipping: boolean;
}

export interface AnalysisPayloadFormatDto {
  filename: string;
  formatName: string;
  formatLongName: string;
  durationSeconds: number;
  sizeBytes: number;
  bitRate: number;
  tags: Record<string, string>;
}

export interface AnalysisPayloadStreamDto {
  codecName: string;
  codecLongName: string;
  channels: number;
  channelLayout: string;
  sampleRate: number;
  bitDepth: number | null;
  bitRate: number | null;
  durationSeconds: number | null;
}

export interface AnalysisPayloadFfprobeDto {
  format: AnalysisPayloadFormatDto;
  stream: AnalysisPayloadStreamDto;
}

export interface AnalysisPayloadBandsDto {
  subBass: number;
  bass: number;
  lowMid: number;
  mid: number;
  highMid: number;
  presence: number;
  brilliance: number;
}

export interface AnalysisPayloadCurveDto {
  freqs: number[];
  db: number[];
}

export type AnalysisPayloadContentClassDto = 'speech' | 'music' | 'silence' | 'unknown';
export type AnalysisPayloadContentTypeDto = 'speech' | 'music' | 'mixed' | 'silence';

export interface AnalysisPayloadFrameDto {
  t: number;
  db: number[];
  rms: number;
  class: AnalysisPayloadContentClassDto;
}

export interface AnalysisPayloadSegmentDto {
  class: AnalysisPayloadContentClassDto;
  start: number;
  end: number;
}

export interface AnalysisPayloadSpectrumDto {
  bands: AnalysisPayloadBandsDto;
  spectralCentroid: number;
  spectralRolloff85: number;
  dynamicRange: number;
  curve?: AnalysisPayloadCurveDto;
  frames?: AnalysisPayloadFrameDto[];
  segments?: AnalysisPayloadSegmentDto[];
  contentType?: AnalysisPayloadContentTypeDto;
}

export type AnalysisPayloadLoudnessBasisDto = 'program' | 'channel_mean';

export interface AnalysisPayloadLoudnessDto {
  integratedLufs: number;
  loudnessRange: number;
  truePeakDbtp: number;
  basis?: AnalysisPayloadLoudnessBasisDto;
}

export type AnalysisPayloadDurationSourceDto = 'stream' | 'format' | 'packets';

export interface AnalysisPayloadDecodeDto {
  container: string;
  codec: string;
  sampleRate: number;
  probeDurationSeconds: number;
  decodedDurationSeconds: number;
  durationSource: AnalysisPayloadDurationSourceDto;
  audioStreamCount: number;
}

export type AnalysisPayloadChannelModeDto = 'mono' | 'stereo' | 'multichannel' | 'none';

export interface AnalysisPayloadChannelLevelDto {
  index: number;
  rmsDbfs: number;
  peakDbfs: number;
  active: boolean;
}

export interface AnalysisPayloadChannelsDto {
  count: number;
  layout: string;
  active: number[];
  mode: AnalysisPayloadChannelModeDto;
  perChannel: AnalysisPayloadChannelLevelDto[];
}

export interface AnalysisPayloadClipEventDto {
  t: number;
  samples: number;
}

export interface AnalysisPayloadClipDto {
  threshold: number;
  events: number;
  longestRunSamples: number;
  longestRunMs: number;
  totalClippedSamples: number;
  totalClippedMs: number;
  worst: AnalysisPayloadClipEventDto[];
  sampleRate: number;
  frames: number;
  durationSeconds: number;
}

export interface AnalysisPayloadDto {
  filePath: string;
  sox: AnalysisPayloadSoxDto;
  ffprobe: AnalysisPayloadFfprobeDto;
  spectrum: AnalysisPayloadSpectrumDto;
  loudness: AnalysisPayloadLoudnessDto | null;
  decode?: AnalysisPayloadDecodeDto;
  channels?: AnalysisPayloadChannelsDto;
  clip?: AnalysisPayloadClipDto;
}

/** analyze-file resolves to a typed envelope; `data` is the audio-engine analysis
 *  mirrored as AnalysisPayloadDto (#748) so audio-engine's node-only types stay
 *  out of the renderer program (see the file header). */
export type AnalyzeFileResult =
  | { success: true; data: AnalysisPayloadDto }
  | { success: false; cancelled?: boolean; error?: string; code?: string };

export interface CancelAnalysisResult {
  success: boolean;
}

// ─── Scene-diff DTOs (new — #264) ────────────────────────────────────────────
// Mirror @sound-buddy/shared's SceneChange/SceneDiff. Deliberately duplicated
// rather than imported: this file must stay dependency-free (see the file
// header), same rationale as LicenseKind/LicenseState below.

export interface SceneChangeDto {
  path: string;
  label: string;
  from: unknown;
  to: unknown;
}

export interface SceneDiffDto {
  changes: SceneChangeDto[];
  summary: string;
  bySection: {
    channels: SceneChangeDto[];
    dcas: SceneChangeDto[];
    main: SceneChangeDto[];
  };
}

/** electron/scene-diff.ts's computeSceneDiff() result envelope, exposed over IPC. */
export type DiffScenesResult =
  | { ok: true; diff: SceneDiffDto; nameA: string; nameB: string }
  | { ok: false; error: string };

// ─── Storage-usage DTO (new — mirrors ipc/settings.ts's get-storage-usage) ───

export interface StorageUsage {
  path: string;
  isDefault: boolean;
  defaultPath: string;
  bytes: number;
  human: string;
  exists: boolean;
}

// ─── License DTOs (new — mirror electron/license.ts's own LicenseState) ─────
// Deliberately duplicated rather than moved: license.ts's LicenseState
// references LicenseKind from packages/license-policy, and importing that
// package here would violate this file's dependency-free contract. Kept in
// sync by api.contract.test.ts's drift guard.

export type LicenseKind = 'subscription' | 'lifetime';

export interface LicenseState {
  tier: 'free' | 'pro';
  status: 'none' | 'valid' | 'grace' | 'expired' | 'invalid' | 'trial' | 'trial-expired';
  kind?: LicenseKind;
  email?: string;
  expiresAt?: string;
  /** Present only while status === 'grace'. */
  graceEndsAt?: string;
  /** Present while status === 'trial' or 'trial-expired' (#61). */
  trialEndsAt?: string;
  /** Human-readable reason when status === 'invalid'. */
  error?: string;
  /** `'tester'` for an admin-issued tester key (TL-9), active, ended or revoked. */
  typ?: 'tester';
}

// ─── Misc new mirrored DTOs ──────────────────────────────────────────────────

/** Mirrors electron/feedback.ts's RevealDiagnosticsResult (#144). */
export interface RevealDiagnosticsResult {
  revealed: boolean;
  missing?: boolean;
}

/** Mirrors electron/feedback.ts's submitFeedback() input/output (#472). */
export type FeedbackCategory = 'bug' | 'idea' | 'question' | 'other';

export interface FeedbackSubmission {
  message: string;
  category: FeedbackCategory;
  contactEmail?: string;
  /** #931: opt-in — main attaches a redacted, bounded tail of the log file. */
  attachDiagnostics?: boolean;
}

export type SubmitFeedbackResult =
  | { ok: true }
  | { ok: false; retryable: boolean; error: string };

/** Mirrors ipc/live-capture.ts's stop-live handler return. */
export interface StopLiveResult {
  success: boolean;
  sessionDir: string | null;
}

// ─── Console DTOs (#884) ──────────────────────────────────────────────────
/** One console's identity as the renderer sees it — the structural mirror of
 *  ipc/console-discovery.ts's ConsoleIdentity. `name` is present only once a
 *  /xinfo reply has been read (a broadcast /info scan reply has no name). */
export interface ConsoleIdentityDto {
  ip: string;
  model: string;
  firmware: string;
  name?: string;
  serverVersion?: string;
  oscServer?: string;
}

export type ScanConsolesResult =
  | { success: true; consoles: ConsoleIdentityDto[] }
  | { success: false; error: string };

export type FetchConsoleIdentityResult =
  | { success: true; identity: ConsoleIdentityDto }
  | { success: false; error: string };

/** One input channel's live state as the renderer sees it — the structural
 *  mirror of ipc/console-channel-state.ts's ConsoleChannelState. `faderDb` is
 *  engineering units (R1b), -Infinity for the console's "-oo". */
export interface ConsoleChannelStateDto {
  index: number;
  name: string;
  faderDb: number;
  on: boolean;
  color: ConsoleChannelColorDto;
  icon: number | null;
  dynamics: ConsoleDynamicsDto;
}

export type ConsoleChannelColorBase = 'off' | 'red' | 'green' | 'yellow' | 'blue' | 'magenta' | 'cyan' | 'white';

export interface ConsoleChannelColorDto {
  base: ConsoleChannelColorBase | null;
  inverted: boolean;
}

export interface ConsoleDynamicsDto {
  on: boolean;
  mode: string;
  thr: number;
  ratio: number;
  knee: number;
  mgain: number;
}

/** One console-live-state push: a whole-snapshot replacement, never a delta. */
export interface ConsoleLiveStateDto {
  channels: ConsoleChannelStateDto[];
  readAt: number;
}

export interface ConsoleAgedDto<T> {
  value: T;
  readAt: number;
}

export interface ConsolePreampDto {
  trim: number;
  invert: boolean;
  hpf: { on: boolean; slope: number; freq: number };
}

export interface ConsoleGateDto {
  on: boolean;
  mode: string;
  thr: number;
  range: number;
  attack: number;
  hold: number;
  release: number;
}

export interface ConsoleEqDto {
  on: boolean;
  bands: Array<{ type: string; freq: string; gain: number; q: number }>;
}

export interface ConsoleSendDto {
  bus: number;
  on: boolean;
  level: number;
}

export interface ConsoleStripDetailDto {
  index: number;
  preamp: ConsoleAgedDto<ConsolePreampDto> | null;
  gate: ConsoleAgedDto<ConsoleGateDto> | null;
  eq: ConsoleAgedDto<ConsoleEqDto> | null;
  sends: ConsoleAgedDto<ConsoleSendDto[]> | null;
}

export interface ConsoleMixSurfaceDto {
  kind: 'bus' | 'main';
  index: number | null;
  name: ConsoleAgedDto<string> | null;
  mix: ConsoleAgedDto<{ on: boolean; faderDb: number }> | null;
}

export interface ConsoleSurfacesDto {
  buses: ConsoleMixSurfaceDto[];
  main: ConsoleMixSurfaceDto;
}

/** One /meters/1 push reduced to what the panel draws: the 32 input levels for
 *  channels 1..32 in order, linear and unscaled exactly as the console reports
 *  them (0..1 where 1.0 is digital full scale, with headroom above). Conversion
 *  to dB happens at the display edge — see ConsolePanel.tsx's meterDbfs. */
export interface ConsoleMeterFrameDto {
  inputs: number[];
  gateGainReduction: number[];
  dynamicsGainReduction: number[];
}

/** How the console link looks right now (#886). Structural mirror of
 *  ipc/console-link.ts's ConsoleLinkState. `status` is console reachability;
 *  `metersDegraded` is meter-subscription health only — channel state keeps
 *  being polled either way. */
export interface ConsoleLinkStateDto {
  status: 'unknown' | 'online' | 'offline';
  metersDegraded: boolean;
}

/** What arrives on the `console-live-state` channel — a channel snapshot, a
 *  meter frame, a link-state change (#886), or a failure the panel can show. */
export type ConsoleLiveStateEvent =
  | ConsoleLiveStateDto
  | { meters: ConsoleMeterFrameDto }
  | { link: ConsoleLinkStateDto }
  | { stripDetail: ConsoleStripDetailDto[] }
  | { surfaces: ConsoleSurfacesDto }
  | { error: string };

export type StartConsoleLiveStateResult =
  | { success: true }
  | { success: false; error: string };

export interface ConsoleSceneCaptureProgressDto {
  done: number;
  total: number;
}

export type StartConsoleSceneCaptureResult =
  | { success: true; filePath: string }
  | { success: false; cancelled?: boolean; error: string };

/** What one recorder (card/USB) output channel carries, resolved from the
 *  console's routing (#1942, ADR-0172). Mirrors @sound-buddy/console's
 *  CardChannelSource. `resolution: 'assumed'` = the routing could not be
 *  followed, so card N is taken to carry strip N. */
export interface ConsoleCardChannelDto {
  cardChannel: number;
  label: string;
  kind: 'channel' | 'main-l' | 'main-r' | 'bus' | 'matrix' | 'aux' | 'input' | 'off' | 'unknown';
  stripIndex?: number;
  resolution: 'routed' | 'assumed';
}

export type ReadConsoleCardMapResult =
  | { success: true; channels: ConsoleCardChannelDto[] }
  | { success: false; error: string };

/** Console network reads (#884, #848, #977). READ-ONLY BY CONSTRUCTION — see
 *  the ADR: no channel in this slice may write to the console. */
export interface ConsoleApi {
  scanConsoles(): Promise<ScanConsolesResult>;
  fetchConsoleIdentity(ip: string): Promise<FetchConsoleIdentityResult>;
  // Live channel state + meters (#977, #978). Both are reads: start begins a
  // poll of the console's /node channel table and a throttled /meters push
  // subscription, stop ends both. No write channel exists.
  startConsoleLiveState(ip: string): Promise<StartConsoleLiveStateResult>;
  stopConsoleLiveState(): Promise<OperationResult>;
  onConsoleLiveState(cb: (data: ConsoleLiveStateEvent) => void): void;
  // Local scene capture (#889). The console walk is read-only; the only write
  // is the completed `.local.scn` file under the app-managed userData folder.
  startConsoleSceneCapture(ip: string): Promise<StartConsoleSceneCaptureResult>;
  cancelConsoleSceneCapture(): Promise<OperationResult>;
  onConsoleSceneCaptureProgress(cb: (data: ConsoleSceneCaptureProgressDto) => void): void;
  // Card channel map (#1942): a one-shot /node read of the routing, strip
  // names and output sources, resolved to what each card channel carries.
  readConsoleCardMap(ip: string): Promise<ReadConsoleCardMapResult>;
}

// Vocal EQ coach "Apply to console" (#1940, ADR-0171). The ONLY console write
// surface in the desktop app, deliberately outside the read-only ConsoleApi.
// Main validates every field, refuses unless consent AND
// vocalAutoEqConsoleWriteEnabled are on, and holds the undo snapshot itself.
export interface VocalEqConsoleBandDto {
  type: 'peq';
  freqHz: number;
  gainDb: number;
  q: number;
}

export interface VocalEqApplyRequest {
  /** The console's IP (validated in main). */
  ip: string;
  /** 1-based console input channel, 1-32. */
  channel: number;
  hpf: { freqHz: number; slope: 12 | 18 | 24 };
  /** Up to four bell bands; unused console bands are flattened. */
  bands: VocalEqConsoleBandDto[];
}

/** Undo takes no EQ values: main restores the snapshot it took before applying. */
export interface VocalEqUndoRequest {
  ip: string;
  channel: number;
}

export type VocalEqConsoleWriteResult =
  | {
      success: true;
      /** Readback differences beyond the console's own step size; empty when verified. */
      mismatches: string[];
      /** Whether main still holds a snapshot Undo can restore for this ip + channel. */
      undoAvailable: boolean;
    }
  | { success: false; error: string; undoAvailable: boolean };

export interface VocalEqConsoleApi {
  applyVocalEqToConsole(request: VocalEqApplyRequest): Promise<VocalEqConsoleWriteResult>;
  undoVocalEqOnConsole(request: VocalEqUndoRequest): Promise<VocalEqConsoleWriteResult>;
}

export type MixerAssistSource = 'cloud' | 'local';

export type MixerAssistTrigger = 'question' | 'anomaly';

export type MixerAssistReason =
  | 'disabled'
  | 'invalid-request'
  | 'busy'
  | 'cooldown'
  | 'hourly-cap'
  | 'not-issue'
  | 'sermon-quiet'
  | 'cancelled'
  | 'no-binary'
  | 'no-token'
  | 'no-encryption'
  | 'exit'
  | 'not-signed-in'
  | 'timeout'
  | 'overflow'
  | 'spawn-error'
  | 'no-endpoint'
  | 'bad-endpoint'
  | 'no-model'
  | 'endpoint-down'
  | 'endpoint-status'
  | 'bad-response';

export type MixerAssistEndpointState = 'unset' | 'invalid' | 'ok';

export interface MixerAssistStatusDto {
  cloud: {
    enabled: boolean;
    binaryFound: boolean;
    tokenSaved: boolean;
    encryptionAvailable: boolean | null;
    lastFailure: MixerAssistReason | null;
    auth?: 'login';
    storedToken?: boolean;
  };
  local: {
    enabled: boolean;
    endpoint: MixerAssistEndpointState;
    modelSet: boolean;
    lastFailure: MixerAssistReason | null;
  };
  inFlight: boolean;
}

export type SetMixerAssistTokenResult =
  | { ok: true; status: MixerAssistStatusDto }
  | { ok: false; reason: 'empty' | 'too-long' | 'no-encryption' | 'write-failed' | 'login-mode'; message: string; status: MixerAssistStatusDto };

export interface MixerAssistDynamicsContext {
  on: boolean;
  thresholdDb: number;
  ratio: number;
}

export interface MixerAssistChannelContext {
  channel: number;
  name: string;
  faderDb: number | null;
  levelDbfs: number | null;
  gainReductionDb: number | null;
  dynamics: MixerAssistDynamicsContext | null;
  diagnosis: string | null;
}

export interface MixerAssistIssueContext {
  key: string;
  kind: 'clipping' | 'over-compression' | 'feedback-risk' | 'harsh';
  severity: 'issue' | 'check' | 'info';
  channel: number | null;
  diagnosis: string;
}

export const MIXER_ASSIST_CHECK_KINDS: ReadonlyArray<MixerAssistIssueContext['kind']> = Object.freeze(['over-compression', 'harsh']);

export interface MixerAssistChannelFeature {
  channel: number;
  peakToAverageDb: number | null;
}

export type MixerAssistListenRole = 'speech' | 'music';

export interface MixerAssistListenFeature {
  source: 'main' | 'room';
  position: number;
  role: MixerAssistListenRole | null;
  crestDb: number | null;
  psrDb: number | null;
  plrDb: number | null;
  lraDb: number | null;
  spectralFlatness: number | null;
  presenceToBodyDb: number | null;
  lowToBodyDb: number | null;
  mudToBodyDb: number | null;
  transientDensityPerSec: number | null;
}

export interface MixerAssistFeatureLabel {
  channel: number | null;
  source: 'main' | 'room' | null;
  position: number | null;
  role: MixerAssistListenRole | null;
  label: 'over-compressed' | 'harsh' | 'harsh-from-over-compression';
  confidence: 'low' | 'medium' | 'high';
}

export interface MixerAssistFeatureSummary {
  channels: MixerAssistChannelFeature[];
  listen: MixerAssistListenFeature[];
  labels: MixerAssistFeatureLabel[];
}

export type MixerAssistRequest =
  | { trigger: 'question'; question: string; channels: MixerAssistChannelContext[]; summary?: MixerAssistFeatureSummary }
  | { trigger: 'anomaly'; issue: MixerAssistIssueContext; sermonQuiet: boolean; channels: MixerAssistChannelContext[]; summary?: MixerAssistFeatureSummary };

export interface MixerAssistAttempt {
  source: MixerAssistSource;
  reason: MixerAssistReason;
}

export type MixerAssistAnswer =
  | { ok: true; trigger: MixerAssistTrigger; issueKey: string | null; source: MixerAssistSource; text: string; attempts: MixerAssistAttempt[] }
  | { ok: false; trigger: MixerAssistTrigger; issueKey: string | null; reason: MixerAssistReason; attempts: MixerAssistAttempt[] };

export interface MixerAssistApi {
  getMixerAssistStatus(recheck?: boolean): Promise<MixerAssistStatusDto>;
  setMixerAssistToken(token: string): Promise<SetMixerAssistTokenResult>;
  clearMixerAssistToken(): Promise<MixerAssistStatusDto>;
  askMixerAssist(request: MixerAssistRequest): Promise<MixerAssistAnswer>;
  cancelMixerAssist(): Promise<OperationResult>;
}

/** The local MCP server (ADR-0175). The bearer token is never part of this:
 *  copyMcpConnection puts it on the clipboard from main. */
export interface McpStatusDto {
  running: boolean;
  url: string;
  error: string | null;
}

/** `command` is the Claude Code setup command; `json` is the mcpServers block. */
export type McpCopyKind = 'command' | 'json';

export interface McpApi {
  getMcpStatus(): Promise<McpStatusDto>;
  setMcpEnabled(enabled: boolean): Promise<McpStatusDto>;
  resetMcpToken(): Promise<McpStatusDto>;
  /** False when MCP is off: there is nothing to connect to. */
  copyMcpConnection(kind: McpCopyKind): Promise<boolean>;
}

// ─── Domain sub-interfaces ───────────────────────────────────────────────────
// SoundBuddyApi is composed from these so a client can depend on a narrow
// slice (e.g. `AnalysisApi`) instead of the full bridge. The runtime bridge
// stays one `window.soundBuddy` object — see api.contract.test.ts.

export interface AppInfoApi {
  getAppVersion(): Promise<string>;
  toFileUrl(filePath: string): Promise<string>;
  isOnboardingDisabled(): Promise<boolean>;
  areTestHooksEnabled(): Promise<boolean>;
}

export interface SettingsApi {
  getSettings(): Promise<AppSettings>;
  updateSettings(patch: UpdateSettingsPatch): Promise<AppSettings>;
  // ADR-0006 (#747): the only path that sets consoleNetworkConsentGranted=true
  // — the generic update-settings patch path is revoke-only (false).
  grantConsoleNetworkConsent(): Promise<AppSettings>;
  // #1520: the non-hedgehog workspace gate, resolved fresh in main from the
  // defaults, the featureFlagOverrides setting and SOUND_BUDDY_FEATURES
  // (resolveAppFeatureFlags in feature-flags.ts).
  getFeatureFlags(): Promise<FeatureFlags>;
  // #1523: dedicated Pro-gated CRUD for custom ideal EQ curves — the generic
  // update-settings patch path always drops customIdealProfiles.
  saveCustomIdealProfiles(profiles: CustomIdealProfile[]): Promise<AppSettings>;
  // Record rigs: dedicated Pro-gated full-list replace (validated in main);
  // the generic update-settings patch path always drops recordRigs.
  saveRecordRigs(rigs: RecordRig[]): Promise<AppSettings>;
  // #1939: dedicated full-list replace for saved vocalist fingerprints,
  // validated in main; the generic update-settings path always drops them.
  saveVocalProfiles(profiles: VocalProfileRecord[]): Promise<AppSettings>;
}

export interface StorageApi {
  getStorageUsage(): Promise<StorageUsage>;
}

export interface RigApi {
  listRigs(): Promise<CaptureRig[]>;
  saveRig(rig: CaptureRig): Promise<AppSettings>;
  deleteRig(id: string): Promise<AppSettings>;
  setActiveRig(id: string | null): Promise<AppSettings>;
}

export interface LicenseApi {
  getLicense(): Promise<LicenseState>;
  activateLicense(key: string): Promise<LicenseState>;
  removeLicense(): Promise<LicenseState>;
  refreshLicense(): Promise<LicenseState>;
  onOpenLicenseDialog(cb: () => void): void;
  openCheckout(plan: 'monthly' | 'annual'): Promise<void>;
}

export interface AnalysisApi {
  analyzeFile(opts: AnalyzeFileOpts): Promise<AnalyzeFileResult>;
  cancelAnalysis(): Promise<CancelAnalysisResult>;
  saveAnalysisSummary(summary: AnalysisSummaryInput): Promise<SaveSummaryResult>;
  setAnalysisSummaryNote(input: SetSummaryNoteInput): Promise<SetSummaryNoteResult>;
  listAnalysisSummaries(): Promise<ListSummariesResult>;
  // Batch analysis (#270) — the whole-mix audio files found in a chosen folder.
  listFolderAudio(dir: string): Promise<ListFolderAudioResult>;
  onAnalysisProgress(cb: (data: AnalysisProgress) => void): void;
  onAnalysisResult(cb: (data: unknown) => void): void;
  getDemoAudio(): Promise<string | null>;
  // Bundled "what's new" note (#271) — raw markdown, or null when absent.
  getWhatsNew(): Promise<string | null>;
  onMenuOpenFile(cb: (filePath: string) => void): void;
  // Scene-file diff (#264) — parses and diffs two dropped M32R .scn files.
  diffScenes(opts: DiffScenesOpts): Promise<DiffScenesResult>;
}

export interface LiveApi {
  listDevices(): Promise<unknown>;
  startLive(opts: StartLiveOpts): Promise<unknown>;
  stopLive(): Promise<StopLiveResult>;
  onLiveEvent(cb: (data: unknown) => void): void;
  // Secondary measurement-only stream (#460). Events arrive on a separate
  // `measurement-event` channel (ADR 0003 event namespacing), never mixed with
  // `live-event`, so the board capture and the room measurement stay fully
  // independent.
  startMeasurement(opts: StartMeasurementOpts): Promise<unknown>;
  stopMeasurement(): Promise<OperationResult>;
  onMeasurementEvent(cb: (data: unknown) => void): void;
  // Header Record take (#1648): Main + Measurement only, on its own record
  // slots — never touches start-live or the measurement (Live RTA) stream.
  startRecordTake(opts: StartRecordTakeOpts): Promise<StartRecordTakeResult>;
  stopRecordTake(): Promise<StopRecordTakeResult>;
  // #1844: monitor the armed inputs (meters, plus speaker output when `hear`)
  // on processes of their own — never the Live RTA's stream. A new start
  // replaces the running monitor; stop ends it.
  startRecordMonitor(opts: StartRecordMonitorOpts): Promise<StartRecordTakeResult>;
  stopRecordMonitor(): Promise<OperationResult>;
  onRecordMonitorEvent(cb: (data: RecordMonitorEvent) => void): void;
  // #1844: play the last finished take back as one (every stem folded to the
  // stereo master on the default output). Always from the start.
  startTakePlayback(takeDir: string): Promise<OperationResult>;
  stopTakePlayback(): Promise<OperationResult>;
  onTakePlaybackEvent(cb: (data: TakePlaybackEvent) => void): void;
  // Analyze Live Input level control: the device's CoreAudio input volume
  // (deviceName '' = the system default input), and the software trim for a
  // device without a settable volume, applied by the measurement stream.py child.
  getInputLevel(deviceName: string): Promise<InputLevelResult>;
  setInputLevel(deviceName: string, volume: number): Promise<InputLevelResult>;
  setInputTrim(db: number): Promise<SetInputTrimResult>;
}

/** One device's remembered Input level (see AppSettings.inputLevels). */
export interface InputLevelSetting {
  volume?: number;
  trimDb?: number;
}

/** One input device's hardware input volume, as input_volume.py reports it. */
export interface InputLevelState {
  /** CoreAudio's device name (the per-device key for the remembered setting). */
  name: string;
  id: number;
  /** True when the device exposes a settable input volume scalar. */
  settable: boolean;
  /** 0..1, or null when the device has no input volume at all. */
  volume: number | null;
}

export type InputLevelResult =
  | { success: true; state: InputLevelState }
  | { success: false; error: string; id?: number; status?: number };

export type SetInputTrimResult = { success: true; db: number } | { success: false; error: string };

// ─── Soundcheck waveform-peak DTOs (new — #734) ──────────────────────────────
// Mirror the JSON document waveform_peaks.py writes: per-track min/max buckets
// at bucketsPerSecond, b64-packed as interleaved u8 min/max bytes per track
// (ADR-0004 encoding). Stereo stems fold to ONE combined lane per track.

/** One track's decoded peak buckets. `data` is the base64 of the interleaved
 *  u8 min/max byte pairs (min0, max0, min1, max1, ...); each pair covers
 *  1/bucketsPerSecond seconds of audio, and `bucketCount` = length of `data`
 *  / 2 (the last bucket absorbs a partial remainder). */
export interface TrackPeaksDto {
  index: number;
  label: string;
  kind: 'mono' | 'stereo';
  bucketCount: number;
  data: string;
}

/** The full per-track waveform-peak document for a loaded Soundcheck session. */
export interface SessionPeaksDto {
  bucketsPerSecond: number;
  tracks: TrackPeaksDto[];
}

/** A validated captured-session folder available beneath the recording root. */
export interface RecordedSessionSummary {
  sessionDir: string;
  name: string;
  createdAt?: string;
}

/** The generate-session-peaks envelope. `cached` distinguishes a fresh
 *  on-disk cache hit from a freshly generated document. */
export type GenerateSessionPeaksResult =
  | { success: true; cached: boolean; peaks: SessionPeaksDto }
  | { success: false; error: string };

export interface PlaybackApi {
  listOutputDevices(): Promise<unknown>;
  listRecordedSessions(): Promise<unknown>;
  startPlayback(opts: StartPlaybackOpts): Promise<unknown>;
  stopPlayback(): Promise<OperationResult>;
  // Live re-route while playing (#759) — pushes the full routing spec to the
  // running playback.py child; no stop/restart, no device/lock change.
  setPlaybackRoutes(opts: SetPlaybackRoutesOpts): Promise<OperationResult>;
  readSession(sessionDir: string): Promise<unknown>;
  // Soundcheck per-track waveform peaks (#734): decode every stem into
  // min/max peak buckets (ADR-0004 encoding) in the background, cached under
  // userData so re-loads are instant. Like read-session, waveform data is
  // derived local data — no Pro gate ("data never locks").
  generateSessionPeaks(sessionDir: string): Promise<GenerateSessionPeaksResult>;
  onPlaybackEvent(cb: (data: unknown) => void): void;
  revealPath(targetPath: string): Promise<OperationResult>;
  // Session mixer (ADR-0173). Read/write the session's mix.json (validated).
  loadSessionMix(sessionDir: string): Promise<LoadSessionMixResult>;
  saveSessionMix(opts: SaveSessionMixOpts): Promise<OperationResult>;
  // Live mix hot-swap while playing — validated, then pushed whole to the
  // running playback.py's stdin as a set-mix command.
  setPlaybackMix(opts: SetPlaybackMixOpts): Promise<OperationResult>;
  // Offline bounce of main + every printed bus (bounce.py). Events
  // (start/progress/done/cancelled/error) arrive via onBounceEvent.
  startBounce(opts: StartBounceOpts): Promise<OperationResult>;
  cancelBounce(): Promise<OperationResult>;
  onBounceEvent(cb: (data: unknown) => void): void;
}

// ─── Native mix engine (new — #1936, ADR-0171) ───────────────────────────────
// DTOs for sb-mix-engine, the signed Swift helper that hosts Audio Units and
// renders a session's mix.json offline. Produced by electron/mix-engine.ts
// (which imports them back from here). No renderer UI consumes them yet.

/** One installed Audio Unit effect. `componentId` is "type:subtype:manufacturer". */
export interface MixPluginDto {
  componentId: string;
  name: string;
  manufacturer: string;
  hasCustomView: boolean;
}

export interface RenderedFileDto {
  /** "main" or the printed bus id. */
  id: string;
  path: string;
}

/** Events forwarded on the `mix-render-event` channel while a render runs. */
export type MixEngineEvent =
  | { type: 'plugins'; plugins: MixPluginDto[] }
  | { type: 'start'; durationSeconds: number; sampleRate: number; outputs: string[] }
  | { type: 'progress'; fraction: number; renderedSeconds: number }
  | { type: 'warning'; message: string }
  | { type: 'done'; outputs: RenderedFileDto[]; seconds: number }
  | { type: 'cancelled' }
  | { type: 'error'; code: string; message: string };

export interface RenderMixNativeOpts {
  sessionDir: string;
  /** Defaults to <sessionDir>/mix.json. */
  mixPath?: string;
  /** Defaults to <sessionDir>/mixdown. */
  outDir?: string;
  /** Extra seconds rendered after the longest stem (reverb/delay tails). */
  tailSeconds?: number;
}

export type ListMixPluginsResult =
  | { success: true; plugins: MixPluginDto[] }
  | { success: false; error: string };

export type RenderMixNativeResult =
  | { success: true; outputs: RenderedFileDto[]; seconds: number }
  | { success: false; error: string; code?: string; cancelled?: true };

export type CancelRenderMixNativeResult = { success: true } | { success: false; error: string };

/** ADR-0174: one track or bus level from the live engine (dBFS, floor -120). */
export interface LivePrintLevel {
  id: string;
  peakDb: number;
  rmsDb: number;
}

/** Real-time thread load: callback time / buffer duration (1 = no headroom). */
export interface LivePrintLoad {
  average: number;
  peak: number;
}

export interface LivePrintXruns {
  overloads: number;
  renderErrors: number;
  droppedFrames: number;
}

export interface LivePrintLatency {
  inputMs: number;
  outputMs?: number;
  pluginMs: number;
  roundTripMs?: number;
}

/** `record-print-event` payloads: the native live engine's NDJSON, parsed. */
export type LivePrintEvent =
  | {
      type: 'started'; device: string; sampleRate: number; bufferFrames: number; playOut: boolean;
      stems: RenderedFileDto[]; prints: RenderedFileDto[]; latency: LivePrintLatency;
    }
  | { type: 'meters'; tracks: LivePrintLevel[]; buses: LivePrintLevel[]; load: LivePrintLoad }
  | ({ type: 'xrun' } & LivePrintXruns)
  | { type: 'mix-applied'; rebuilt: boolean }
  | { type: 'warning'; message: string }
  | { type: 'error'; code: string; message: string }
  | {
      type: 'stopped'; stems: RenderedFileDto[]; prints: RenderedFileDto[]; sessionJson: string; frames: number;
      seconds: number; xruns: LivePrintXruns; load: LivePrintLoad; cpuPercent: number;
    };

export interface RecordPrintApi {
  // Hot-swap the running print take's mix (levels in place, routing rebuilt). Pro.
  setRecordPrintMix(mix: SessionMixDto): Promise<OperationResult>;
  onRecordPrintEvent(cb: (event: LivePrintEvent) => void): void;
}

export interface MixEngineApi {
  // Installed AU effects (aufx + aumf). Free: discovery is local data.
  listMixPlugins(): Promise<ListMixPluginsResult>;
  // Offline render of mix.json -> main.wav + one WAV per printed bus. Pro,
  // like virtual-soundcheck playback. One render at a time.
  renderMixNative(opts: RenderMixNativeOpts): Promise<RenderMixNativeResult>;
  cancelRenderMixNative(): Promise<CancelRenderMixNativeResult>;
  onMixRenderEvent(cb: (event: MixEngineEvent) => void): void;
}

export interface DialogApi {
  openFileDialog(): Promise<string | null>;
  openDirDialog(): Promise<string | null>;
  saveReportImage(
    bytes: Uint8Array,
    suggestedName: string
  ): Promise<{ saved: boolean; filePath?: string }>;
  // #1522: a dropped File's real disk path. Synchronous, wraps Electron's
  // webUtils.getPathForFile — Electron removed File.path in v32. Returns ''
  // for a File with no disk backing (e.g. a File constructed in-memory).
  getPathForFile(file: File): string;
}

// #1522: the preload-side seam for getPathForFile — injected into
// createBridge so it can be exercised without a real Electron webUtils.
export interface FilePathResolver {
  getPathForFile(file: File): string;
}

export interface UpdateApi {
  checkForUpdates(): Promise<void>;
  openReleasePage(url?: string): Promise<void>;
  onUpdateAvailable(cb: (info: UpdateInfo) => void): void;
  onUpdateStatus(cb: (status: UpdateStatus) => void): void;
  downloadUpdate(): Promise<OperationResult>;
  installUpdate(): Promise<void>;
  onUpdateDownloadStatus(cb: (status: UpdateDownloadStatus) => void): void;
}

export interface FeedbackApi {
  openFeedback(): Promise<void>;
  openCaptureGuide(): Promise<void>;
  revealDiagnostics(): Promise<RevealDiagnosticsResult>;
  submitFeedback(input: FeedbackSubmission): Promise<SubmitFeedbackResult>;
  onOpenFeedbackDialog(cb: () => void): void;
  // Skill-tree onboarding dialog (#382) — Help ▸ "Skill Tree…" pushes the
  // renderer open, mirroring onOpenFeedbackDialog's menu-push channel.
  onOpenSkillTreeDialog(cb: () => void): void;
}

/**
 * Opt-in crash reporting (#473). reportRendererError is the IPC-facing
 * validator's entry point — never trust the renderer, so main revalidates
 * from scratch (see electron/crash-reporting.ts's handleRendererErrorReport).
 * recordAppEvent pushes a safe event *name* (never free text) onto the
 * bounded breadcrumb ring buffer a crash payload later includes.
 */
export interface CrashReportingApi {
  reportRendererError(input: { message: string; stack?: string }): Promise<void>;
  recordAppEvent(name: string): Promise<void>;
}

/**
 * Usage signals (v0.9.18, default-on with a Settings opt-out). The renderer
 * names an allowlisted event and its props; main revalidates both from
 * scratch (telemetry.ts's isApprovedTelemetryEvent + sanitizeTelemetryProps)
 * and applies the usageSignalEnabled gate — the renderer is never trusted.
 */
export interface UsageSignalsApi {
  recordUsageSignal(name: string, props?: Record<string, string | boolean>): Promise<void>;
}

// Cross-cutting: not tied to any one domain (used by every `on*` listener).
export interface ListenerApi {
  removeAllListeners(ch: string): void;
}

// The full contract exposed on window.soundBuddy by electron/preload.ts.
export interface SoundBuddyApi
  extends AppInfoApi,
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
    RecordPrintApi,
    DialogApi,
    UpdateApi,
    FeedbackApi,
    CrashReportingApi,
    UsageSignalsApi,
    ListenerApi {}
