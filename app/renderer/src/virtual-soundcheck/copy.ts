// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Every user-facing string of the Soundcheck panel. Copy locks: say "smart
// mixing", write plain sentences without hyphens or dashes, and make no
// negative claims. copy.test.ts checks the locks over everything exported here.
// Numbers use the minus sign U+2212, which is not a dash.

import type {
  SoundcheckActivity,
  SoundcheckMode,
  SoundcheckParameterChangeDto,
  SoundcheckRecommendationDto,
  SoundcheckRecommendationKind,
  SoundcheckRole,
  SoundcheckStage,
  SoundcheckStepStatus,
  SoundcheckVerdict,
} from '../../../electron/ipc/virtual-soundcheck-contract';

export const PANEL_TITLE = 'Soundcheck';
export const PANEL_SUBTITLE = 'Play a recording through your console and let smart mixing suggest a starting point.';
export const UNAVAILABLE_COPY = 'Restart Sound Buddy to load Soundcheck.';
export const REQUEST_FAILED_COPY = 'That request was interrupted. Check the console, then try again.';
export const STATE_FAILED_COPY = 'Restart Sound Buddy to load the latest Soundcheck status.';
export const SETUP_FAILED_COPY = 'Loading was interrupted. Check your recording and audio devices, then try again.';

// Setup
export const SETUP_TITLE = 'Setup';
export const SESSION_LABEL = 'Recording';
export const SESSION_PLACEHOLDER = 'Choose a recording';
export const BROWSE_BUTTON = 'Browse';
export const OUTPUT_LABEL = 'Output device';
export const DEFAULT_OUTPUT = 'System default';
export const LOOP_LABEL = 'Loop playback';
export const MEASUREMENT_LABEL = 'Measurement';
export const CONSOLE_LABEL = 'Console';
export const START_SESSION_BUTTON = 'Start session';
export const STARTING_SESSION_BUTTON = 'Starting session';
export const STOP_SESSION_BUTTON = 'Stop';
export const MAPPING_TITLE = 'Tracks to channels';
export const TRACK_HEADING = 'Track';
export const CHANNEL_HEADING = 'Channel';
export const ROLE_HEADING = 'Role';
export const MATCH_HEADING = 'Match';
export const SKIP_TRACK = 'Skip this track';
export const ASSUMED_BADGE = 'Assumed';
export const CONFIRMED_BADGE = 'Confirmed';
export const SKIPPED_BADGE = 'Skipped';
export const CONFIRM_BUTTON = 'Confirm';
export const CONFIRM_ALL_BUTTON = 'Confirm all';
export const ROLE_PENDING = 'Set at session start';
export const trackName = (n: number): string => `Track ${n}`;
export const channelName = (n: number, name: string): string => (name ? `Ch ${n} · ${name}` : `Ch ${n}`);
export const fxReturnName = (n: number, name: string): string => (name ? `FX return ${n} · ${name}` : `FX return ${n}`);
export const channelSelectLabel = (track: string): string => `Console channel for ${track}`;
export const confirmLabel = (track: string): string => `Confirm the channel for ${track}`;
export const assumedNote = (count: number): string =>
  count === 1
    ? '1 track uses an assumed channel. Confirm it before you apply changes.'
    : `${count} tracks use assumed channels. Confirm them before you apply changes.`;

// Connection and measurement status
export const CONSOLE_NEEDS_CONSENT = 'Waiting for console access';
export const CONSOLE_DISCONNECTED = 'Disconnected';
export const CONSOLE_CONNECTING = 'Waiting for a reply';
export const consoleConnected = (name: string): string => `Connected to ${name}`;
export const MEASURE_IDLE = 'Starts with the session';
export const MEASURE_READY = 'Ready to measure';
export const measuringStatus = (name: string): string => `Measuring ${name}`;
export const systemResponseStatus = (count: number): string =>
  count === 1 ? 'Room response from 1 channel' : `Room response from ${count} channels`;

// Mode and arm
export const MODE_TITLE = 'Mode';
export const MODE_LABELS: Record<SoundcheckMode, string> = {
  suggest: 'Suggest only',
  apply: 'Apply to console',
};
export const ARM_BUTTON = 'Arm for this session';
export const LOCK_BUTTON = 'Lock now';
export const CANCEL_ARMING_BUTTON = 'Cancel arming';
export const ARMING_COPY = 'Saving a snapshot of the console. This usually takes about half a minute.';
export const SNAPSHOT_PROGRESS_LABEL = 'Console snapshot progress';
export const ARMED_COPY = 'Armed. Apply buttons change the live console.';
export const relockCountdown = (time: string): string => `Locks in ${time}`;
export const LOCKING_COPY = 'Locking now';
export const ARM_DIALOG_TITLE = 'Arm the console for this session?';
export const ARM_DIALOG_BODY = [
  'Sound Buddy saves a snapshot of the console first. Then each Apply button changes a setting on the live console.',
  'Arm only during a soundcheck with an empty stage.',
  'The console locks again after two minutes of quiet or when the session ends. Revert puts back the settings Sound Buddy changed and keeps your own changes.',
];
export const ARM_CONFIRM_BUTTON = 'Save snapshot and arm';
export const ARM_CANCEL_BUTTON = 'Go back';

// Channels
export const CHANNELS_TITLE = 'Channels';
export const FX_RETURNS_TITLE = 'FX returns';
export const CHANNELS_EMPTY = 'Start a session to see your channels here.';
export const RECOMMENDATIONS_EMPTY = 'Measure this channel to get suggestions.';
export const MEASURE_BUTTON = 'Measure';
export const STOP_BUTTON = 'Stop';
export const REVERT_CHANNEL_BUTTON = 'Revert channel';
export const REVERT_FX_BUTTON = 'Revert FX return';
export const REVERT_SESSION_BUTTON = 'Revert session';
export const APPLY_BUTTON = 'Apply';
export const APPLYING_BUTTON = 'Applying';
export const PREDICTED_LABEL = 'Predicted change';
export const MEASURED_LABEL = 'Measured change';
export const MEASURED_PENDING = 'Measure again after the change to compare.';
export const KEPT_TITLE = 'Your own console changes were kept';
export const AUTO_MIX_RUNNING = 'Smart mixing is working through your channels.';
export const actionLabel = (action: string, target: string): string => `${action}: ${target}`;
export const cardName = (strip: string, title: string): string => `${strip}, ${title}`;
export const stageProgressLabel = (target: string): string => `Stages for ${target}`;

export const ROLE_LABELS: Record<SoundcheckRole, string> = {
  'lead-vocal': 'Lead vocal',
  'backing-vocal': 'Backing vocal',
  speech: 'Speech',
  kick: 'Kick',
  snare: 'Snare',
  tom: 'Tom',
  'hi-hat': 'Hi hat',
  overhead: 'Overhead',
  percussion: 'Percussion',
  bass: 'Bass',
  'electric-guitar': 'Electric guitar',
  'acoustic-guitar': 'Acoustic guitar',
  keys: 'Keys',
  playback: 'Playback',
  other: 'Other',
};

export const STAGE_LABELS: Record<SoundcheckStage, string> = {
  eq: 'EQ',
  gate: 'Gate',
  compressor: 'Compressor',
  balance: 'Balance',
  fx: 'FX',
};

export type StageProgress = 'done' | 'active' | 'reached' | 'waiting';
export const STAGE_PROGRESS_LABELS: Record<StageProgress, string> = {
  done: 'Done',
  active: 'In progress',
  reached: 'Latest stage',
  waiting: 'Up next',
};

export const ACTIVITY_LABELS: Record<SoundcheckActivity, string> = {
  idle: 'Ready',
  measuring: 'Measuring',
  computing: 'Working out suggestions',
  applying: 'Applying to the console',
  verifying: 'Checking the console',
  reverting: 'Reverting',
};

export const VERDICT_LABELS: Record<SoundcheckVerdict, string> = {
  improved: 'Improved',
  unchanged: 'About the same',
  worse: 'Worse. Consider reverting.',
  inconclusive: 'Unclear. Measure again.',
};

export const KIND_LABELS: Record<SoundcheckRecommendationKind, string> = {
  eq: 'EQ',
  gate: 'Gate',
  compressor: 'Compressor',
  fader: 'Fader',
  'fx-send': 'FX send',
  'fx-return': 'FX return',
};

export const BASIS_LABELS: Record<SoundcheckRecommendationDto['basis'], string> = {
  measured: 'From this measurement',
  'role-default': 'Starting point for this role',
};

export const STATUS_LABELS: Record<SoundcheckStepStatus, string> = {
  suggested: 'Suggested',
  applying: 'Applying',
  applied: 'Applied',
  unconfirmed: 'Check the console',
  reverted: 'Reverted',
  stale: 'Replaced',
};

const PARAMETER_LABELS: Record<SoundcheckParameterChangeDto['parameter'], string> = {
  'eq-on': 'EQ',
  'eq-type': 'type',
  'eq-freq': 'frequency',
  'eq-gain': 'gain',
  'eq-q': 'Q',
  'hpf-on': 'Low cut',
  'hpf-freq': 'Low cut frequency',
  'hpf-slope': 'Low cut slope',
  'gate-on': 'Gate',
  'gate-threshold': 'Gate threshold',
  'gate-range': 'Gate range',
  'gate-attack': 'Gate attack',
  'gate-hold': 'Gate hold',
  'gate-release': 'Gate release',
  'compressor-on': 'Compressor',
  'compressor-threshold': 'Compressor threshold',
  'compressor-ratio': 'Compressor ratio',
  'compressor-knee': 'Compressor knee',
  'compressor-makeup': 'Compressor makeup gain',
  'compressor-attack': 'Compressor attack',
  'compressor-hold': 'Compressor hold',
  'compressor-release': 'Compressor release',
  'fader-level': 'Fader',
  'fx-send-level': 'Send level',
  'fx-return-level': 'Return level',
};

export function parameterLabel(p: Pick<SoundcheckParameterChangeDto, 'parameter' | 'band' | 'bus'>): string {
  const label = PARAMETER_LABELS[p.parameter];
  if (p.band !== undefined) return `Band ${p.band} ${label}`;
  if (p.bus !== undefined) return `${label} to bus ${p.bus}`;
  return label;
}

export const SWITCH_ON = 'On';
export const SWITCH_OFF = 'Off';
export const VALUE_UNKNOWN = 'Unknown';
export const LEVEL_DOWN = 'All the way down';
// The number arrives as text, already rounded and signed.
export const decibelValue = (n: string): string => `${n} dB`;
export const hertzValue = (n: string): string => `${n} Hz`;
export const kilohertzValue = (n: string): string => `${n} kHz`;
export const millisecondValue = (n: string): string => `${n} ms`;
export const slopeValue = (n: string): string => `${n} dB/oct`;
export const ratioValue = (ratio: string): string => `${ratio}:1`;
export const changeSentence = (before: string, after: string): string => `${before} to ${after}`;

// Why a control is waiting. Each one says what to do next.
export const NEEDS_STATE = 'Wait for the Soundcheck status to load.';
export const NEEDS_SESSION = 'Start a session first.';
export const NEEDS_RECORDING = 'Choose a recording first.';
export const NEEDS_MAPPING = 'Match at least one track to a console channel.';
export const DUPLICATE_MAPPING = 'Give each track its own console channel.';
export const SESSION_RUNNING = 'Stop the current session first.';
export const MODE_LOCKED = 'Stop the session to change the mode.';
export const SETUP_LOCKED = 'Stop the session to change the setup.';
export const NEEDS_CONSENT = 'Connect to the console in the Mixer tab and accept the access prompt first.';
export const NEEDS_CONNECTION = 'Connect to the console in the Mixer tab first.';
export const NEEDS_LABS = 'Turn on Virtual soundcheck: apply to console in Settings under Labs first.';
export const NEEDS_ARM = 'Arm this session first.';
export const NEEDS_CONFIRMED_MAPPING = 'Stop the session, confirm this channel in Setup, then start again.';
export const NEEDS_TRACK = 'Match a track to this channel first.';
export const BUSY = 'Wait for the current step to finish.';
export const SUGGEST_ONLY_KIND = 'Set this one by hand on the console.';
export const STEP_APPLIED = 'This change is already on the console.';
export const STEP_UNCONFIRMED = 'Check this setting on the console, then measure again or revert.';
export const STEP_STALE = 'Use the newer suggestion for this channel.';
export const NEEDS_CHANGE = 'Revert becomes available after Sound Buddy changes a setting.';
