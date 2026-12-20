// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Vocal EQ coach (#1938, #1939): the renderer side of the deterministic vocal
// auto-EQ. Turns a run of live 48-point RTA frames into a rounded EQ
// suggestion, optionally against a saved singer profile, and formats it as
// console moves. Pure — the store owns the frame buffer and timing.

import { GRID_FREQS } from '@sound-buddy/audio-engine/dist/profiles/index.js';
import {
  accumulateLtas,
  buildFingerprint,
  eqCurveDb,
  fingerprintDrift,
  fingerprintTarget,
  persistentPeaks,
  roundSuggestion,
  solveVocalEq,
  vocalTarget,
  type ChannelEq,
  type EqBand,
  type EqBandType,
  type FingerprintDrift,
  type HighPass,
  type HpfSlope,
  type PersistentPeak,
  type SuggestedBand,
  type VocalEqSuggestion,
  type VocalFingerprint,
} from '@sound-buddy/audio-engine/dist/vocal-eq/index.js';
import type { ConsoleStripDetailDto, VocalProfileRecord } from '../../../electron/ipc/api';
import { parseConsoleFreq } from '../../../electron/ipc/console-eq-signals';

/** How long one Learn pass listens. */
export const LEARN_DURATION_MS = 20_000;
/** Voiced frames needed for a trustworthy average (~2 s of singing at the 10 Hz meter rate). */
export const MIN_VOICED_FRAMES = 20;
/** Upper bound on buffered frames, so a stalled timer can never grow memory without limit. */
export const MAX_LEARN_FRAMES = 1200;

export const NOT_ENOUGH_VOICE_COPY =
  'Not enough singing was heard on this channel. Ask the vocalist to sing a full verse into the mic, then press Learn again.';

export interface CoachInputs {
  profile: VocalProfileRecord | null;
  currentEq: ChannelEq | null;
  captureIsPostEq: boolean;
}

export interface CoachOutcomeOk {
  kind: 'ok';
  suggestion: VocalEqSuggestion;
  /** The singer's pre-EQ spectrum (dB) — what a saved profile stores. */
  rawDb: number[];
  peaks: PersistentPeak[];
  voicedShare: number;
  /** Change from the saved profile's sound, when one was selected. */
  drift: FingerprintDrift | null;
}

export type CoachOutcome =
  | CoachOutcomeOk
  | { kind: 'not-enough-voice'; voicedFrames: number; totalFrames: number };

export function analyzeVocal(frames: readonly (readonly number[])[], inputs: CoachInputs): CoachOutcome {
  const ltas = accumulateLtas(GRID_FREQS, frames);
  if (ltas.db === null || ltas.voicedFrames < MIN_VOICED_FRAMES) {
    return { kind: 'not-enough-voice', voicedFrames: ltas.voicedFrames, totalFrames: ltas.totalFrames };
  }
  const peaks = persistentPeaks(GRID_FREQS, frames);
  const backOut = inputs.captureIsPostEq && inputs.currentEq !== null;
  const eq = backOut ? eqCurveDb(inputs.currentEq!, GRID_FREQS) : GRID_FREQS.map(() => 0);
  const rawDb = ltas.db.map((v, i) => v - eq[i]);

  const profile = inputs.profile as VocalFingerprint | null;
  const suggestion = solveVocalEq({
    freqs: GRID_FREQS,
    ltasDb: ltas.db,
    target: profile ? fingerprintTarget(profile) : vocalTarget(),
    currentEq: inputs.currentEq ?? undefined,
    captureIsPostEq: inputs.captureIsPostEq,
    persistentPeaks: peaks,
    lowFundamentalHz: profile?.lowFundamentalHz,
    seedBands: profile?.approvedEq?.bands,
  });
  return {
    kind: 'ok',
    suggestion: { ...suggestion, bands: suggestion.bands.map(roundSuggestion) },
    rawDb,
    peaks,
    voicedShare: ltas.voicedFrames / ltas.totalFrames,
    drift: profile ? fingerprintDrift(profile, GRID_FREQS, rawDb) : null,
  };
}

export interface ProfileLabels {
  id: string;
  name: string;
  mic: string;
  now: string;
}

/** A saved singer profile from a Learn result: this sound plus these moves. */
export function profileFromOutcome(outcome: CoachOutcomeOk, labels: ProfileLabels): VocalProfileRecord {
  const bands: EqBand[] = outcome.suggestion.bands.map(({ type, freqHz, gainDb, q }) => ({ type, freqHz, gainDb, q }));
  return buildFingerprint({
    id: labels.id,
    name: labels.name,
    mic: labels.mic,
    createdAt: labels.now,
    freqs: GRID_FREQS,
    rawDb: outcome.rawDb,
    approvedEq: { hpf: outcome.suggestion.hpf, bands },
    lowFundamentalHz: outcome.suggestion.lowFundamentalHz,
    persistentPeaks: outcome.peaks,
  });
}

const CONSOLE_BAND_TYPES: Readonly<Record<string, EqBandType>> = {
  LCut: 'lowCut',
  LShv: 'lowShelf',
  PEQ: 'peq',
  VEQ: 'veq',
  HShv: 'highShelf',
  HCut: 'highCut',
};
const HPF_SLOPES: readonly number[] = [12, 18, 24];

/** The console channel's EQ (from the Mixer's live strip detail) as solver input. */
export function consoleEqToChannelEq(detail: ConsoleStripDetailDto | undefined): ChannelEq | null {
  const eq = detail?.eq?.value;
  if (!eq) return null;
  const pre = detail?.preamp?.value.hpf;
  const hpf: HighPass | null = pre && pre.on && HPF_SLOPES.includes(pre.slope)
    ? { freqHz: pre.freq, slope: pre.slope as HpfSlope }
    : null;
  if (!eq.on) return { hpf, bands: [] };
  const bands: EqBand[] = [];
  for (const b of eq.bands) {
    const type = CONSOLE_BAND_TYPES[b.type];
    const freqHz = parseConsoleFreq(b.freq);
    if (type && freqHz !== null) bands.push({ type, freqHz, gainDb: b.gain, q: b.q });
  }
  return { hpf, bands };
}

/** The console EQ of the strip whose index matches the listened channel, if the Mixer has read it. */
export function coachConsoleEq(details: readonly ConsoleStripDetailDto[], channelIndex: number): ChannelEq | null {
  return consoleEqToChannelEq(details.find((d) => d.index === channelIndex));
}

const HZ_PER_KHZ = 1000;
const TEN_KHZ = 10_000;

export function formatHz(hz: number): string {
  if (hz < HZ_PER_KHZ) return `${Math.round(hz)} Hz`;
  return `${(hz / HZ_PER_KHZ).toFixed(hz < TEN_KHZ ? 2 : 1)} kHz`;
}

function formatGain(db: number): string {
  return `${db < 0 ? '−' : '+'}${Math.abs(db).toFixed(1)} dB`;
}

const REASON_COPY: Readonly<Record<SuggestedBand['reason'], string>> = {
  resonance: 'Resonance that stays put from phrase to phrase (mic, proximity, or room).',
  'over-target': 'Above the target here.',
  'under-target': 'Below the target here.',
  saved: 'From the saved singer profile.',
};

export const HPF_WHY = 'Clears rumble and handling noise below the lowest sung note.';

export interface MoveLine {
  label: string;
  value: string;
  why: string;
}

export function moveLines(s: Pick<VocalEqSuggestion, 'hpf' | 'bands'>): MoveLine[] {
  return [
    { label: 'High-pass', value: `${formatHz(s.hpf.freqHz)} · ${s.hpf.slope} dB/oct`, why: HPF_WHY },
    ...s.bands.map((b, i) => ({
      label: `Band ${i + 1}`,
      value: `${formatHz(b.freqHz)} · ${formatGain(b.gainDb)} · Q ${b.q.toFixed(1)}`,
      why: REASON_COPY[b.reason],
    })),
  ];
}
