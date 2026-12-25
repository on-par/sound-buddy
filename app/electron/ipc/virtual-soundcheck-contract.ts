// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// The typed Virtual Soundcheck IPC contract (ADR-0176) shared by preload, main
// and the renderer. Like api.ts it compiles in both tsc programs, so it MUST
// stay dependency-free.
//
// Main owns every value. A request that can lead to a console write carries
// only an id or a strip number: never an address, a value or an IP (§16).
// SOUNDCHECK_ROLES and SOUNDCHECK_VERDICTS mirror
// packages/audio-engine/src/soundcheck/types.ts; the colocated test keeps them
// equal.

/** Feature flag that shows or hides the feature. Never a write gate (§8). */
export const VIRTUAL_SOUNDCHECK_FLAG_ID = 'virtualSoundcheck';
/** Labs setting that allows writes. It has no environment layer (§8). */
export const VIRTUAL_SOUNDCHECK_APPLY_SETTING = 'virtualSoundcheckApplyEnabled';
/** App mode id of the tab. */
export const SOUNDCHECK_MODE_ID = 'soundcheck';
/** DOM id of the tab's React island. */
export const SOUNDCHECK_TAB_ISLAND_ID = 'tab-soundcheck';

/** Request channels (ipcMain.handle / ipcRenderer.invoke). */
export const SOUNDCHECK_IPC = {
  startSession: 'start-soundcheck-session',
  stopSession: 'stop-soundcheck-session',
  startChannel: 'start-soundcheck-channel',
  stopChannel: 'stop-soundcheck-channel',
  armApply: 'arm-soundcheck-apply',
  disarmApply: 'disarm-soundcheck-apply',
  applyStep: 'apply-soundcheck-step',
  runAutoMix: 'run-soundcheck-auto-mix',
  revertChannel: 'revert-soundcheck-channel',
  revertSession: 'revert-soundcheck-session',
  getState: 'get-soundcheck-state',
} as const;

/** Push channel. Every message is a whole SoundcheckSessionState, never a delta. */
export const SOUNDCHECK_STATE_CHANNEL = 'soundcheck-state';

/** suggest: report only. apply: steps can be sent once the session is armed. */
export type SoundcheckMode = 'suggest' | 'apply';

/** The parts of a channel's soundcheck, in the order main runs them. */
export type SoundcheckStage = 'eq' | 'gate' | 'compressor' | 'balance' | 'fx';

/** What main is doing with a channel right now. */
export type SoundcheckActivity = 'idle' | 'measuring' | 'computing' | 'applying' | 'verifying' | 'reverting';

export const SOUNDCHECK_ROLES = [
  'lead-vocal',
  'backing-vocal',
  'speech',
  'kick',
  'snare',
  'tom',
  'hi-hat',
  'overhead',
  'percussion',
  'bass',
  'electric-guitar',
  'acoustic-guitar',
  'keys',
  'playback',
  'other',
] as const;

export type SoundcheckRole = (typeof SOUNDCHECK_ROLES)[number];

export const SOUNDCHECK_VERDICTS = ['improved', 'unchanged', 'worse', 'inconclusive'] as const;

export type SoundcheckVerdict = (typeof SOUNDCHECK_VERDICTS)[number];

export type SoundcheckRecommendationKind = 'eq' | 'gate' | 'compressor' | 'fader' | 'fx-send' | 'fx-return';

/** One parameter of a step. Ids only: the renderer's copy module names them. */
export interface SoundcheckParameterChangeDto {
  parameter:
    | 'eq-on'
    | 'eq-type'
    | 'eq-freq'
    | 'eq-gain'
    | 'eq-q'
    | 'hpf-on'
    | 'hpf-freq'
    | 'hpf-slope'
    | 'gate-on'
    | 'gate-threshold'
    | 'gate-range'
    | 'gate-attack'
    | 'gate-hold'
    | 'gate-release'
    | 'compressor-on'
    | 'compressor-threshold'
    | 'compressor-ratio'
    | 'compressor-knee'
    | 'compressor-makeup'
    | 'compressor-attack'
    | 'compressor-hold'
    | 'compressor-release'
    | 'fader-level'
    | 'fx-send-level'
    | 'fx-return-level';
  /** 1-based EQ band, for the per-band parameters. */
  band?: number;
  /** 1-based mix bus, for fx-send-level. */
  bus?: number;
  unit: 'dB' | 'Hz' | 'ms' | 'dB/oct' | 'q' | 'ratio' | 'knee' | 'token' | 'switch';
  /** Console value now, or null when unknown. A level that is all the way down is -Infinity. */
  before: number | string | boolean | null;
  after: number | string | boolean;
}

export type SoundcheckStepStatus =
  | 'suggested'
  | 'applying'
  | 'applied'
  /** Sent, but the read-back did not answer or did not match (§12). */
  | 'unconfirmed'
  | 'reverted'
  /** Replaced by a newer measurement; its id is refused. */
  | 'stale';

/** One computed step. Main keeps the values it would send under `stepId`. */
export interface SoundcheckRecommendationDto {
  stepId: string;
  stage: SoundcheckStage;
  kind: SoundcheckRecommendationKind;
  /** measured: from this pass. role-default: from the role table. */
  basis: 'measured' | 'role-default';
  /** False when this kind can only be suggested (not in the reachable set, §4). */
  canApply: boolean;
  status: SoundcheckStepStatus;
  changes: SoundcheckParameterChangeDto[];
  /** Room result of the step once a pass after it was measured. */
  verdict: SoundcheckVerdict | null;
}

/** One parameter a revert left alone because the desk changed it (§14). */
export interface SoundcheckKeptDeskChange
  extends Pick<SoundcheckParameterChangeDto, 'parameter' | 'band' | 'bus' | 'unit'> {
  /** The value on the desk, which stayed. A level that is all the way down is -Infinity. */
  deskValue: SoundcheckParameterChangeDto['after'];
}

/** Fields a revert leaves behind, shared by channels and FX returns. */
export interface SoundcheckRevertState {
  /** True while main holds a baseline it can restore. */
  revertAvailable: boolean;
  /** Parameters the desk changed after Sound Buddy wrote them. The desk value stayed (§14). */
  keptDeskChanges: SoundcheckKeptDeskChange[];
}

export interface SoundcheckChannelState extends SoundcheckRevertState {
  /** 1-based console input channel, 1-32. */
  channel: number;
  name: string;
  role: SoundcheckRole;
  /** 0-based recorded track that feeds this channel, or null when none does. */
  trackIndex: number | null;
  /** The engineer confirmed the track-to-channel mapping (§9). */
  mappingConfirmed: boolean;
  activity: SoundcheckActivity;
  /** Current or last stage, or null before the first pass. */
  stage: SoundcheckStage | null;
  recommendations: SoundcheckRecommendationDto[];
  verdict: SoundcheckVerdict | null;
  error: string | null;
}

export interface SoundcheckFxReturnState extends SoundcheckRevertState {
  /** 1-based FX return, 1-8. */
  fxReturn: number;
  name: string;
  activity: SoundcheckActivity;
  recommendations: SoundcheckRecommendationDto[];
  error: string | null;
}

/** PA and room response, reported to the engineer only. */
export interface SoundcheckSystemResponseDto {
  freqs: number[];
  magnitudeDb: number[];
  channelCount: number;
}

/** The whole session. Main pushes a full copy on every change. */
export interface SoundcheckSessionState {
  /** null when no session is active. */
  sessionId: string | null;
  sessionDir: string | null;
  mode: SoundcheckMode;
  /** Mirrors the Labs setting as main last read it. */
  applyEnabled: boolean;
  arm: 'disarmed' | 'arming' | 'armed';
  /** Epoch ms of the idle relock, or null when disarmed (§15). */
  relockAt: number | null;
  autoMixRunning: boolean;
  channels: SoundcheckChannelState[];
  fxReturns: SoundcheckFxReturnState[];
  systemResponse: SoundcheckSystemResponseDto | null;
  error: string | null;
}

export interface SoundcheckTrackMapping {
  /** 0-based recorded track. */
  trackIndex: number;
  /** 1-based console input channel. */
  channel: number;
  /** The engineer confirmed this pair. */
  confirmed: boolean;
}

export interface StartSoundcheckSessionRequest {
  sessionDir: string;
  mode: SoundcheckMode;
  /**
   * Console to read, or null for a session without one. Main validates it and
   * pins it for the session; no later request carries an IP.
   */
  ip: string | null;
  tracks: SoundcheckTrackMapping[];
}

export interface SoundcheckChannelRequest {
  /** 1-based console input channel. */
  channel: number;
}

export interface ApplySoundcheckStepRequest {
  stepId: string;
}

/** Revert names one channel or one FX return, never both (§16). */
export type RevertSoundcheckChannelRequest =
  | (SoundcheckChannelRequest & { fxReturn?: never })
  | { fxReturn: number; channel?: never };

/** State arrives on SOUNDCHECK_STATE_CHANNEL, so results carry only the outcome. */
export type SoundcheckResult = { success: true } | { success: false; error: string };

export interface VirtualSoundcheckApi {
  startSoundcheckSession(request: StartSoundcheckSessionRequest): Promise<SoundcheckResult>;
  stopSoundcheckSession(): Promise<SoundcheckResult>;
  /** Plays one channel alone and measures it. Never writes. */
  startSoundcheckChannel(request: SoundcheckChannelRequest): Promise<SoundcheckResult>;
  stopSoundcheckChannel(request: SoundcheckChannelRequest): Promise<SoundcheckResult>;
  armSoundcheckApply(): Promise<SoundcheckResult>;
  disarmSoundcheckApply(): Promise<SoundcheckResult>;
  applySoundcheckStep(request: ApplySoundcheckStepRequest): Promise<SoundcheckResult>;
  /** Main picks the channels and steps; the request carries nothing. */
  runSoundcheckAutoMix(): Promise<SoundcheckResult>;
  revertSoundcheckChannel(request: RevertSoundcheckChannelRequest): Promise<SoundcheckResult>;
  revertSoundcheckSession(): Promise<SoundcheckResult>;
  getSoundcheckState(): Promise<SoundcheckSessionState>;
  onSoundcheckState(cb: (state: SoundcheckSessionState) => void): void;
}
