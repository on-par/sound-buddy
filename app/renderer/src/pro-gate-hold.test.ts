// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect } from 'vitest';
import { audioSessionInFlight, proUiGated, IDLE_SESSION_SIGNALS, type SessionSignals } from './pro-gate-hold';

const IDLE: SessionSignals = IDLE_SESSION_SIGNALS;

describe('audioSessionInFlight (#1899)', () => {
  it('is false when nothing is running', () => {
    expect(audioSessionInFlight(IDLE)).toBe(false);
  });

  it('is false for a monitor-only Live session (meters only, nothing written or played)', () => {
    expect(audioSessionInFlight({ ...IDLE, liveCapturing: true, liveMode: 'monitor' })).toBe(false);
  });

  it('is false for a stale record mode with no running or stopping capture', () => {
    expect(audioSessionInFlight({ ...IDLE, liveMode: 'record' })).toBe(false);
  });

  it('is true while a Live record session runs', () => {
    expect(audioSessionInFlight({ ...IDLE, liveCapturing: true, liveMode: 'record' })).toBe(true);
  });

  it('is true while a Live record session is stopping (isCapturing already cleared)', () => {
    expect(audioSessionInFlight({ ...IDLE, liveStopping: true, liveMode: 'record' })).toBe(true);
  });

  it('is false while a monitor-only Live session is stopping', () => {
    expect(audioSessionInFlight({ ...IDLE, liveStopping: true, liveMode: 'monitor' })).toBe(false);
  });

  it.each(['starting', 'recording', 'stopping'] as const)('is true while a record take is %s', (phase) => {
    expect(audioSessionInFlight({ ...IDLE, recordTakePhase: phase })).toBe(true);
  });

  it.each(['starting', 'recording', 'stopping'] as const)('is true while an Analyze recording is %s', (phase) => {
    expect(audioSessionInFlight({ ...IDLE, analyzeRecordPhase: phase })).toBe(true);
  });

  it.each(['starting', 'playing'] as const)('is true while take playback is %s', (playback) => {
    expect(audioSessionInFlight({ ...IDLE, takePlayback: playback })).toBe(true);
  });

  it('is true while armed inputs are sent to the speakers (Hear)', () => {
    expect(audioSessionInFlight({ ...IDLE, hear: true, armedInputs: 1 })).toBe(true);
  });

  it('is false for Hear with nothing armed (nothing is playing)', () => {
    expect(audioSessionInFlight({ ...IDLE, hear: true, armedInputs: 0 })).toBe(false);
  });

  it('is true while virtual soundcheck plays', () => {
    expect(audioSessionInFlight({ ...IDLE, soundcheckPlaying: true })).toBe(true);
  });
});

describe('proUiGated (#1899)', () => {
  it('never gates a Pro user', () => {
    expect(proUiGated(true, false)).toBe(false);
    expect(proUiGated(true, true)).toBe(false);
  });

  it('gates a free user with nothing running', () => {
    expect(proUiGated(false, false)).toBe(true);
  });

  it('holds the gate open while a session started under Pro is still running, so its Stop stays reachable', () => {
    expect(proUiGated(false, true)).toBe(false);
  });
});
