// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Pure rules for the Record tab's "Print processed mix" (ADR-0174): which mix
// the take prints, which buses, where Main plays out, and the IPC options
// start-record-take receives. Off (the default) means `resolvePrint` returns
// null and the take records exactly as before. Dry stems are recorded either
// way; the print is an extra WAV per bus in `<take>/print/`.

import type { RecordPrintOpts } from '../../electron/ipc/api';
import type { RecordTrack } from './record-tracks';
import type { SessionMixDto } from '../../electron/ipc/api';

/** Output pairs offered for Play out: 1–2 … 31–32 (a 32-out card). */
export const PRINT_OUTPUT_PAIR_COUNT = 16;
const MIX_VERSION = 1;
const MAIN_ID = 'main';

export const PRINT_NEEDS_TRACKS_ERROR = 'Add a track to print a processed mix, or turn off Print processed mix.';
export const PRINT_MIXED_DEVICES_ERROR =
  'Print processed mix records tracks from one interface. Remove the tracks on the other interface, or turn off Print processed mix.';

export interface PrintSetup {
  enabled: boolean;
  /** A session's saved mix (load-session-mix), or null for the default mix (every track to Main). */
  mix: SessionMixDto | null;
  /** Where the loaded mix came from (session folder), for display and messages. */
  mixName: string | null;
  /** Bus ids printed besides Main. */
  printBuses: string[];
  /** First 0-based output of the pair Main plays out on, or null = no play out. */
  playOutPair: number | null;
}

export const DEFAULT_PRINT_SETUP: PrintSetup = { enabled: false, mix: null, mixName: null, printBuses: [], playOutPair: null };

/** mix-model.ts defaultSessionMix for `count` tracks t1…tN (stream.py ids). */
export function defaultPrintMix(count: number): SessionMixDto {
  return {
    version: MIX_VERSION,
    tracks: Array.from({ length: count }, (_, i) => ({
      trackId: `t${i + 1}`, gainDb: 0, pan: 0, mute: false, solo: false, destination: MAIN_ID, sends: [], inserts: [], directOut: null,
    })),
    buses: [],
    main: { gainDb: 0, mute: false, output: [0, 1], inserts: [] },
  };
}

/** The mix the take sends: the loaded or default mix with this take's print and play-out choices. */
export function buildPrintMix(setup: PrintSetup, trackCount: number): SessionMixDto {
  const base = setup.mix ?? defaultPrintMix(trackCount);
  return {
    ...base,
    buses: base.buses.map((b) => ({ ...b, print: setup.printBuses.includes(b.id) })),
    main: { ...base.main, output: setup.playOutPair === null ? base.main.output : [setup.playOutPair, setup.playOutPair + 1] },
  };
}

const FIT_ADVICE = 'Pick a mix saved for these tracks, or use the default mix.';

/** Why `mix` cannot print these tracks (stream.py ids t1…tN, in order), or null. */
export function printMixFitError(mix: SessionMixDto, name: string | null, trackCount: number): string | null {
  const n = mix.tracks.length;
  if (n !== trackCount) {
    const strips = `${n} track strip${n === 1 ? '' : 's'}`;
    const armed = `${trackCount} track${trackCount === 1 ? ' is' : 's are'}`;
    return `${name ?? 'The mix'} has ${strips} but ${armed} armed. ${FIT_ADVICE}`;
  }
  const want = Array.from({ length: trackCount }, (_, i) => `t${i + 1}`);
  if (mix.tracks.some((t, i) => t.trackId !== want[i])) {
    return `${name ?? 'The mix'} does not list ${want.join(', ')} in order. ${FIT_ADVICE}`;
  }
  return null;
}

export type PrintResolution = { ok: true; print: RecordPrintOpts } | { ok: false; error: string };

/** The `print` option for start-record-take, an error to show, or null when off. */
export function resolvePrint(setup: PrintSetup, tracks: readonly RecordTrack[]): PrintResolution | null {
  if (!setup.enabled) return null;
  if (tracks.length === 0) return { ok: false, error: PRINT_NEEDS_TRACKS_ERROR };
  if (new Set(tracks.map((t) => t.device)).size > 1) return { ok: false, error: PRINT_MIXED_DEVICES_ERROR };
  const misfit = setup.mix ? printMixFitError(setup.mix, setup.mixName, tracks.length) : null;
  if (misfit) return { ok: false, error: misfit };
  return {
    ok: true,
    print: { deviceName: tracks[0].deviceName, mix: buildPrintMix(setup, tracks.length), playOut: setup.playOutPair !== null },
  };
}

export interface PrintBusChoice {
  id: string;
  name: string;
  checked: boolean;
}

export function printBusChoices(setup: PrintSetup): PrintBusChoice[] {
  return (setup.mix?.buses ?? []).map((b) => ({ id: b.id, name: b.name, checked: setup.printBuses.includes(b.id) }));
}

export function outputPairLabel(first: number): string {
  return `Outputs ${first + 1}–${first + 2}`;
}

export interface PrintStatus {
  phase: 'idle' | 'recording';
  /** Output ids the running take prints ("main", bus ids). */
  prints: string[];
  roundTripMs: number | null;
  inputMs: number | null;
  /** Overloads + render errors + writer dropouts so far. */
  xruns: number;
  warning: string | null;
}

export const IDLE_PRINT_STATUS: PrintStatus = { phase: 'idle', prints: [], roundTripMs: null, inputMs: null, xruns: 0, warning: null };

/** One line under the transport while a print records, or null. */
export function printStatusLine(s: PrintStatus): string | null {
  if (s.phase !== 'recording') return null;
  const parts = [`Printing ${s.prints.map((id) => (id === MAIN_ID ? 'Main' : id)).join(', ')}`];
  if (s.roundTripMs !== null) parts.push(`${s.roundTripMs.toFixed(1)} ms round trip`);
  else if (s.inputMs !== null) parts.push(`${s.inputMs.toFixed(1)} ms input latency`);
  if (s.xruns > 0) parts.push(`${s.xruns} dropout${s.xruns === 1 ? '' : 's'}`);
  if (s.warning) parts.push(s.warning);
  return parts.join(' · ');
}
