// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Pure view model for the vocal EQ coach panel (#1938, #1939), plus the
// reader that picks the listened channel's curve out of the live stores. VocalEqCoach.tsx renders this and nothing else.

import type { FingerprintDrift } from '@sound-buddy/audio-engine/dist/vocal-eq/index.js';
import type { VocalProfileRecord } from '../../../electron/ipc/api';
import type { LiveMeterChannel } from '../live-capture-panel';
import type { CoachPhase } from '../stores/vocalCoachStore';
import { learnProgress } from '../stores/vocalCoachStore';
import { formatHz, moveLines, NOT_ENOUGH_VOICE_COPY, type CoachOutcome, type MoveLine } from './coach';

export const GENERIC_TARGET_LABEL = 'Generic vocal target';
export const RELATIVE_MODE_NOTE =
  'The capture is after the channel EQ and the console EQ is not readable, so add these moves on top of what the channel already has.';
const PERCENT = 100;

export interface CoachViewInput {
  phase: CoachPhase;
  startedAt: number | null;
  outcome: CoachOutcome | null;
  selectedProfileId: string | null;
  captureIsPostEq: boolean;
  saveError: string | null;
  profiles: readonly VocalProfileRecord[];
  now: number;
  /** True when the Mixer's live strip detail has this channel's EQ. */
  hasConsoleEq: boolean;
}

export interface CoachView {
  status: 'idle' | 'learning' | 'notice' | 'result';
  progressPct: number;
  profileOptions: { id: string; label: string }[];
  selectedProfileId: string;
  canDelete: boolean;
  captureIsPostEq: boolean;
  hasConsoleEq: boolean;
  lines: MoveLine[];
  summary: string | null;
  modeNote: string | null;
  driftNote: string | null;
  notice: string | null;
  canSave: boolean;
  saveError: string | null;
}

function gain(db: number): string {
  return `${db < 0 ? '−' : '+'}${Math.abs(db).toFixed(1)} dB`;
}

export function driftNote(drift: FingerprintDrift | null): string | null {
  if (!drift) return null;
  if (!drift.changed) return 'Sounds like the saved profile, so the saved moves still apply.';
  const where = drift.biggest ? `, most at ${formatHz(drift.biggest.freqHz)}, ${gain(drift.biggest.deltaDb)}` : '';
  return `This vocal has changed since the profile was saved (about ${drift.rmsDb.toFixed(1)} dB overall${where}). A different mic, position, or a cold can do this.`;
}

export function coachView(input: CoachViewInput): CoachView {
  const profileOptions = [
    { id: '', label: GENERIC_TARGET_LABEL },
    ...input.profiles.map((p) => ({ id: p.id, label: p.mic ? `${p.name} · ${p.mic}` : p.name })),
  ];
  const view: CoachView = {
    status: 'idle',
    progressPct: Math.round(learnProgress(input, input.now) * PERCENT),
    profileOptions,
    selectedProfileId: input.selectedProfileId ?? '',
    canDelete: input.selectedProfileId !== null,
    captureIsPostEq: input.captureIsPostEq,
    hasConsoleEq: input.hasConsoleEq,
    lines: [],
    summary: null,
    modeNote: null,
    driftNote: null,
    notice: null,
    canSave: false,
    saveError: input.saveError,
  };
  if (input.phase === 'learning') return { ...view, status: 'learning' };
  const out = input.outcome;
  if (!out) return view;
  if (out.kind === 'not-enough-voice') return { ...view, status: 'notice', notice: NOT_ENOUGH_VOICE_COPY };
  const s = out.suggestion;
  return {
    ...view,
    status: 'result',
    lines: moveLines(s),
    summary: s.bands.length === 0
      ? `This vocal is already close to the target (${s.errorBeforeDb.toFixed(1)} dB off). Only the high-pass is suggested.`
      : `${s.errorBeforeDb.toFixed(1)} dB from the target now, about ${s.errorAfterDb.toFixed(1)} dB after these moves.`,
    modeNote: s.mode === 'relative' ? RELATIVE_MODE_NOTE : null,
    driftNote: driftNote(out.drift),
    // A relative result is post-EQ with the console EQ unknown: not the
    // singer's own sound, so it must not become a profile.
    canSave: s.mode === 'absolute',
  };
}

export interface CoachCurveInput {
  source: 'room' | 'board';
  roomChannels: readonly LiveMeterChannel[] | null;
  boardChannel: LiveMeterChannel | null;
}

/** The curve of the channel the Analyze arc is drawing: room input 0, or the board's primary strip. */
export function coachCurve(input: CoachCurveInput): readonly number[] | null {
  const ch = input.source === 'board' ? input.boardChannel : input.roomChannels?.[0] ?? null;
  return ch?.curve ?? null;
}
