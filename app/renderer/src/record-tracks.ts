// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Pure track-list rules for the Record tab: track tokens, the free mono
// inputs the add picker offers, the per row mono/stereo flip, and the
// rig <-> track mapping (devices resolved by NAME, since indexes shift on
// replug). One input channel belongs to at most one track per device.
// recordTakeStore.ts owns the state; this module only computes.

import type { ArmedRecordInput, RecordRigTrack } from '../../electron/ipc/api';
import type { LiveDevice } from './live-capture-panel';
import {
  armDeviceOptions,
  armInput,
  armedKey,
  defaultTrackName,
  tokenChannels,
  trackName,
  ARM_INPUT_MISSING_ERROR,
  type ChannelOption,
} from './record-take';
import { secondaryDeviceLabel } from './measurement-device-state';

/** One Record tab track: an armed input plus the device NAME it was added from. */
export interface RecordTrack extends ArmedRecordInput {
  deviceName: string;
}

export type TrackWidth = 'mono' | 'stereo';

export type FlipResult = { ok: true; tracks: RecordTrack[] } | { ok: false; error: string };

export interface ResolvedRigTracks {
  tracks: RecordTrack[];
  // Saved tracks that could not be restored (device missing, channel out of
  // range, or overlapping a track already restored).
  skipped: number;
  // Device names that were not found, in first seen order.
  missingDevices: string[];
  // Devices that were found but have fewer inputs than a saved track needs.
  shortDevices: string[];
}

// Flip refusals. The stereo block names the blocking track's first channel.
export const FLIP_LAST_INPUT_ERROR = 'Stereo pairs this input with the next one, and this is the last input. Use a lower input for stereo.';
export const FLIP_TRACK_GONE_ERROR = 'Pick a track in the list, then try again.';
export const FLIP_DEVICE_GONE_ERROR = 'Reconnect the interface, then set this track to stereo.';

// Inputs on a track's device when it is gone (unplugged): none, so a flip to
// stereo is refused with the reconnect step while a flip to mono still works.
export const DEVICE_GONE_INPUTS = 0;

export function flipStereoBlockedError(blockingChannels: string): string {
  return `${defaultTrackName(String(tokenChannels(blockingChannels)[0]))} is part of a stereo track. Set that track to mono first.`;
}

// A canonical non negative integer: "0", "17", never "01" or "-1".
const CHANNEL_INDEX = /^(0|[1-9]\d*)$/;
const STEREO_WIDTH = 2;

/** Whether `token` is a valid mono "N" or adjacent stereo "N-(N+1)" token on a device with `inputs` inputs. */
export function isTrackToken(token: string, inputs: number): boolean {
  const parts = token.split('-');
  if (parts.length > STEREO_WIDTH || !parts.every((p) => CHANNEL_INDEX.test(p))) return false;
  const channels = parts.map(Number);
  if (channels.length === STEREO_WIDTH && channels[1] !== channels[0] + 1) return false;
  return channels[channels.length - 1] < inputs;
}

export function trackWidth(channels: string): TrackWidth {
  return channels.includes('-') ? 'stereo' : 'mono';
}

function onDevice(t: ArmedRecordInput, device: string | undefined): boolean {
  return (t.device ?? '') === (device ?? '');
}

// A name the user never typed follows the track's channels; a typed one stays.
function carriedName(t: RecordTrack, nextChannels: string): string {
  return t.label === defaultTrackName(t.channels) ? defaultTrackName(nextChannels) : t.label;
}

/** Flip the track `key` (armedKey) between mono and stereo per the Record tab flip rules. */
export function flipTrack(tracks: readonly RecordTrack[], key: string, deviceInputs: number): FlipResult {
  const index = tracks.findIndex((t) => armedKey(t) === key);
  if (index < 0) return { ok: false, error: FLIP_TRACK_GONE_ERROR };
  const t = tracks[index];
  const [left] = tokenChannels(t.channels);

  if (trackWidth(t.channels) === 'stereo') {
    // To mono: the same track keeps its row and name on the left input; the
    // right input is dropped from it and becomes free. No track is added.
    const leftToken = String(left);
    return { ok: true, tracks: tracks.map((o) => (o === t ? { ...t, channels: leftToken, label: carriedName(t, leftToken) } : o)) };
  }

  if (deviceInputs === DEVICE_GONE_INPUTS) return { ok: false, error: FLIP_DEVICE_GONE_ERROR };
  const pair = `${left}-${left + 1}`;
  if (!isTrackToken(pair, deviceInputs)) return { ok: false, error: FLIP_LAST_INPUT_ERROR };
  const owner = tracks.find((o) => o !== t && onDevice(o, t.device) && tokenChannels(o.channels).includes(left + 1));
  if (owner && trackWidth(owner.channels) === 'stereo') {
    return { ok: false, error: flipStereoBlockedError(owner.channels) };
  }
  // Merge: a mono track on the next input is absorbed into the flipped one.
  const flipped: RecordTrack = { ...t, channels: pair, label: carriedName(t, pair) };
  return { ok: true, tracks: tracks.filter((o) => o !== owner).map((o) => (o === t ? flipped : o)) };
}

/** Why the flip control for track `key` is disabled, or null when it can flip. */
export function flipBlocker(tracks: readonly RecordTrack[], key: string, deviceInputs: number): string | null {
  const result = flipTrack(tracks, key, deviceInputs);
  return result.ok ? null : result.error;
}

/** Whether the flip control for track `key` is enabled (idle only is the caller's job). */
export function canFlip(tracks: readonly RecordTrack[], key: string, deviceInputs: number): boolean {
  return flipBlocker(tracks, key, deviceInputs) === null;
}

/**
 * The inputs a track's device has now (`device` is its index as a string):
 * the system default input ('') records mono; a device that is gone has
 * DEVICE_GONE_INPUTS. The row and the store read the same count, so the row
 * never offers a flip the store refuses.
 */
export function trackDeviceInputs(devices: readonly LiveDevice[], device: string | undefined): number {
  const id = device ?? '';
  if (id === '') return SYSTEM_DEFAULT_INPUTS;
  return devices.find((d) => String(d.index) === id)?.channels ?? DEVICE_GONE_INPUTS;
}

/** The persisted / rig shape: device by name, no index. */
export function toRigTracks(tracks: readonly RecordTrack[]): RecordRigTrack[] {
  return tracks.map((t) => ({ deviceName: t.deviceName, channels: t.channels, label: t.label }));
}

/** The IPC payload shape, exactly { device, channels, label }. */
export function toArmedInputs(tracks: readonly RecordTrack[]): ArmedRecordInput[] {
  return tracks.map((t) => ({ device: t.device, channels: t.channels, label: t.label }));
}

// ─── Adding tracks ──────────────────────────────────────────────────────────

/** The 0-based inputs on `device` that no track uses, in order. */
export function freeMonoInputs(tracks: readonly RecordTrack[], device: string, inputs: number): number[] {
  const used = new Set(tracks.filter((t) => onDevice(t, device)).flatMap((t) => tokenChannels(t.channels)));
  const free: number[] = [];
  for (let i = 0; i < inputs; i++) if (!used.has(i)) free.push(i);
  return free;
}

export type AddTrackResult = { ok: true; tracks: RecordTrack[] } | { ok: false; error: string };

/** Add one track with its default name; refuses an input the device lacks or one a track already uses. */
export function addTrack(
  tracks: readonly RecordTrack[],
  input: { device: string; deviceName: string; channels: string },
  deviceInputs: number,
): AddTrackResult {
  if (!isTrackToken(input.channels, deviceInputs)) return { ok: false, error: ARM_INPUT_MISSING_ERROR };
  const result = armInput(tracks, { ...input, label: defaultTrackName(input.channels) }, deviceInputs);
  return result.ok ? { ok: true, tracks: result.armed } : result;
}

/** "Add all inputs": one mono track per free input on the device, after the existing tracks. */
export function addAllTracks(tracks: readonly RecordTrack[], device: string, deviceName: string, inputs: number): RecordTrack[] {
  const added = freeMonoInputs(tracks, device, inputs).map((i): RecordTrack => {
    const channels = String(i);
    return { device, deviceName, channels, label: defaultTrackName(channels) };
  });
  return [...tracks, ...added];
}

export interface AddTrackPicker {
  deviceOptions: ChannelOption[];
  device: string;
  deviceName: string;
  inputs: number;
  // Free mono inputs only: stereo is made on the row with the flip.
  channelOptions: ChannelOption[];
  channels: string;
}

/** The Record tab's add picker: a device with inputs and one of its free mono inputs. */
// The Mac's own mic: "MacBook Pro Microphone" / "MacBook Air Microphone" on
// current macOS, "Built-in Microphone" on older releases.
const BUILT_IN_MIC = /^(MacBook\b.*Microphone|Built-in Microphone)$/i;

/** Picker order: the last used device (newest track's), then the built in mic, then the rest as listed. */
export function orderAddDevices(devices: readonly LiveDevice[], tracks: readonly RecordTrack[]): LiveDevice[] {
  const lastUsed = tracks.length ? tracks[tracks.length - 1].device : null;
  const rank = (d: LiveDevice): number => {
    if (String(d.index) === lastUsed) return 0;
    return BUILT_IN_MIC.test(d.name) ? 1 : 2;
  };
  // Array.prototype.sort is stable, so equal ranks keep the listed order.
  return [...devices].sort((a, b) => rank(a) - rank(b));
}

export function addTrackPicker(
  devices: readonly LiveDevice[],
  tracks: readonly RecordTrack[],
  deviceChoice: string,
  channelChoice: string | null,
): AddTrackPicker {
  const deviceOptions = armDeviceOptions(orderAddDevices(devices, tracks));
  const device = deviceOptions.find((o) => o.value === deviceChoice)?.value ?? deviceOptions[0]?.value ?? '';
  const dev = devices.find((d) => String(d.index) === device);
  if (!dev) return { deviceOptions, device: '', deviceName: '', inputs: 0, channelOptions: [], channels: '' };
  const channelOptions = freeMonoInputs(tracks, device, dev.channels).map((i) => ({
    value: String(i),
    label: defaultTrackName(String(i)),
  }));
  const channels = channelOptions.find((o) => o.value === channelChoice)?.value ?? channelOptions[0]?.value ?? '';
  return { deviceOptions, device, deviceName: dev.name, inputs: dev.channels, channelOptions, channels };
}

// ─── Rigs and the persisted track list ──────────────────────────────────────

// The system default input ('' name) records mono; its real width is unknown
// until stream.py opens it.
const SYSTEM_DEFAULT_INPUTS = 1;

function pushOnce(list: string[], name: string): void {
  if (!list.includes(name)) list.push(name);
}

// The device a saved track names, as it is connected now.
function connectedDevice(devices: readonly LiveDevice[], deviceName: string): { device: string; inputs: number } | null {
  if (deviceName === '') return { device: '', inputs: SYSTEM_DEFAULT_INPUTS };
  const d = devices.find((x) => x.name === deviceName && x.channels > 0);
  return d ? { device: String(d.index), inputs: d.channels } : null;
}

/** Resolve saved tracks onto the devices the Mac can see now, by device name. */
export function resolveRigTracks(saved: readonly RecordRigTrack[], devices: readonly LiveDevice[]): ResolvedRigTracks {
  const result: ResolvedRigTracks = { tracks: [], skipped: 0, missingDevices: [], shortDevices: [] };
  for (const s of saved) {
    const dev = connectedDevice(devices, s.deviceName);
    if (!dev) {
      result.skipped++;
      pushOnce(result.missingDevices, s.deviceName);
      continue;
    }
    if (!isTrackToken(s.channels, dev.inputs)) {
      result.skipped++;
      pushOnce(result.shortDevices, s.deviceName);
      continue;
    }
    const label = trackName(s.label, defaultTrackName(s.channels));
    const added = armInput(result.tracks, { device: dev.device, deviceName: s.deviceName, channels: s.channels, label }, dev.inputs);
    // A saved track that shares an input with one already restored (a hand
    // edited settings file) is skipped, keeping one input per track.
    if (!added.ok || added.armed.length === result.tracks.length) {
      result.skipped++;
      continue;
    }
    result.tracks = added.armed;
  }
  return result;
}

export type RestoreKind = 'recall' | 'restore';

const RESTORE_WORDS: Record<RestoreKind, { done: string; verb: string }> = {
  recall: { done: 'Recalled', verb: 'recall' },
  restore: { done: 'Restored', verb: 'restore' },
};

function nameList(names: readonly string[]): string {
  const shown = names.map((n) => secondaryDeviceLabel(n));
  if (shown.length <= 1) return shown.join('');
  return `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}`;
}

/**
 * The notice after a rig recall or launch restore that skipped tracks, e.g.
 * "Recalled 24 of 32 tracks. Connect Dante Virtual Soundcard to recall the
 * rest." Null when every saved track came back.
 */
export function restoreNotice(result: ResolvedRigTracks, total: number, kind: RestoreKind): string | null {
  if (result.skipped === 0) return null;
  const words = RESTORE_WORDS[kind];
  const counted = `${words.done} ${result.tracks.length} of ${total} track${total === 1 ? '' : 's'}.`;
  const fixes: string[] = [];
  if (result.missingDevices.length > 0) fixes.push(`connect ${nameList(result.missingDevices)}`);
  if (result.shortDevices.length > 0) fixes.push(`set ${nameList(result.shortDevices)} to more inputs`);
  if (fixes.length === 0) return counted;
  const fix = fixes.join(' and ');
  return `${counted} ${fix.charAt(0).toUpperCase()}${fix.slice(1)} to ${words.verb} the rest.`;
}
