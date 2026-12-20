// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect } from 'vitest';
import { GRID_FREQS } from '@sound-buddy/audio-engine/dist/profiles/index.js';
import type { LiveMeterChannel } from '../live-capture-panel';
import type { VocalProfileRecord } from '../../../electron/ipc/api';
import type { CoachOutcome } from './coach';
import {
  coachView,
  coachCurve,
  GENERIC_TARGET_LABEL,
  RELATIVE_MODE_NOTE,
  driftNote,
  type CoachViewInput,
} from './coach-view';

const profile: VocalProfileRecord = {
  version: 1, id: 'vp-1', name: 'Sarah', mic: 'SM58', createdAt: '', freqs: [...GRID_FREQS],
  rawDb: GRID_FREQS.map(() => 0), approvedEq: null, lowFundamentalHz: 180, persistentPeaks: [],
};
const noMic: VocalProfileRecord = { ...profile, id: 'vp-2', name: 'Ben', mic: '' };

const okOutcome = (over: Partial<Extract<CoachOutcome, { kind: 'ok' }>> = {}): CoachOutcome => ({
  kind: 'ok',
  suggestion: {
    mode: 'absolute',
    hpf: { freqHz: 95, slope: 18 },
    bands: [{ type: 'peq', freqHz: 3140, gainDb: -3.5, q: 2, reason: 'resonance' }],
    lowFundamentalHz: 120,
    errorBeforeDb: 4.24,
    errorAfterDb: 1.31,
    deviationDb: [],
    predictedDeviationDb: [],
  },
  rawDb: [],
  peaks: [],
  voicedShare: 0.8,
  drift: null,
  ...over,
});

const base: CoachViewInput = {
  phase: 'idle', startedAt: null, outcome: null, selectedProfileId: null, captureIsPostEq: false, saveError: null,
  profiles: [profile, noMic], now: 0, hasConsoleEq: false,
};

describe('coachView', () => {
  it('idle: lists the generic target and every saved profile', () => {
    const v = coachView(base);
    expect(v.status).toBe('idle');
    expect(v.profileOptions).toEqual([
      { id: '', label: GENERIC_TARGET_LABEL },
      { id: 'vp-1', label: 'Sarah · SM58' },
      { id: 'vp-2', label: 'Ben' },
    ]);
    expect(v.lines).toEqual([]);
    expect(v.canSave).toBe(false);
    expect(v.selectedProfileId).toBe('');
  });

  it('learning: shows progress as a whole percent', () => {
    const v = coachView({ ...base, phase: 'learning', startedAt: 0, now: 5000 });
    expect(v.status).toBe('learning');
    expect(v.progressPct).toBe(25);
  });

  it('not enough voice: shows the actionable notice and no moves', () => {
    const v = coachView({ ...base, phase: 'done', outcome: { kind: 'not-enough-voice', voicedFrames: 2, totalFrames: 9 } });
    expect(v.status).toBe('notice');
    expect(v.notice).toMatch(/sing a full verse/);
    expect(v.canSave).toBe(false);
  });

  it('result: lists the moves, the before/after summary, and allows saving', () => {
    const v = coachView({ ...base, phase: 'done', outcome: okOutcome() });
    expect(v.status).toBe('result');
    expect(v.lines[0].label).toBe('High-pass');
    expect(v.lines[1].value).toBe('3.14 kHz · −3.5 dB · Q 2.0');
    expect(v.summary).toBe('4.2 dB from the target now, about 1.3 dB after these moves.');
    expect(v.canSave).toBe(true);
    expect(v.modeNote).toBeNull();
  });

  it('result with no bands says the vocal already matches', () => {
    const out = okOutcome();
    if (out.kind !== 'ok') throw new Error('unreachable');
    const v = coachView({ ...base, phase: 'done', outcome: { ...out, suggestion: { ...out.suggestion, bands: [] } } });
    expect(v.summary).toMatch(/already close to the target/);
  });

  it('relative mode explains the moves go on top of the current EQ', () => {
    const out = okOutcome();
    if (out.kind !== 'ok') throw new Error('unreachable');
    const v = coachView({ ...base, phase: 'done', outcome: { ...out, suggestion: { ...out.suggestion, mode: 'relative' } } });
    expect(v.modeNote).toBe(RELATIVE_MODE_NOTE);
    // A relative result is not the singer's raw sound, so it cannot become a profile.
    expect(v.canSave).toBe(false);
  });

  it('carries the selected profile, the post-EQ choice, the console flag and save errors', () => {
    const v = coachView({ ...base, selectedProfileId: 'vp-1', captureIsPostEq: true, saveError: 'boom', hasConsoleEq: true });
    expect(v).toMatchObject({ selectedProfileId: 'vp-1', captureIsPostEq: true, saveError: 'boom', hasConsoleEq: true, canDelete: true });
  });

  it('shows the drift note for a recalled profile', () => {
    const v = coachView({ ...base, phase: 'done', selectedProfileId: 'vp-1', outcome: okOutcome({ drift: { rmsDb: 4.5, changed: true, biggest: { freqHz: 400, deltaDb: 6 } } }) });
    expect(v.driftNote).toMatch(/changed/);
  });
});

describe('driftNote', () => {
  it('is null without a drift, says unchanged for a small one, names where for a large one', () => {
    expect(driftNote(null)).toBeNull();
    expect(driftNote({ rmsDb: 1, changed: false, biggest: { freqHz: 400, deltaDb: 1 } })).toMatch(/Sounds like the saved profile/);
    expect(driftNote({ rmsDb: 4.5, changed: true, biggest: { freqHz: 400, deltaDb: 6 } })).toBe(
      'This vocal has changed since the profile was saved (about 4.5 dB overall, most at 400 Hz, +6.0 dB). A different mic, position, or a cold can do this.',
    );
    expect(driftNote({ rmsDb: 4.5, changed: true, biggest: { freqHz: 3000, deltaDb: -6 } })).toMatch(/3.00 kHz, −6.0 dB/);
    expect(driftNote({ rmsDb: 4.5, changed: true, biggest: null })).toMatch(/about 4.5 dB overall\)/);
  });
});

describe('coachCurve', () => {
  const ch = (curve?: number[]) => ({ curve } as unknown as LiveMeterChannel);

  it('reads the room channel the room arc draws', () => {
    expect(coachCurve({ source: 'room', roomChannels: [ch([1, 2])], boardChannel: null })).toEqual([1, 2]);
    expect(coachCurve({ source: 'room', roomChannels: null, boardChannel: null })).toBeNull();
  });

  it('reads the board channel the board arc draws', () => {
    expect(coachCurve({ source: 'board', roomChannels: null, boardChannel: ch([3]) })).toEqual([3]);
    expect(coachCurve({ source: 'board', roomChannels: null, boardChannel: null })).toBeNull();
    expect(coachCurve({ source: 'board', roomChannels: null, boardChannel: ch(undefined) })).toBeNull();
  });
});
