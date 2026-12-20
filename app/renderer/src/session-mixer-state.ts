// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Pure, framework-free edits and view helpers for the Session-tab mixer
// (ADR-0173) over the mirrored SessionMixDto. Every edit returns a new mix
// and leaves its input alone, so the store can diff, persist and hot-swap.
// Range rules mirror packages/shared/src/mix-model.ts (validated again in the
// main process before anything is saved or played).

import type { MixBusDto, MixMainDto, MixSendDto, MixTrackStripDto, SessionMixDto } from '../../electron/ipc/api';
import type { SessionManifest, SessionManifestTrack } from './soundcheck-panel';

export const MIN_GAIN_DB = -144; // the model's silence floor
export const MAX_GAIN_DB = 12;
/** The fader's bottom stop: one step below it is the silence floor. */
export const FADER_FLOOR_DB = -61;
export const SEND_DEFAULT_DB = -12;
const MAIN_ID = 'main';
const PAN_CENTRE_EPSILON = 0.005;
const PERCENT = 100;
const MISSING_SUFFIX = ' (not on this device)';
const DEFAULT_PAIR_CHANNELS = 2;
const METER_FLOOR_DBFS = -60;

type TrackPatch = Partial<Pick<MixTrackStripDto, 'gainDb' | 'pan' | 'mute' | 'solo' | 'destination' | 'directOut'>>;
type BusPatch = Partial<Pick<MixBusDto, 'name' | 'gainDb' | 'mute' | 'output' | 'print'>>;

export function clampGainDb(db: number): number {
  if (Number.isNaN(db)) return MIN_GAIN_DB;
  return Math.min(MAX_GAIN_DB, Math.max(MIN_GAIN_DB, db));
}

export function clampPan(pan: number): number {
  if (Number.isNaN(pan)) return 0;
  return Math.min(1, Math.max(-1, pan));
}

function cleanTrackPatch(patch: TrackPatch): TrackPatch {
  const out: TrackPatch = { ...patch };
  if (out.gainDb !== undefined) out.gainDb = clampGainDb(out.gainDb);
  if (out.pan !== undefined) out.pan = clampPan(out.pan);
  return out;
}

function mapTrack(mix: SessionMixDto, trackId: string, fn: (s: MixTrackStripDto) => MixTrackStripDto): SessionMixDto {
  if (!mix.tracks.some((s) => s.trackId === trackId)) return mix;
  return { ...mix, tracks: mix.tracks.map((s) => (s.trackId === trackId ? fn(s) : s)) };
}

export function updateTrack(mix: SessionMixDto, trackId: string, patch: TrackPatch): SessionMixDto {
  return mapTrack(mix, trackId, (s) => ({ ...s, ...cleanTrackPatch(patch) }));
}

export function addSend(mix: SessionMixDto, trackId: string, busId: string): SessionMixDto {
  const strip = mix.tracks.find((s) => s.trackId === trackId);
  if (!strip || strip.sends.some((x) => x.busId === busId)) return mix;
  return mapTrack(mix, trackId, (s) => ({ ...s, sends: [...s.sends, { busId, levelDb: SEND_DEFAULT_DB, timing: 'post' }] }));
}

export function updateSend(
  mix: SessionMixDto,
  trackId: string,
  busId: string,
  patch: Partial<Pick<MixSendDto, 'levelDb' | 'timing'>>,
): SessionMixDto {
  const clean = { ...patch, ...(patch.levelDb !== undefined ? { levelDb: clampGainDb(patch.levelDb) } : {}) };
  return mapTrack(mix, trackId, (s) => ({ ...s, sends: s.sends.map((x) => (x.busId === busId ? { ...x, ...clean } : x)) }));
}

export function removeSend(mix: SessionMixDto, trackId: string, busId: string): SessionMixDto {
  return mapTrack(mix, trackId, (s) => ({ ...s, sends: s.sends.filter((x) => x.busId !== busId) }));
}

export function addBus(mix: SessionMixDto, kind: MixBusDto['kind']): SessionMixDto {
  const taken = new Set(mix.buses.map((b) => b.id));
  const label = kind === 'group' ? 'Group' : 'Aux';
  let n = mix.buses.filter((b) => b.kind === kind).length + 1;
  while (taken.has(`${kind}-${n}`)) n += 1;
  const bus: MixBusDto = { id: `${kind}-${n}`, name: `${label} ${n}`, kind, gainDb: 0, mute: false, output: 'main', inserts: [], print: false };
  return { ...mix, buses: [...mix.buses, bus] };
}

export function removeBus(mix: SessionMixDto, busId: string): SessionMixDto {
  return {
    ...mix,
    buses: mix.buses.filter((b) => b.id !== busId),
    tracks: mix.tracks.map((s) => ({
      ...s,
      destination: s.destination === busId ? MAIN_ID : s.destination,
      sends: s.sends.filter((x) => x.busId !== busId),
    })),
  };
}

export function updateBus(mix: SessionMixDto, busId: string, patch: BusPatch): SessionMixDto {
  return {
    ...mix,
    buses: mix.buses.map((b) => {
      if (b.id !== busId) return b;
      const next = { ...b, ...patch };
      if (patch.gainDb !== undefined) next.gainDb = clampGainDb(patch.gainDb);
      if (patch.name !== undefined) next.name = patch.name.trim() || b.name;
      return next;
    }),
  };
}

export function updateMain(mix: SessionMixDto, patch: Partial<Pick<MixMainDto, 'gainDb' | 'mute' | 'output'>>): SessionMixDto {
  const next = { ...mix.main, ...patch };
  if (patch.gainDb !== undefined) next.gainDb = clampGainDb(patch.gainDb);
  return { ...mix, main: next };
}

export function anySolo(mix: SessionMixDto): boolean {
  return mix.tracks.some((s) => s.solo);
}

export function formatDb(db: number): string {
  if (db <= MIN_GAIN_DB) return '-∞';
  const fixed = db.toFixed(1);
  return db > 0 ? `+${fixed}` : fixed;
}

export function formatPan(pan: number): string {
  if (Math.abs(pan) < PAN_CENTRE_EPSILON) return 'C';
  return `${pan < 0 ? 'L' : 'R'}${Math.round(Math.abs(pan) * PERCENT)}`;
}

/** Bar height (0…100) for a peak meter: -60 dBFS and below is empty. */
export function meterPercent(peakDbfs: number | undefined): number {
  if (peakDbfs === undefined) return 0;
  const clamped = Math.min(0, Math.max(METER_FLOOR_DBFS, peakDbfs));
  return ((clamped - METER_FLOOR_DBFS) / -METER_FLOOR_DBFS) * PERCENT;
}

/** Range-input value for a gain: the silence floor sits on the bottom stop. */
export function faderValue(db: number): number {
  return Math.max(FADER_FLOOR_DB, db);
}

export function dbFromFader(value: number): number {
  return value <= FADER_FLOOR_DB ? MIN_GAIN_DB : value;
}

/** `<select>` value for an output: "main", "" (off), "N" or "N-M" (0-based). */
export function channelsToValue(channels: 'main' | number[] | null): string {
  if (channels === 'main') return MAIN_ID;
  if (channels === null) return '';
  return channels.join('-');
}

export function valueToChannels(value: string): number[] | null {
  if (!/^\d+(-\d+)?$/.test(value)) return null;
  return value.split('-').map(Number);
}

export interface MixerOption {
  value: string;
  label: string;
}

function channelLabel(channels: number[]): string {
  return channels.map((c) => c + 1).join('-');
}

/** Device output choices: optional Main / Off, then stereo pairs, then mono
 *  channels (1-based labels). A `current` the device lacks is kept and marked
 *  so switching devices never silently rewrites a saved route. */
export function outputOptions(
  deviceChannels: number,
  extra: { main?: boolean; none?: boolean },
  current?: number[] | null,
): MixerOption[] {
  const width = Math.max(deviceChannels || DEFAULT_PAIR_CHANNELS, DEFAULT_PAIR_CHANNELS);
  const options: MixerOption[] = [];
  if (extra.none) options.push({ value: '', label: 'Off' });
  if (extra.main) options.push({ value: MAIN_ID, label: 'Main' });
  for (let c = 0; c + 1 < width; c += 2) options.push({ value: `${c}-${c + 1}`, label: channelLabel([c, c + 1]) });
  for (let c = 0; c < width; c += 1) options.push({ value: String(c), label: channelLabel([c]) });
  if (current && current.length > 0) {
    const value = channelsToValue(current);
    if (!options.some((o) => o.value === value)) options.push({ value, label: channelLabel(current) + MISSING_SUFFIX });
  }
  return options;
}

export function destinationOptions(mix: SessionMixDto): MixerOption[] {
  return [{ value: MAIN_ID, label: 'Main' }, ...mix.buses.filter((b) => b.kind === 'group').map((b) => ({ value: b.id, label: b.name }))];
}

export function sendTargets(mix: SessionMixDto, strip: MixTrackStripDto): MixBusDto[] {
  return mix.buses.filter((b) => b.kind === 'aux' && !strip.sends.some((x) => x.busId === b.id));
}

/** session.json's track id, or stream.py's `t<N>` for manifests without one. */
export function trackIdAt(track: SessionManifestTrack, index: number): string {
  return track.id || `t${index + 1}`;
}

function stemName(file: string | undefined): string {
  const base = (file ?? '').split('/').pop() ?? '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(0, dot) : base;
}

export interface MixerStripView {
  strip: MixTrackStripDto;
  label: string;
  stereo: boolean;
}

export function stripViews(mix: SessionMixDto, manifest: Pick<SessionManifest, 'tracks'>): MixerStripView[] {
  const byId = new Map(manifest.tracks.map((t, i) => [trackIdAt(t, i), t]));
  return mix.tracks.map((strip) => {
    const track = byId.get(strip.trackId);
    const label = (track?.label ?? '').trim() || stemName(track?.file) || strip.trackId;
    return { strip, label, stereo: track?.kind === 'stereo' };
  });
}
