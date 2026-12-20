// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Manual EQ-change usage signal (v0.9.18): turns the console's slow-tier PEQ
// readback (console-strip-detail.ts) into `eq_change` {band, source:'manual'}
// usage signals. Read-only by construction — it only diffs what the poll
// already read; it never writes to the console. Pure: the caller owns the
// tracker state and the clock, and records the returned bands.
//
// Only the band name leaves this module: no channel index, channel name,
// frequency, or gain value is ever part of the signal.

import type { ConsoleEqDto, ConsoleStripDetailDto } from './api';
import type { UsageSignalBand } from '../telemetry';

// Band edges (Hz), the same seven-band split the analysis engine uses
// (packages/audio-engine/src/bands.ts BAND_METADATA): [lo, hi). Anything at
// or above the last edge is brilliance.
const BAND_EDGES: ReadonlyArray<{ band: UsageSignalBand; hi: number }> = [
  { band: 'sub_bass', hi: 60 },
  { band: 'bass', hi: 250 },
  { band: 'low_mid', hi: 500 },
  { band: 'mid', hi: 2000 },
  { band: 'high_mid', hi: 4000 },
  { band: 'presence', hi: 6000 },
];
// A PEQ gain move smaller than this (dB) is readback jitter or a nudge too
// small to matter, not an EQ change.
export const MANUAL_EQ_MIN_CHANGE_DB = 0.5;
// At most one manual eq_change per band per this long (ms) — a knob sweep
// over several polls is one change, and the signal volume stays bounded.
export const MANUAL_EQ_BAND_COOLDOWN_MS = 60_000;
const HZ_PER_KHZ = 1000;
const KHZ_FREQ_PATTERN = /^(\d+)k(\d*)$/;
const HZ_FREQ_PATTERN = /^\d+(\.\d+)?$/;

/** Parses an X32/M32 PEQ frequency label ("178", "1k09", "12k5") to Hz. */
export function parseConsoleFreq(label: string): number | null {
  const khz = KHZ_FREQ_PATTERN.exec(label);
  if (khz) return Number(`${khz[1]}.${khz[2] || '0'}`) * HZ_PER_KHZ;
  return HZ_FREQ_PATTERN.test(label) ? Number(label) : null;
}

/** The analysis band a frequency falls in, or null for a non-positive/NaN input. */
export function bandForFrequency(hz: number): UsageSignalBand | null {
  if (!(hz > 0)) return null;
  const edge = BAND_EDGES.find((e) => hz < e.hi);
  return edge ? edge.band : 'brilliance';
}

export interface ManualEqTracker {
  /** Last PEQ reading per strip index. */
  lastEq: Map<number, ConsoleEqDto>;
  /** When each band last produced a signal (ms). */
  lastSignalAt: Map<UsageSignalBand, number>;
}

export function createManualEqTracker(): ManualEqTracker {
  return { lastEq: new Map(), lastSignalAt: new Map() };
}

function changedBands(prev: ConsoleEqDto, next: ConsoleEqDto): UsageSignalBand[] {
  const bands: UsageSignalBand[] = [];
  const count = Math.min(prev.bands.length, next.bands.length);
  for (let i = 0; i < count; i++) {
    if (Math.abs(next.bands[i].gain - prev.bands[i].gain) < MANUAL_EQ_MIN_CHANGE_DB) continue;
    const hz = parseConsoleFreq(next.bands[i].freq);
    const band = hz === null ? null : bandForFrequency(hz);
    if (band) bands.push(band);
  }
  return bands;
}

/**
 * Folds one slow-tier snapshot into the tracker. Returns the next tracker and
 * the distinct bands whose PEQ gain moved by at least MANUAL_EQ_MIN_CHANGE_DB
 * on any strip since that strip's previous reading, minus bands still inside
 * their MANUAL_EQ_BAND_COOLDOWN_MS. A strip's first reading only seeds the
 * tracker — connecting to a desk is not an EQ change. Never mutates `state`.
 */
export function advanceManualEqTracker(
  state: ManualEqTracker,
  stripDetail: ConsoleStripDetailDto[],
  now: number
): { state: ManualEqTracker; bands: UsageSignalBand[] } {
  const lastEq = new Map(state.lastEq);
  const lastSignalAt = new Map(state.lastSignalAt);
  const bands: UsageSignalBand[] = [];
  for (const strip of stripDetail) {
    const eq = strip.eq?.value;
    if (!eq) continue;
    const prev = lastEq.get(strip.index);
    lastEq.set(strip.index, eq);
    if (!prev) continue;
    for (const band of changedBands(prev, eq)) {
      if (bands.includes(band)) continue;
      const last = lastSignalAt.get(band);
      if (last !== undefined && now - last < MANUAL_EQ_BAND_COOLDOWN_MS) continue;
      lastSignalAt.set(band, now);
      bands.push(band);
    }
  }
  return { state: { lastEq, lastSignalAt }, bands };
}
