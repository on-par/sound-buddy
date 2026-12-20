// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// L0 CONTRACT STUB (Record tab). Pure track-list rules for the Record tab:
// track tokens, the per row mono/stereo flip, and the rig <-> track mapping
// (devices resolved by name). Lane LC replaces every body test-first; the
// exported names and signatures are the contract other lanes code against.

import type { ArmedRecordInput, RecordRigTrack } from '../../electron/ipc/api';
import type { LiveDevice } from './live-capture-panel';

/** One Record tab track: an armed input plus the device NAME it was added from. */
export interface RecordTrack extends ArmedRecordInput {
  deviceName: string;
}

export type TrackWidth = 'mono' | 'stereo';

export type FlipResult = { ok: true; tracks: RecordTrack[] } | { ok: false; error: string };

export interface ResolvedRigTracks {
  tracks: RecordTrack[];
  // Saved tracks that could not be restored (device missing or channel out of range).
  skipped: number;
  // Device names that were not found, in first seen order.
  missingDevices: string[];
}

/** Whether `token` is a valid mono "N" or adjacent stereo "N-(N+1)" token on a device with `inputs` inputs. */
export function isTrackToken(token: string, inputs: number): boolean {
  void token; void inputs;
  return false;
}

export function trackWidth(channels: string): TrackWidth {
  return channels.includes('-') ? 'stereo' : 'mono';
}

/** Flip the track `key` (armedKey) between mono and stereo per the Record tab flip rules. */
export function flipTrack(tracks: readonly RecordTrack[], key: string, deviceInputs: number): FlipResult {
  void key; void deviceInputs;
  return { ok: true, tracks: [...tracks] };
}

/** Whether the flip control for track `key` is enabled (idle only is the caller's job). */
export function canFlip(tracks: readonly RecordTrack[], key: string, deviceInputs: number): boolean {
  void tracks; void key; void deviceInputs;
  return false;
}

/** The persisted / rig shape: device by name, no index. */
export function toRigTracks(tracks: readonly RecordTrack[]): RecordRigTrack[] {
  return tracks.map((t) => ({ deviceName: t.deviceName, channels: t.channels, label: t.label }));
}

/** The IPC payload shape, exactly { device, channels, label }. */
export function toArmedInputs(tracks: readonly RecordTrack[]): ArmedRecordInput[] {
  return tracks.map((t) => ({ device: t.device, channels: t.channels, label: t.label }));
}

/** Resolve saved tracks onto the devices the Mac can see now, by device name. */
export function resolveRigTracks(saved: readonly RecordRigTrack[], devices: readonly LiveDevice[]): ResolvedRigTracks {
  void saved; void devices;
  return { tracks: [], skipped: 0, missingDevices: [] };
}
