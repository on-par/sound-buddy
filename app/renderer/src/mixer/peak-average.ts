// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { METERS_UNAVAILABLE_LABEL } from './rules';

export const PEAK_AVG_WINDOW_MS = 3_000;
export const PEAK_AVG_MIN_SPAN_MS = 1_000;
export const PEAK_AVG_LABEL = 'Input meter peak-to-average';
export const PEAK_AVG_NOTE = 'Peak over average of input meter frames. Not gain reduction.';
export const PEAK_AVG_COLLECTING = 'Unavailable · collecting meter history';
const DB_PER_AMPLITUDE_DECADE = 20;
const PEAK_AVG_DECIMALS = 0;
const MS_PER_SECOND = 1000;

export interface PeakAvgFrame {
  t: number;
  levels: readonly number[];
}

export type PeakAvgHistory = readonly PeakAvgFrame[];

export const EMPTY_PEAK_AVG: PeakAvgHistory = Object.freeze([]);

export interface PeakAvgFact {
  label: string;
  value: string;
  note: string;
}

function inWindow(frame: PeakAvgFrame, now: number): boolean {
  return now - frame.t < PEAK_AVG_WINDOW_MS;
}

export function appendPeakAvgFrame(history: PeakAvgHistory, levels: readonly number[], now: number): PeakAvgHistory {
  return [...history.filter((f) => inWindow(f, now)), { t: now, levels }];
}

export function peakToAverageDb(history: PeakAvgHistory, channel: number, now: number): number | null {
  const samples = history.flatMap((f) => {
    const level = f.levels[channel - 1];
    return inWindow(f, now) && level !== undefined && Number.isFinite(level) && level >= 0 ? [{ t: f.t, level }] : [];
  });
  if (samples.length === 0) return null;
  if (samples[samples.length - 1].t - samples[0].t < PEAK_AVG_MIN_SPAN_MS) return null;
  const avg = samples.reduce((sum, s) => sum + s.level, 0) / samples.length;
  if (!(avg > 0)) return null;
  const peak = Math.max(...samples.map((s) => s.level));
  return Math.max(0, DB_PER_AMPLITUDE_DECADE * Math.log10(peak / avg));
}

export function peakAvgFact(db: number | null, metersAvailable: boolean): PeakAvgFact {
  const windowSeconds = PEAK_AVG_WINDOW_MS / MS_PER_SECOND;
  const value = !metersAvailable
    ? METERS_UNAVAILABLE_LABEL
    : db === null
      ? PEAK_AVG_COLLECTING
      : `${db.toFixed(PEAK_AVG_DECIMALS)} dB within a ${windowSeconds} s window`;
  return { label: PEAK_AVG_LABEL, value, note: PEAK_AVG_NOTE };
}
