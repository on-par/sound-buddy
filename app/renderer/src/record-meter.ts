// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// The Record tab's calibrated meter lane (Pixel's DAW layout, PR #1930): one
// dB to percent mapping drives the ruler ticks, the gridlines, the fill, the
// peak hold tick and the clip flag, so they line up at any window width.
// Linear in dB from METER_MIN_DB to 0 dB. Pure: RecordTrackList.tsx renders
// the scale and patches each frame onto the DOM (ADR-0005).

import type { ArmedLevel } from './stores/recordTakeStore';

export const METER_MIN_DB = -48;
export const METER_MAX_DB = 0;
// The ruler. -24, -12 and 0 dB draw the stronger gridline.
export const METER_TICKS_DB: readonly number[] = [-48, -36, -24, -18, -12, -6, -3, 0];
const METER_MAJOR_TICKS_DB: ReadonlySet<number> = new Set([-24, -12, 0]);
// Labels that give way in a compact window: -3 sits under the 0 dB label there.
const METER_COMPACT_HIDDEN_TICKS_DB: ReadonlySet<number> = new Set([-3]);
// Fill colours, pinned to dB: green below METER_AMBER_DB, amber to METER_RED_DB, red to 0.
export const METER_AMBER_DB = -12;
export const METER_RED_DB = -3;
// The PEAK readout turns amber above this.
export const METER_HOT_READOUT_DB = -6;
// A peak under this reads as silence (minus infinity).
export const METER_SILENT_DB = -90;
// How long the peak tick and the clip flag hold before they follow the input.
export const PEAK_HOLD_MS = 1500;

const PERCENT = 100;
const READOUT_DECIMALS = 1;
// Meter styles carry two decimals (a hundredth of a percent is under a pixel
// on any meter), so the style string reads back as written and a frame that
// did not move skips its write (record-meter-dom.ts).
const CSS_PERCENT_DECIMALS = 2;
const MINUS = '−';

// Readout copy. The minus sign is U+2212, not a hyphen.
export const CLIP_READOUT = 'CLIP';
export const SILENT_READOUT = `${MINUS}inf`;
export const DB_UNIT = 'dB';

/** Position on the meter, 0 to 100, linear in dB. Silence and levels under the scale sit at 0. */
export function dbToPercent(db: number): number {
  if (!Number.isFinite(db) && db !== Number.POSITIVE_INFINITY) return 0;
  const clamped = Math.min(METER_MAX_DB, Math.max(METER_MIN_DB, db));
  return ((clamped - METER_MIN_DB) / (METER_MAX_DB - METER_MIN_DB)) * PERCENT;
}

/** A dB value for display: a true minus sign for negatives, never a hyphen. */
export function dbLabel(db: number): string {
  return db < 0 ? `${MINUS}${Math.abs(db)}` : String(db);
}

export type TickAlign = 'start' | 'center' | 'end';

export interface ScaleTick {
  db: number;
  percent: number;
  label: string;
  align: TickAlign;
  major: boolean;
  compactHidden: boolean;
}

/** The ruler: first label left aligned to its line, 0 dB right aligned and carrying the unit. */
export function scaleTicks(): ScaleTick[] {
  const last = METER_TICKS_DB.length - 1;
  return METER_TICKS_DB.map((db, i) => {
    let align: TickAlign = 'center';
    if (i === 0) align = 'start';
    else if (i === last) align = 'end';
    return {
      db,
      percent: dbToPercent(db),
      label: i === last ? `${dbLabel(db)} ${DB_UNIT}` : dbLabel(db),
      align,
      major: METER_MAJOR_TICKS_DB.has(db),
      compactHidden: METER_COMPACT_HIDDEN_TICKS_DB.has(db),
    };
  });
}

/** Where the fill gradient turns amber and red, as CSS percentages of the meter. */
export function meterGradientStops(): { amber: string; red: string } {
  return { amber: `${dbToPercent(METER_AMBER_DB)}%`, red: `${dbToPercent(METER_RED_DB)}%` };
}

/** A meter position as a CSS percentage, at most two decimals. */
export function cssPercent(percent: number): string {
  return `${Number(percent.toFixed(CSS_PERCENT_DECIMALS))}%`;
}

/** The fill's width, and a gradient sized to the whole meter so each colour stays on its dB. */
export function meterFillStyle(percent: number): { width: string; backgroundSize: string } {
  const size = percent > 0 ? (PERCENT * PERCENT) / percent : PERCENT;
  return { width: cssPercent(percent), backgroundSize: `${cssPercent(size)} 100%` };
}

export type ReadoutState = 'normal' | 'hot' | 'clip' | 'inf';

export interface PeakReadout {
  text: string;
  state: ReadoutState;
}

/** The PEAK column: the held peak in dB, CLIP at or over 0 dB, minus infinity for silence. */
export function peakReadout(peakDb: number | null, clipping: boolean): PeakReadout {
  if (clipping || (peakDb !== null && peakDb >= METER_MAX_DB)) return { text: CLIP_READOUT, state: 'clip' };
  if (peakDb === null || !Number.isFinite(peakDb) || peakDb < METER_SILENT_DB) return { text: SILENT_READOUT, state: 'inf' };
  const rounded = Number(peakDb.toFixed(READOUT_DECIMALS));
  // -0.04 rounds to -0.0: show 0.0, never a signed zero.
  const text = rounded < 0 ? `${MINUS}${Math.abs(rounded).toFixed(READOUT_DECIMALS)}` : Math.abs(rounded).toFixed(READOUT_DECIMALS);
  return { text, state: peakDb > METER_HOT_READOUT_DB ? 'hot' : 'normal' };
}

/** The held peak and when it (and the last clip) happened. */
export interface PeakHold {
  db: number;
  at: number;
  clipAt: number | null;
}

export interface MeterFrame {
  // Fill width (RMS), 0 to 100.
  fill: number;
  // Peak hold tick position, 0 to 100; null when there is nothing to hold.
  peak: number | null;
  // The red clip flag at the right end of the meter.
  clip: boolean;
  readout: PeakReadout;
  hold: PeakHold | null;
}

function isAudible(db: number): boolean {
  return Number.isFinite(db) && db >= METER_SILENT_DB;
}

/** One meter tick: fill to the RMS, hold the peak for PEAK_HOLD_MS, latch a clip for as long. */
export function meterFrame(level: ArmedLevel | undefined, prev: PeakHold | null, nowMs: number): MeterFrame {
  if (!level) return { fill: 0, peak: null, clip: false, readout: peakReadout(null, false), hold: null };
  // The clip latch runs on its own clock: an older peak hold running out
  // never cuts the flag short.
  const clippedNow = level.clipping || level.peak >= METER_MAX_DB;
  const lastClipAt = clippedNow ? nowMs : (prev?.clipAt ?? null);
  const clip = lastClipAt !== null && nowMs - lastClipAt <= PEAK_HOLD_MS;
  const clipAt = clip ? lastClipAt : null;
  const live = prev !== null && isAudible(prev.db) && nowMs - prev.at <= PEAK_HOLD_MS;
  let peak: { db: number; at: number } | null = live ? { db: prev.db, at: prev.at } : null;
  if (isAudible(level.peak) && (peak === null || level.peak >= peak.db)) peak = { db: level.peak, at: nowMs };
  let hold: PeakHold | null = null;
  if (peak !== null) hold = { ...peak, clipAt };
  // No peak to hold, but the clip flag is still latched: keep the clip time.
  else if (clipAt !== null) hold = { db: Number.NEGATIVE_INFINITY, at: nowMs, clipAt };
  const heldDb = peak === null ? null : peak.db;
  return {
    fill: dbToPercent(level.rms),
    peak: heldDb === null ? null : dbToPercent(heldDb),
    clip,
    readout: peakReadout(heldDb, clip),
    hold,
  };
}
