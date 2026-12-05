// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect } from 'vitest';
import { recordingInFlight, proUiGated, type RecordingSignals } from './pro-gate-hold';

const IDLE: RecordingSignals = {
  liveCapturing: false,
  liveMode: 'monitor',
  recordTakePhase: 'idle',
  analyzeRecordPhase: 'idle',
};

describe('recordingInFlight (#1899)', () => {
  it('is false when nothing is capturing', () => {
    expect(recordingInFlight(IDLE)).toBe(false);
  });

  it('is false for a monitor-only Live session (nothing is being written)', () => {
    expect(recordingInFlight({ ...IDLE, liveCapturing: true, liveMode: 'monitor' })).toBe(false);
  });

  it('is false for a stale record mode with no running capture', () => {
    expect(recordingInFlight({ ...IDLE, liveCapturing: false, liveMode: 'record' })).toBe(false);
  });

  it('is true while a Live record session runs', () => {
    expect(recordingInFlight({ ...IDLE, liveCapturing: true, liveMode: 'record' })).toBe(true);
  });

  it.each(['starting', 'recording', 'stopping'] as const)('is true while a record take is %s', (phase) => {
    expect(recordingInFlight({ ...IDLE, recordTakePhase: phase })).toBe(true);
  });

  it.each(['starting', 'recording', 'stopping'] as const)('is true while an Analyze recording is %s', (phase) => {
    expect(recordingInFlight({ ...IDLE, analyzeRecordPhase: phase })).toBe(true);
  });
});

describe('proUiGated (#1899)', () => {
  it('never gates a Pro user', () => {
    expect(proUiGated(true, false)).toBe(false);
    expect(proUiGated(true, true)).toBe(false);
  });

  it('gates a free user with nothing recording', () => {
    expect(proUiGated(false, false)).toBe(true);
  });

  it('holds the gate open while a recording started under Pro is still running, so its Stop stays reachable', () => {
    expect(proUiGated(false, true)).toBe(false);
  });
});
