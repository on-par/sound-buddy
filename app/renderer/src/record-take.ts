// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Pure helpers for the header Record take (#1648): which device + channels
// Main and Measurement record from, the mono/stereo channel choices a device
// offers, and the view model the header RecordButton renders from
// recordTakeStore. Record is two sources only — the board's Main mix (Settings
// ▸ Audio's Input Device) and the Measurement input (the secondary measurement
// device) — never a multitrack rig, and never "whatever the RTA is listening
// to". See ADR-0160.
//
// #1844 adds the inputs armed on Analyze (recorded alongside Main +
// Measurement, and monitored — meters, plus speaker output when Hear is on)
// and one overall playback of the finished take. No Session, no timeline.
// State diagram: docs/analyze-record-monitor-states.md.

import type { ArmedRecordInput, RecordTakeFiles, RecordTakeSource } from '../../electron/ipc/api';
import type { LiveDevice } from './live-capture-panel';
import { formatRecordElapsed } from './analyze-record';
import { deviceIndexForName, secondaryDeviceLabel } from './measurement-device-state';

export type RecordTakePhase = 'idle' | 'starting' | 'recording' | 'stopping';

export interface RecordTake {
  dir: string;
  files: RecordTakeFiles;
  // #1844: stems the armed inputs wrote; whether the take plays back as one;
  // stem labels playback leaves out. Absent on a take that predates them.
  armed?: string[];
  playable?: boolean;
  playbackSkipped?: string[];
}

export const RECORD_MAIN_NOT_FOUND_ERROR =
  'Main input not found. Reconnect the board interface or pick it as Input Device in Settings ▸ Audio, then press Record.';
export const RECORD_MEASUREMENT_NOT_FOUND_ERROR =
  'Measurement Input not found. Reconnect the room mic or pick it in Settings ▸ Audio, then press Record.';

// A system-default input ('' device) is recorded mono: its real channel count
// isn't known until stream.py opens it.
const SYSTEM_DEFAULT_INPUTS = 1;
const STEREO_WIDTH = 2;

export interface ChannelOption {
  value: string;
  label: string;
}

// Every mono channel, then every odd/even stereo pair (1+2, 3+4, …), as
// stream.py channel tokens ("N" / "N-M", 0-based). Settings ▸ Audio ▸ Record
// only; Record tab tracks pair at any parity (record-tracks.ts flipTrack).
export function channelOptions(inputCount: number): ChannelOption[] {
  const n = Math.max(1, inputCount);
  const options: ChannelOption[] = [];
  for (let i = 0; i < n; i++) options.push({ value: String(i), label: `${defaultTrackName(String(i))} (mono)` });
  for (let i = 0; i + 1 < n; i += STEREO_WIDTH) {
    options.push({ value: `${i}-${i + 1}`, label: `${defaultTrackName(`${i}-${i + 1}`)} (stereo)` });
  }
  return options;
}

// "Mono or stereo as the device presents": a one-input device records mono,
// anything wider records its first stereo pair.
export function defaultChannels(inputCount: number): string {
  return inputCount >= STEREO_WIDTH ? '0-1' : '0';
}

export function validChannels(choice: string | null, inputCount: number): string {
  if (choice !== null && channelOptions(inputCount).some((o) => o.value === choice)) return choice;
  return defaultChannels(inputCount);
}

function channelLabel(token: string, inputCount: number): string {
  return channelOptions(inputCount).find((o) => o.value === token)?.label ?? token;
}

export interface RecordSourcesInput {
  devices: LiveDevice[];
  // Settings ▸ Audio's Input Device (index-as-string; '' = system default).
  selectedDevice: string;
  // The secondary measurement device, remembered by NAME ('' = system default).
  measurementDeviceName: string;
  mainChannels: string | null;
  measurementChannels: string | null;
}

export type ResolvedRecordSources =
  | { ok: true; main: RecordTakeSource; measurement: RecordTakeSource; labels: { main: string; measurement: string } }
  | { ok: false; error: string };

interface SourcePick { device: string; name: string; inputs: number }

function mainPick(devices: LiveDevice[], selected: string): SourcePick | null {
  if (selected === '') return { device: '', name: secondaryDeviceLabel(''), inputs: SYSTEM_DEFAULT_INPUTS };
  const dev = devices.find((d) => String(d.index) === selected);
  return dev ? { device: selected, name: dev.name, inputs: dev.channels } : null;
}

function measurementPick(devices: LiveDevice[], name: string): SourcePick | null {
  if (name === '') return { device: '', name: secondaryDeviceLabel(''), inputs: SYSTEM_DEFAULT_INPUTS };
  const device = deviceIndexForName(devices, name);
  const dev = devices.find((d) => d.name === name);
  return device !== null && dev ? { device, name, inputs: dev.channels } : null;
}

export function resolveRecordSources(input: RecordSourcesInput): ResolvedRecordSources {
  const main = mainPick(input.devices, input.selectedDevice);
  if (!main) return { ok: false, error: RECORD_MAIN_NOT_FOUND_ERROR };
  const measurement = measurementPick(input.devices, input.measurementDeviceName);
  if (!measurement) return { ok: false, error: RECORD_MEASUREMENT_NOT_FOUND_ERROR };
  const mainChannels = validChannels(input.mainChannels, main.inputs);
  const measurementChannels = validChannels(input.measurementChannels, measurement.inputs);
  return {
    ok: true,
    main: { device: main.device, channels: mainChannels },
    measurement: { device: measurement.device, channels: measurementChannels },
    labels: {
      main: `${main.name} · ${channelLabel(mainChannels, main.inputs)}`,
      measurement: `${measurement.name} · ${channelLabel(measurementChannels, measurement.inputs)}`,
    },
  };
}

// One Settings ▸ Audio ▸ Record row: where the source comes from and the
// channel choices that device offers.
export interface RecordSourceRow {
  key: 'main' | 'measurement';
  title: string;
  deviceLabel: string;
  options: ChannelOption[];
  value: string;
}

const NOT_CONNECTED_INPUTS = 1;
export const RECORD_MAIN_ROW_TITLE = 'Main input';
export const RECORD_MEASUREMENT_ROW_TITLE = 'Measurement channels';
export const MAIN_DEVICE_FALLBACK_NAME = 'Input Device';
export const NOT_CONNECTED_SUFFIX = ' (not connected)';

export function recordSourceRows(input: RecordSourcesInput): RecordSourceRow[] {
  const row = (key: RecordSourceRow['key'], title: string, pick: SourcePick | null, fallbackName: string, choice: string | null): RecordSourceRow => {
    const inputs = pick ? pick.inputs : NOT_CONNECTED_INPUTS;
    return {
      key,
      title,
      deviceLabel: pick ? pick.name : `${fallbackName}${NOT_CONNECTED_SUFFIX}`,
      options: channelOptions(inputs),
      value: validChannels(choice, inputs),
    };
  };
  return [
    row('main', RECORD_MAIN_ROW_TITLE, mainPick(input.devices, input.selectedDevice), MAIN_DEVICE_FALLBACK_NAME, input.mainChannels),
    row('measurement', RECORD_MEASUREMENT_ROW_TITLE, measurementPick(input.devices, input.measurementDeviceName), input.measurementDeviceName, input.measurementChannels),
  ];
}

export interface RecordTakeViewInput {
  phase: RecordTakePhase;
  startedAt: number | null;
  lastTake: RecordTake | null;
  error: string | null;
  // #1844: inputs armed on Analyze beyond Main + Measurement.
  armedCount?: number;
}

// What a take records, e.g. "Main + Measurement + 3 tracks".
export function takeSubject(armedCount: number): string {
  if (armedCount <= 0) return 'Main + Measurement';
  return `Main + Measurement + ${armedCount} track${armedCount === 1 ? '' : 's'}`;
}

// Transport labels and status (Record tab and header button). Exported so
// tests and other surfaces reference them instead of copying the copy.
export const RECORD_START_LABEL = 'Start recording';
export const RECORD_STOP_LABEL = 'Stop recording';
export const RECORD_STARTING_LABEL = 'Starting recording';
export const RECORD_STOPPING_LABEL = 'Stopping recording';
export const RECORD_STARTING_STATUS = 'Starting…';
export const RECORD_SAVING_STATUS = 'Saving the take';
const RECORDING_STATUS_PREFIX = 'Recording · ';

export interface RecordTakeViewModel {
  // Reuses the header button's record-btn--{idle,recording,stopping} looks.
  button: { phase: 'idle' | 'recording' | 'stopping'; disabled: boolean; ariaLabel: string };
  statusText: string | null;
  // What the take records ("Main + Measurement + 3 tracks"), for a title or caption.
  subject: string;
  saved: RecordTake | null;
  error: string | null;
}

export function recordTakeView(input: RecordTakeViewInput, nowMs: number): RecordTakeViewModel {
  const { phase, error } = input;
  const subject = takeSubject(input.armedCount ?? 0);
  if (phase === 'starting') {
    return { button: { phase: 'idle', disabled: true, ariaLabel: RECORD_STARTING_LABEL }, statusText: RECORD_STARTING_STATUS, subject, saved: null, error };
  }
  if (phase === 'recording') {
    const elapsed = input.startedAt === null ? 0 : nowMs - input.startedAt;
    return {
      button: { phase: 'recording', disabled: false, ariaLabel: RECORD_STOP_LABEL },
      statusText: `${RECORDING_STATUS_PREFIX}${formatRecordElapsed(elapsed)}`,
      subject,
      saved: null,
      error,
    };
  }
  if (phase === 'stopping') {
    return { button: { phase: 'stopping', disabled: true, ariaLabel: RECORD_STOPPING_LABEL }, statusText: RECORD_SAVING_STATUS, subject, saved: null, error };
  }
  return {
    button: { phase: 'idle', disabled: false, ariaLabel: RECORD_START_LABEL },
    statusText: null,
    subject,
    saved: input.lastTake,
    error,
  };
}

// The take folder's own name — the header has no room for the full path,
// which goes in a title attribute.
export function takeName(dir: string): string {
  const parts = dir.split('/').filter((p) => p !== '');
  return parts.length > 0 ? parts[parts.length - 1] : dir;
}

function savedFiles(take: RecordTake): string[] {
  return [take.files.main, take.files.measurement, ...(take.armed ?? [])].filter((f): f is string => f !== null);
}

// The saved stems' file names, Main first — short enough for the header.
export function savedFileNames(take: RecordTake): string {
  return savedFiles(take).map(takeName).join(' · ');
}

// The saved stems' full paths, one per line (the header line's title).
export function savedFilePaths(take: RecordTake): string {
  return savedFiles(take).join('\n');
}

// ─── #1844: armed inputs, monitoring, take playback ──────────────────────────

// A track is one armed input (#1844): a device + a mono channel or stereo
// pair, with an editable name its stem file and session.json label take.
// One input channel belongs to at most one track per device, so a device
// holds at most as many tracks as it has inputs.
export const ARM_LIMIT_ERROR = 'Every input on this device already has a track. Remove a track first.';
export const ARM_OVERLAP_ERROR = 'That input is already on a track. Pick a free input, then press Add track.';
export const ARM_INPUT_MISSING_ERROR = 'Pick an input this device has, then press Add track.';
export const DEFAULT_TRACK_NAME_PREFIX = 'Ch ';
export const MAX_TRACK_NAME_LENGTH = 40;

// The devices an input can be armed on: every device with inputs.
export function armDeviceOptions(devices: LiveDevice[]): ChannelOption[] {
  return devices.filter((d) => d.channels > 0).map((d) => ({ value: String(d.index), label: d.name }));
}

const UNKNOWN_DEVICE_NAME = 'Input';

// The device a track records from, for its row ("X32 USB").
export function armedDeviceName(devices: LiveDevice[], device: string | undefined): string {
  return devices.find((d) => String(d.index) === (device ?? ''))?.name ?? UNKNOWN_DEVICE_NAME;
}

// Joins a stereo pair in a default name: "Ch 1+2" (stream.py's own CH01+CH02
// naming; slugified to ch-1-2 for the stem file).
const STEREO_NAME_JOIN = '+';

// "Ch 17" / "Ch 17+18": a new track's name, from its 0-based channel token.
export function defaultTrackName(channels: string): string {
  return `${DEFAULT_TRACK_NAME_PREFIX}${tokenChannels(channels).map((c) => c + 1).join(STEREO_NAME_JOIN)}`;
}

// The 0-based input channels a token covers: "4" -> [4], "4-5" -> [4, 5].
export function tokenChannels(channels: string): number[] {
  return channels.split('-').map(Number);
}

// C0/C1 controls, DEL, and bidi marks/overrides/isolates (which can make a
// name display as something else).
// eslint-disable-next-line no-control-regex -- stripping control characters is the point
const TRACK_NAME_CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

// A typed track name: trimmed, single-spaced, no control characters, capped
// at MAX_TRACK_NAME_LENGTH characters (code points, so an emoji is never cut
// in half). Empty falls back. stream.py slugifies it again for the stem file name.
export function trackName(raw: string, fallback: string): string {
  const spaced = raw.replace(TRACK_NAME_CONTROL_CHARS, ' ').replace(/\s+/g, ' ').trim();
  const clean = Array.from(spaced).slice(0, MAX_TRACK_NAME_LENGTH).join('').trim();
  return clean === '' ? fallback : clean;
}

// Identity of an armed input: device + channel token.
export function armedKey(input: RecordTakeSource): string {
  return `${input.device ?? ''}|${input.channels}`;
}

function sameDevice(a: RecordTakeSource, b: RecordTakeSource): boolean {
  return (a.device ?? '') === (b.device ?? '');
}

function tracksOnDevice(armed: readonly ArmedRecordInput[], device: string | undefined): number {
  return armed.filter((a) => sameDevice(a, { device, channels: '' })).length;
}

// Whether two inputs share a channel on the same device (a mono Ch 1 and a
// stereo Ch 1+2 overlap).
export function inputsOverlap(a: RecordTakeSource, b: RecordTakeSource): boolean {
  if (!sameDevice(a, b)) return false;
  const used = new Set(tokenChannels(a.channels));
  return tokenChannels(b.channels).some((c) => used.has(c));
}

// Adds a track, refusing one that shares an input with a track already in
// the list. The exact same input is a no-op.
export function armInput<T extends ArmedRecordInput>(
  armed: readonly T[],
  input: T,
  deviceInputs: number,
): { ok: true; armed: T[] } | { ok: false; error: string } {
  const key = armedKey(input);
  if (armed.some((a) => armedKey(a) === key)) return { ok: true, armed: [...armed] };
  if (armed.some((a) => inputsOverlap(a, input))) return { ok: false, error: ARM_OVERLAP_ERROR };
  if (tracksOnDevice(armed, input.device) >= deviceInputs) return { ok: false, error: ARM_LIMIT_ERROR };
  return { ok: true, armed: [...armed, input] };
}

// "Add all inputs": one mono track per device input no track (mono or
// stereo) already records, while the device has room.
export function armAllInputs(armed: readonly ArmedRecordInput[], device: string, deviceInputs: number): ArmedRecordInput[] {
  const covered = new Set(
    armed.filter((a) => (a.device ?? '') === device).flatMap((a) => a.channels.split('-').map(Number)),
  );
  let next = [...armed];
  for (let i = 0; i < deviceInputs; i++) {
    if (covered.has(i)) continue;
    const channels = String(i);
    const result = armInput(next, { device, channels, label: defaultTrackName(channels) }, deviceInputs);
    if (!result.ok) break;
    next = result.armed;
  }
  return next;
}

export function renameArmed<T extends ArmedRecordInput>(armed: readonly T[], key: string, raw: string): T[] {
  return armed.map((a) => (armedKey(a) === key ? { ...a, label: trackName(raw, defaultTrackName(a.channels)) } : a));
}

export function disarmInput<T extends ArmedRecordInput>(armed: readonly T[], key: string): T[] {
  return armed.filter((a) => armedKey(a) !== key);
}

export type TakePlaybackPhase = 'stopped' | 'starting' | 'playing';
export type RecordSurfacePhase = 'idle' | 'monitoring' | 'recording' | 'stopping' | 'playback';

// The one phase the Analyze record surface is in — see
// docs/analyze-record-monitor-states.md. Recording outranks playback (they
// never overlap; main enforces it), playback outranks monitoring (Hear is
// turned off while the take plays).
export function recordSurfacePhase(input: {
  takePhase: RecordTakePhase;
  armedCount: number;
  playback: TakePlaybackPhase;
}): RecordSurfacePhase {
  if (input.takePhase === 'starting' || input.takePhase === 'recording') return 'recording';
  if (input.takePhase === 'stopping') return 'stopping';
  if (input.playback !== 'stopped') return 'playback';
  return input.armedCount > 0 ? 'monitoring' : 'idle';
}

// Armed-input meter range: METER_FLOOR_DB → 0 %, 0 dBFS → 100 %.
const METER_FLOOR_DB = -60;
const PERCENT = 100;

export function meterPercent(rmsDb: number): number {
  if (!Number.isFinite(rmsDb)) return 0;
  const clamped = Math.min(0, Math.max(METER_FLOOR_DB, rmsDb));
  return ((clamped - METER_FLOOR_DB) / -METER_FLOOR_DB) * PERCENT;
}

export interface TakePlaybackView {
  visible: boolean;
  canPlay: boolean;
  playLabel: string;
  canStop: boolean;
  note: string | null;
}

export const TAKE_NOT_PLAYABLE_NOTE = 'Open the take folder in Finder to play this take.';
export const PLAY_TAKE_LABEL = 'Play take';
export const PLAY_FROM_START_LABEL = 'Play from start';

// The note under Play when some stems cannot join the playback.
export function playbackSkippedNote(labels: readonly string[]): string {
  return `Playback leaves out ${labels.join(', ')} (different sample rate).`;
}

// Play / Stop for the last finished take. Play always starts from the top, so
// while playing it reads "Play from start". Nothing plays while a take runs.
export function takePlaybackView(input: {
  takePhase: RecordTakePhase;
  playback: TakePlaybackPhase;
  lastTake: RecordTake | null;
}): TakePlaybackView {
  const { lastTake, playback } = input;
  const playing = playback === 'playing';
  const hidden: TakePlaybackView = { visible: false, canPlay: false, playLabel: PLAY_TAKE_LABEL, canStop: false, note: null };
  if (!lastTake) return hidden;
  const idle = input.takePhase === 'idle';
  const playable = lastTake.playable === true;
  const skipped = lastTake.playbackSkipped ?? [];
  let note: string | null = null;
  if (!playable) note = TAKE_NOT_PLAYABLE_NOTE;
  else if (skipped.length > 0) note = playbackSkippedNote(skipped);
  return {
    visible: true,
    canPlay: idle && playable && playback !== 'starting',
    playLabel: playing ? PLAY_FROM_START_LABEL : PLAY_TAKE_LABEL,
    canStop: idle && playing,
    note,
  };
}

// Analyze's legacy Arm row (AnalyzeRecordInputs.tsx, removed with the Record
// tab). The Record tab's add picker is record-tracks.ts addTrackPicker: free
// mono inputs only.
export interface ArmPicker {
  deviceOptions: ChannelOption[];
  device: string;
  channelOptions: ChannelOption[];
  channels: string;
}

const FIRST_CHANNEL = '0';

// The Arm row's two pickers: a device with inputs (the first one by default)
// and one of its mono channels / stereo pairs (mono channel 1 by default).
export function armPicker(devices: LiveDevice[], deviceChoice: string, channelChoice: string | null): ArmPicker {
  const deviceOptions = armDeviceOptions(devices);
  const device = deviceOptions.find((o) => o.value === deviceChoice)?.value ?? deviceOptions[0]?.value ?? '';
  const dev = devices.find((d) => String(d.index) === device);
  if (!dev) return { deviceOptions, device: '', channelOptions: [], channels: '' };
  const options = channelOptions(dev.channels);
  const channels = options.some((o) => o.value === channelChoice) ? (channelChoice as string) : FIRST_CHANNEL;
  return { deviceOptions, device, channelOptions: options, channels };
}

export const RECORD_INPUTS_IDLE_STATUS = 'Add a track to monitor and record it with Main + Measurement.';
export const RECORD_SURFACE_RECORDING_STATUS = 'Recording. Analyze keeps listening.';
export const RECORD_SURFACE_PLAYBACK_STATUS = 'Playing the take';

export function recordSurfaceStatus(phase: RecordSurfacePhase, armedCount: number, hear: boolean): string {
  switch (phase) {
    case 'monitoring':
      return `Monitoring ${armedCount} input${armedCount === 1 ? '' : 's'} · Hear ${hear ? 'on' : 'off'}`;
    case 'recording':
      return RECORD_SURFACE_RECORDING_STATUS;
    case 'stopping':
      return RECORD_SAVING_STATUS;
    case 'playback':
      return RECORD_SURFACE_PLAYBACK_STATUS;
    default:
      return RECORD_INPUTS_IDLE_STATUS;
  }
}

/**
 * The header Record button shows while the `record` flag is on, and also
 * while a take is running: the flag can turn off mid-take (Settings ▸
 * General ▸ Multitrack recording), and Stop must stay reachable.
 */
export function showRecordButton(input: { enabled: boolean; takePhase: RecordTakePhase }): boolean {
  return input.enabled || input.takePhase !== 'idle';
}

/**
 * `enabled` is the `record` flag (default off). Armed inputs keep the panel
 * up even with the flag off: the flag can turn off mid-session, and the open
 * monitor must stay reachable to disarm.
 */
export function showRecordInputs(input: { enabled: boolean; live: boolean; armedCount: number; hasTake: boolean }): boolean {
  if (input.armedCount > 0) return true;
  return input.enabled && (input.live || input.hasTake);
}
