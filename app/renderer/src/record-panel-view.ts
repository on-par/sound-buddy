// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Pure view models for the Record tab (RecordPanel.tsx and its transport,
// track list and rig bar). The components only render these; every rule
// (what is enabled, why it is disabled, what a row shows) lives here and in
// record-take.ts / record-tracks.ts, so it is testable without a DOM.

import type { LiveDevice } from './live-capture-panel';
import type { RecordRig } from '../../electron/ipc/api';
import type { RigDialogOptions } from './stores/rigDialogStore';
import type { ArmedLevel } from './stores/recordTakeStore';
import { RIG_NAME_REQUIRED_NOTICE, RIG_NO_TRACKS_NOTICE } from './stores/recordTakeStore';
import { formatRecordElapsed } from './analyze-record';
import { secondaryDeviceLabel } from './measurement-device-state';
import { recordButtonGlyph, type RecordButtonGlyph, type RecordButtonPhase } from './record-transport';
import {
  armedKey,
  defaultTrackName,
  meterPercent,
  recordSurfaceStatus,
  recordTakeView,
  RECORD_SAVING_STATUS,
  RECORD_STARTING_STATUS,
  RECORD_SURFACE_RECORDING_STATUS,
  type ChannelOption,
  type RecordTake,
  type RecordSurfacePhase,
  type RecordTakePhase,
} from './record-take';
import {
  addTrackPicker,
  flipBlocker,
  FLIP_LAST_INPUT_ERROR,
  trackWidth,
  type AddTrackPicker,
  type RecordTrack,
  type TrackWidth,
} from './record-tracks';

// ─── Copy (plain, dash free; tests import these instead of copying them) ────

export const RECORD_PANEL_LABEL = 'Record';
export const TRACK_LIST_LABEL = 'Tracks';
export const ADD_TRACK_LABEL = 'Add track';
export const ADD_ALL_INPUTS_LABEL = 'Add all inputs';
export const REMOVE_LABEL = 'Remove';
export const HEAR_LABEL = 'Hear';
export const HEAR_TITLE = 'Play the tracks on the speakers. Use headphones near live mics to avoid feedback.';
export const MONO_LABEL = 'Mono';
export const STEREO_LABEL = 'Stereo';
// The stereo option's hint (the same sentence explains a last input block).
export const STEREO_HINT = FLIP_LAST_INPUT_ERROR;
export const ADD_DEVICE_LABEL = 'Device for the new track';
export const ADD_INPUT_LABEL = 'Input for the new track';
export const DISMISS_LABEL = 'Dismiss';
export const FLIP_GROUP_LABEL = 'Mono or stereo';
export const NO_DEVICES_HINT = 'Connect an interface to add tracks.';
export const TRACK_STATUS_TITLE: Record<TrackStatus, string> = { armed: 'Armed', recording: 'Recording' };
export const COLUMN_NUMBER = '#';
export const COLUMN_TRACK = 'Track';
export const COLUMN_DEVICE = 'Device';
export const COLUMN_INPUT = 'Input';
export const COLUMN_LEVEL = 'Level';

export const SAVE_RIG_LABEL = 'Save Rig';
export const RECALL_RIG_LABEL = 'Recall Rig';
export const DELETE_RIG_LABEL = 'Delete Rig';
export const RIG_SELECT_LABEL = 'Saved rigs';
export const RIG_BAR_LABEL = 'Rigs';
export const SAVE_RIG_CONFIRM = 'Save';
export const DELETE_RIG_CONFIRM = 'Delete';

export const SHOW_IN_FINDER_LABEL = 'Show in Finder';
export const STOP_PLAYBACK_LABEL = 'Stop';
export const ELAPSED_LABEL = 'Elapsed';
export const SESSION_RECORDING_TITLE = 'Stop the Session recording, then start recording here.';

// ─── Transport ───────────────────────────────────────────────────────────────

// Session capture phases that hold the recorder: one recorder at a time, as
// the removed header Record button enforced.
const SESSION_RECORDER_PHASES: ReadonlySet<RecordButtonPhase> = new Set<RecordButtonPhase>(['starting-record', 'recording', 'stopping']);

export function sessionHoldsRecorder(phase: RecordButtonPhase): boolean {
  return SESSION_RECORDER_PHASES.has(phase);
}

export interface TransportInput {
  phase: RecordTakePhase;
  startedAt: number | null;
  lastTake: RecordTake | null;
  error: string | null;
  armedCount: number;
  // The Session capture phase (window.liveTransitionState.capturePhase).
  sessionPhase: RecordButtonPhase;
  sources: { main: string; measurement: string } | null;
}

export interface TransportView {
  action: 'start' | 'stop' | null;
  label: string;
  disabled: boolean;
  glyph: RecordButtonGlyph;
  pressed: boolean;
  elapsed: string;
  status: string | null;
  subject: string;
  // Why the control is disabled when it is not obvious (a Session recording).
  title: string | null;
  sourcesTitle: string | null;
  saved: RecordTake | null;
  error: string | null;
}

const STATUS: Record<RecordTakePhase, string | null> = {
  idle: null,
  starting: RECORD_STARTING_STATUS,
  recording: RECORD_SURFACE_RECORDING_STATUS,
  stopping: RECORD_SAVING_STATUS,
};

/** Elapsed time of the running take, from the store's startedAt (never negative). */
export function takeElapsedMs(startedAt: number | null, nowMs: number): number {
  return startedAt === null ? 0 : Math.max(0, nowMs - startedAt);
}

export function transportView(input: TransportInput, nowMs: number): TransportView {
  const base = recordTakeView(
    { phase: input.phase, startedAt: input.startedAt, lastTake: input.lastTake, error: input.error, armedCount: input.armedCount },
    nowMs,
  );
  const { button } = base;
  const sessionBlocked = input.phase === 'idle' && sessionHoldsRecorder(input.sessionPhase);
  const disabled = button.disabled || sessionBlocked;
  let action: TransportView['action'] = null;
  if (!disabled) action = input.phase === 'recording' ? 'stop' : 'start';
  return {
    action,
    label: button.ariaLabel,
    disabled,
    glyph: recordButtonGlyph(button.phase),
    pressed: button.phase !== 'idle',
    elapsed: formatRecordElapsed(input.phase === 'starting' ? 0 : takeElapsedMs(input.startedAt, nowMs)),
    status: STATUS[input.phase],
    subject: base.subject,
    title: sessionBlocked ? SESSION_RECORDING_TITLE : null,
    sourcesTitle: input.sources ? `${input.sources.main}\n${input.sources.measurement}` : null,
    saved: base.saved,
    error: base.error,
  };
}

// ─── Track list ──────────────────────────────────────────────────────────────

export type TrackStatus = 'armed' | 'recording';

export interface FlipButtonView {
  disabled: boolean;
}

export interface TrackRowView {
  key: string;
  number: number;
  name: string;
  deviceName: string;
  inputLabel: string;
  width: TrackWidth;
  status: TrackStatus;
  locked: boolean;
  mono: FlipButtonView;
  // The stereo option always explains itself: the hint, or why it is blocked.
  stereo: FlipButtonView & { title: string };
}

// Inputs on a track's device when it is gone (unplugged): one, matching
// recordTakeStore.flipWidth, so the row never offers a flip the store refuses.
const UNKNOWN_DEVICE_INPUTS = 1;

function deviceInputs(devices: readonly LiveDevice[], device: string | undefined): number {
  return devices.find((d) => String(d.index) === (device ?? ''))?.channels ?? UNKNOWN_DEVICE_INPUTS;
}

export function trackRows(input: { tracks: readonly RecordTrack[]; devices: readonly LiveDevice[]; takePhase: RecordTakePhase }): TrackRowView[] {
  const locked = input.takePhase !== 'idle';
  return input.tracks.map((t, i) => {
    const key = armedKey(t);
    const width = trackWidth(t.channels);
    // Only mono to stereo can be refused; a flip to mono always succeeds.
    const blocked = width === 'mono' ? flipBlocker(input.tracks, key, deviceInputs(input.devices, t.device)) : null;
    return {
      key,
      number: i + 1,
      name: t.label,
      deviceName: secondaryDeviceLabel(t.deviceName),
      inputLabel: defaultTrackName(t.channels),
      width,
      status: locked ? 'recording' : 'armed',
      locked,
      mono: { disabled: locked },
      stereo: { disabled: locked || blocked !== null, title: blocked ?? STEREO_HINT },
    };
  });
}

// The track list toolbar status: what the monitor is doing. Idle shows the
// list's empty state instead, and a running take is the transport's to say.
const LIST_STATUS_PHASES: ReadonlySet<RecordSurfacePhase> = new Set<RecordSurfacePhase>(['monitoring', 'playback']);

export function trackListStatus(phase: RecordSurfacePhase, trackCount: number, hear: boolean): string | null {
  return LIST_STATUS_PHASES.has(phase) ? recordSurfaceStatus(phase, trackCount, hear) : null;
}

export function trackNameLabel(row: TrackRowView): string {
  return `Track name, ${row.deviceName} ${row.inputLabel}`;
}

export function removeTrackLabel(row: TrackRowView): string {
  return `${REMOVE_LABEL} ${row.name}`;
}

export interface AddBarView {
  picker: AddTrackPicker;
  hasDevices: boolean;
  locked: boolean;
  addDisabled: boolean;
  addAllDisabled: boolean;
}

export function addBarView(input: {
  devices: readonly LiveDevice[];
  tracks: readonly RecordTrack[];
  deviceChoice: string;
  channelChoice: string | null;
  takePhase: RecordTakePhase;
}): AddBarView {
  const picker = addTrackPicker(input.devices, input.tracks, input.deviceChoice, input.channelChoice);
  const locked = input.takePhase !== 'idle';
  const full = picker.channels === '';
  return { picker, hasDevices: picker.deviceOptions.length > 0, locked, addDisabled: locked || full, addAllDisabled: locked || full };
}

// Meter colour state: hot from METER_HOT_DB RMS, clip while the input clips.
export const METER_HOT_DB = -12;
export type MeterState = 'off' | 'good' | 'hot' | 'clip';

export function meterLevel(level: ArmedLevel | undefined): { percent: number; state: MeterState } {
  if (!level) return { percent: 0, state: 'off' };
  let state: MeterState = 'good';
  if (level.clipping) state = 'clip';
  else if (level.rms >= METER_HOT_DB) state = 'hot';
  return { percent: meterPercent(level.rms), state };
}

// ─── Rig bar ─────────────────────────────────────────────────────────────────

export interface RigBarView {
  hasRigs: boolean;
  options: ChannelOption[];
  selected: string;
  // The rig the track list came from, for the Save prompt ('' when none).
  activeName: string;
  locked: boolean;
  saveDisabled: boolean;
  saveTitle: string | null;
  recallDisabled: boolean;
  deleteDisabled: boolean;
}

export function rigBarView(input: {
  rigs: readonly RecordRig[];
  rigId: string | null;
  choice: string | null;
  takePhase: RecordTakePhase;
  armedCount: number;
}): RigBarView {
  const { rigs } = input;
  const has = (id: string | null) => id !== null && rigs.some((r) => r.id === id);
  let selected = rigs[0]?.id ?? '';
  if (has(input.rigId)) selected = input.rigId as string;
  if (has(input.choice)) selected = input.choice as string;
  const locked = input.takePhase !== 'idle';
  const empty = input.armedCount === 0;
  const none = selected === '';
  return {
    hasRigs: rigs.length > 0,
    options: rigs.map((r) => ({ value: r.id, label: r.name })),
    selected,
    activeName: rigs.find((r) => r.id === input.rigId)?.name ?? '',
    locked,
    saveDisabled: locked || empty,
    saveTitle: empty ? RIG_NO_TRACKS_NOTICE : null,
    recallDisabled: locked || none,
    deleteDisabled: locked || none,
  };
}

/** The shared rig dialog's options for Save Rig (window.rigDialog). */
export function saveRigPrompt(currentName: string): RigDialogOptions {
  return { title: SAVE_RIG_LABEL, msg: RIG_NAME_REQUIRED_NOTICE, value: currentName, confirmLabel: SAVE_RIG_CONFIRM, withInput: true };
}

/** The shared rig dialog's options for confirming Delete Rig. */
export function deleteRigPrompt(name: string): RigDialogOptions {
  return { title: DELETE_RIG_LABEL, msg: `Delete ${name} from your saved rigs?`, confirmLabel: DELETE_RIG_CONFIRM, withInput: false };
}

/** The name typed into the rig dialog, or null for Cancel (or no dialog). */
export function promptedRigName(result: string | boolean | null | undefined): string | null {
  return typeof result === 'string' ? result : null;
}

// The window.rigDialog bridge (RigDialog.tsx installs it on mount).
export type RigDialogFn = (opts: RigDialogOptions) => Promise<string | boolean | null>;

function noDialog(action: 'save' | 'delete'): false {
  console.warn('record-rig-dialog', { action, code: 'no-dialog' });
  return false;
}

/** Save Rig: ask for a name, then save it. True when a name was given and saved. */
export async function promptSaveRig(dialog: RigDialogFn | undefined, activeName: string, save: (name: string) => Promise<void>): Promise<boolean> {
  if (!dialog) return noDialog('save');
  const name = promptedRigName(await dialog(saveRigPrompt(activeName)));
  if (name === null) return false;
  await save(name);
  return true;
}

/** Delete Rig: confirm, then delete. True when confirmed and deleted. */
export async function confirmDeleteRig(
  dialog: RigDialogFn | undefined,
  rig: Pick<RecordRig, 'id' | 'name'> | undefined,
  del: (id: string) => Promise<void>,
): Promise<boolean> {
  if (!rig) return false;
  if (!dialog) return noDialog('delete');
  if ((await dialog(deleteRigPrompt(rig.name))) !== true) return false;
  await del(rig.id);
  return true;
}
