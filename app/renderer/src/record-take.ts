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
  'Main input not found — reconnect the board interface or pick it as Input Device in Settings ▸ Audio, then press Record.';
export const RECORD_MEASUREMENT_NOT_FOUND_ERROR =
  'Measurement Input not found — reconnect the room mic or pick it in Settings ▸ Audio, then press Record.';

// A system-default input ('' device) is recorded mono: its real channel count
// isn't known until stream.py opens it.
const SYSTEM_DEFAULT_INPUTS = 1;
const STEREO_WIDTH = 2;

export interface ChannelOption {
  value: string;
  label: string;
}

// Every mono channel, then every odd–even stereo pair (1–2, 3–4, …), as
// stream.py channel tokens ("N" / "N-M", 0-based).
export function channelOptions(inputCount: number): ChannelOption[] {
  const n = Math.max(1, inputCount);
  const options: ChannelOption[] = [];
  for (let i = 0; i < n; i++) options.push({ value: String(i), label: `Ch ${i + 1} (mono)` });
  for (let i = 0; i + 1 < n; i += STEREO_WIDTH) {
    options.push({ value: `${i}-${i + 1}`, label: `Ch ${i + 1}–${i + 2} (stereo)` });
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

export function recordSourceRows(input: RecordSourcesInput): RecordSourceRow[] {
  const row = (key: RecordSourceRow['key'], title: string, pick: SourcePick | null, fallbackName: string, choice: string | null): RecordSourceRow => {
    const inputs = pick ? pick.inputs : NOT_CONNECTED_INPUTS;
    return {
      key,
      title,
      deviceLabel: pick ? pick.name : `${fallbackName} (not connected)`,
      options: channelOptions(inputs),
      value: validChannels(choice, inputs),
    };
  };
  return [
    row('main', 'Main input', mainPick(input.devices, input.selectedDevice), 'Input Device', input.mainChannels),
    row('measurement', 'Measurement channels', measurementPick(input.devices, input.measurementDeviceName), input.measurementDeviceName, input.measurementChannels),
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

function takeSubject(armedCount: number): string {
  if (armedCount <= 0) return 'Main + Measurement';
  return `Main + Measurement + ${armedCount} armed input${armedCount === 1 ? '' : 's'}`;
}

export interface RecordTakeViewModel {
  // Reuses the header button's record-btn--{idle,recording,stopping} looks.
  button: { phase: 'idle' | 'recording' | 'stopping'; disabled: boolean; ariaLabel: string };
  statusText: string | null;
  saved: RecordTake | null;
  error: string | null;
}

export function recordTakeView(input: RecordTakeViewInput, nowMs: number): RecordTakeViewModel {
  const { phase, error } = input;
  const subject = takeSubject(input.armedCount ?? 0);
  if (phase === 'starting') {
    return { button: { phase: 'idle', disabled: true, ariaLabel: 'Starting recording' }, statusText: 'Starting…', saved: null, error };
  }
  if (phase === 'recording') {
    const elapsed = input.startedAt === null ? 0 : nowMs - input.startedAt;
    return {
      button: { phase: 'recording', disabled: false, ariaLabel: `Recording ${subject} — press to stop` },
      statusText: `Recording · ${formatRecordElapsed(elapsed)}`,
      saved: null,
      error,
    };
  }
  if (phase === 'stopping') {
    return { button: { phase: 'stopping', disabled: true, ariaLabel: 'Stopping recording' }, statusText: 'Saving…', saved: null, error };
  }
  return {
    button: { phase: 'idle', disabled: false, ariaLabel: `Record ${subject} — press to start` },
    statusText: null,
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
// A device holds at most as many tracks as it has inputs.
export const ARM_LIMIT_ERROR = 'Every input on this device already has a track. Remove a track first.';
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

// "Ch 17" / "Ch 17–18": a new track's name, from its 0-based channel token.
export function defaultTrackName(channels: string): string {
  return `${DEFAULT_TRACK_NAME_PREFIX}${channels.split('-').map((c) => Number(c) + 1).join('–')}`;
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

function tracksOnDevice(armed: readonly ArmedRecordInput[], device: string | undefined): number {
  return armed.filter((a) => (a.device ?? '') === (device ?? '')).length;
}

export function armInput(
  armed: readonly ArmedRecordInput[],
  input: ArmedRecordInput,
  deviceInputs: number,
): { ok: true; armed: ArmedRecordInput[] } | { ok: false; error: string } {
  const key = armedKey(input);
  if (armed.some((a) => armedKey(a) === key)) return { ok: true, armed: [...armed] };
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

export function renameArmed(armed: readonly ArmedRecordInput[], key: string, raw: string): ArmedRecordInput[] {
  return armed.map((a) => (armedKey(a) === key ? { ...a, label: trackName(raw, defaultTrackName(a.channels)) } : a));
}

export function disarmInput(armed: readonly ArmedRecordInput[], key: string): ArmedRecordInput[] {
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

export const TAKE_NOT_PLAYABLE_NOTE = 'This take cannot be played back here — open its folder in Finder.';

// Play / Stop for the last finished take. Play always starts from the top, so
// while playing it reads "Play from start". Nothing plays while a take runs.
export function takePlaybackView(input: {
  takePhase: RecordTakePhase;
  playback: TakePlaybackPhase;
  lastTake: RecordTake | null;
}): TakePlaybackView {
  const { lastTake, playback } = input;
  const playing = playback === 'playing';
  const hidden: TakePlaybackView = { visible: false, canPlay: false, playLabel: 'Play take', canStop: false, note: null };
  if (!lastTake) return hidden;
  const idle = input.takePhase === 'idle';
  const playable = lastTake.playable === true;
  const skipped = lastTake.playbackSkipped ?? [];
  let note: string | null = null;
  if (!playable) note = TAKE_NOT_PLAYABLE_NOTE;
  else if (skipped.length > 0) note = `Playback leaves out ${skipped.join(', ')} (different sample rate).`;
  return {
    visible: true,
    canPlay: idle && playable && playback !== 'starting',
    playLabel: playing ? 'Play from start' : 'Play take',
    canStop: idle && playing,
    note,
  };
}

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

export function recordSurfaceStatus(phase: RecordSurfacePhase, armedCount: number, hear: boolean): string {
  switch (phase) {
    case 'monitoring':
      return `Monitoring ${armedCount} input${armedCount === 1 ? '' : 's'} · Hear ${hear ? 'on' : 'off'}`;
    case 'recording':
      return 'Recording — Analyze keeps listening';
    case 'stopping':
      return 'Saving the take…';
    case 'playback':
      return 'Playing the take';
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
