// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect } from 'vitest';
import { analyzeBoardOverride, analyzeLiveEqView, analyzeInputLevelVisible } from './analyze-live-eq';
import { roomFeed, type SecondaryMeasurementState } from './measurement-device-state';
import { eqPaneView, liveReportCardSource, type EqPaneRoomOverride, type LiveEvent, type LiveMeterChannel, type StripConfig } from './live-capture-panel';

const CH: LiveMeterChannel = {
  name: 'Room', rms: -30, peak: -12, clipping: false, centroid: 1000,
  bands: { sub_bass: -40, bass: -34, low_mid: -28, mid: -24, high_mid: -32, presence: -44, brilliance: -60 },
};
const OVERRIDE: EqPaneRoomOverride = { ch: CH, label: 'MacBook Pro Microphone' };

function secondary(status: SecondaryMeasurementState['status'], overrides: Partial<SecondaryMeasurementState> = {}): SecondaryMeasurementState {
  return { status, deviceName: 'MacBook Pro Microphone', ...overrides };
}

describe('analyzeLiveEqView (#1469, lc-06)', () => {
  it('is hidden when neither listening nor the stage is open, even with an active + overridden secondary source', () => {
    expect(analyzeLiveEqView({ listening: false, analyzeStage: false, appMode: 'analyze', secondary: secondary('active'), override: OVERRIDE }))
      .toEqual({ kind: 'hidden' });
  });

  it('is hidden while the Session (live) workspace is active, even while listening (AC2)', () => {
    expect(analyzeLiveEqView({ listening: true, analyzeStage: true, appMode: 'live', secondary: secondary('active'), override: OVERRIDE }))
      .toEqual({ kind: 'hidden' });
  });

  it('is hidden on the Session (live) workspace even with the stage open and not listening', () => {
    expect(analyzeLiveEqView({ listening: false, analyzeStage: true, appMode: 'live', secondary: secondary('off'), override: null }))
      .toEqual({ kind: 'hidden' });
  });

  // #1604: appMode is a positive gate on 'analyze', not a 'live' blacklist —
  // any other workspace (console, reportcard, ...) hides the island too, even
  // while a listen survives a tab switch.
  it.each(['console', 'reportcard'])('is hidden on the %s workspace even while listening with an active override', (appMode) => {
    const view = analyzeLiveEqView({ listening: true, analyzeStage: true, appMode, secondary: secondary('active'), override: OVERRIDE });
    expect(view).toEqual({ kind: 'hidden' });
  });

  // #1604: the Session→Analyze-Live transition — the same listening state
  // flips from hidden to room purely on appMode, nothing else changing.
  it('the same listening+active+override input is hidden on live and room on analyze (#1604 transition)', () => {
    const input = { listening: true, analyzeStage: true, secondary: secondary('active'), override: OVERRIDE };
    expect(analyzeLiveEqView({ ...input, appMode: 'live' })).toEqual({ kind: 'hidden' });
    expect(analyzeLiveEqView({ ...input, appMode: 'analyze' })).toEqual({ kind: 'room', override: OVERRIDE });
  });

  it('renders room when appMode is analyze, listening, active, and an override is present', () => {
    expect(analyzeLiveEqView({ listening: true, analyzeStage: true, appMode: 'analyze', secondary: secondary('active'), override: OVERRIDE }))
      .toEqual({ kind: 'room', override: OVERRIDE });
  });

  it('renders a notice on analyze when off/disconnected with no working device', () => {
    const view = analyzeLiveEqView({ listening: true, analyzeStage: true, appMode: 'analyze', secondary: secondary('off'), override: null });
    expect(view.kind).toBe('notice');
  });

  it('renders the file kind on analyze when the stage is open but not listening', () => {
    const view = analyzeLiveEqView({ listening: false, analyzeStage: true, appMode: 'analyze', secondary: secondary('off'), override: null });
    expect(view).toEqual({ kind: 'file' });
  });

  it('renders a notice — not room — when active but no override data has arrived yet', () => {
    const view = analyzeLiveEqView({ listening: true, analyzeStage: true, appMode: 'analyze', secondary: secondary('active'), override: null });
    expect(view.kind).toBe('notice');
  });

  it('renders a notice honestly reflecting DISCONNECTED rather than freezing on the last override (AC3)', () => {
    const view = analyzeLiveEqView({
      listening: true, analyzeStage: true, appMode: 'analyze',
      secondary: secondary('disconnected'), override: OVERRIDE,
    });
    expect(view).toEqual({ kind: 'notice', text: expect.stringContaining('disconnected') });
  });

  it('renders a notice while starting', () => {
    const view = analyzeLiveEqView({ listening: true, analyzeStage: true, appMode: 'analyze', secondary: secondary('starting'), override: null });
    expect(view).toEqual({ kind: 'notice', text: expect.stringContaining('Starting') });
  });

  it('renders a notice when blocked', () => {
    const view = analyzeLiveEqView({ listening: true, analyzeStage: true, appMode: 'analyze', secondary: secondary('blocked'), override: null });
    expect(view).toEqual({ kind: 'notice', text: expect.stringContaining('blocked') });
  });

  it('never reaches room from a status other than active, even with a stale override object (AC3, structural)', () => {
    const statuses: SecondaryMeasurementState['status'][] = ['off', 'starting', 'blocked', 'disconnected'];
    for (const status of statuses) {
      const view = analyzeLiveEqView({ listening: true, analyzeStage: true, appMode: 'analyze', secondary: secondary(status), override: OVERRIDE });
      expect(view.kind).not.toBe('room');
    }
  });

  // #1487/#1522: the stage stays open (analyzeStage) after a listen stops —
  // e.g. the user picked "Load file…" or clicked the File toggle — so the
  // island keeps rendering (the File-mode dropzone, never the last-seen room
  // curve) instead of the whole stage vanishing.
  describe('analyzeStage (#1487, #1522)', () => {
    it('renders the file kind once listening has stopped but the stage is still open (#1522)', () => {
      const view = analyzeLiveEqView({ listening: false, analyzeStage: true, appMode: 'analyze', secondary: secondary('off'), override: null });
      expect(view).toEqual({ kind: 'file' });
    });

    it('never reaches room from analyzeStage alone — room still requires listening', () => {
      const view = analyzeLiveEqView({ listening: false, analyzeStage: true, appMode: 'analyze', secondary: secondary('active'), override: OVERRIDE });
      expect(view.kind).toBe('file');
    });

    it('is hidden once both listening and the stage have closed', () => {
      expect(analyzeLiveEqView({ listening: false, analyzeStage: false, appMode: 'analyze', secondary: secondary('off'), override: null }))
        .toEqual({ kind: 'hidden' });
    });
  });
});

describe('analyzeInputLevelVisible', () => {
  it('shows the Input level control as soon as the room stream is active, before the first reading', () => {
    expect(analyzeInputLevelVisible({ kind: 'notice', text: '' }, 'active')).toBe(true);
    expect(analyzeInputLevelVisible({ kind: 'room', override: {} as EqPaneRoomOverride }, 'active')).toBe(true);
  });

  it('hides it while the room stream is not running, in File mode, and off the Analyze stage', () => {
    for (const status of ['off', 'starting', 'blocked', 'disconnected'] as const) {
      expect(analyzeInputLevelVisible({ kind: 'notice', text: '' }, status)).toBe(false);
    }
    expect(analyzeInputLevelVisible({ kind: 'file' }, 'active')).toBe(false);
    expect(analyzeInputLevelVisible({ kind: 'hidden' }, 'active')).toBe(false);
  });

  it('shows it for an explicit room listen', () => {
    expect(analyzeInputLevelVisible({ kind: 'notice', text: '' }, 'active', 'room')).toBe(true);
  });

  // #1915: on the board channel the grade comes from a console strip, not the
  // room input, so there is no input on this Mac feeding the grade to trim —
  // even if a room stream happens to be active.
  it('hides it while Analyze grades the board measurement channel', () => {
    const override = {} as EqPaneRoomOverride;
    expect(analyzeInputLevelVisible({ kind: 'room', override }, 'active', 'board')).toBe(false);
    expect(analyzeInputLevelVisible({ kind: 'notice', text: '' }, 'active', 'board')).toBe(false);
    expect(analyzeInputLevelVisible({ kind: 'room', override }, 'off', 'board')).toBe(false);
  });
});

// Measurement Input "None (use board channel)": Analyze Live shows and grades
// the Board measurement channel strip (Patrick's rig: Crowd Mic on Dante).
describe('Analyze Live on the board measurement channel', () => {
  const CONFIG: StripConfig[] = [
    { kind: 'mono', a: 1, b: 0, label: 'Pastor' },
    { kind: 'mono', a: 2, b: 0, label: 'Crowd Mic' },
  ];
  const CROWD_MIC = 1;
  const PASTOR_CH: LiveMeterChannel = { ...CH, name: 'Pastor', rms: -18 };
  const CROWD_CH: LiveMeterChannel = { ...CH, name: 'Crowd Mic', rms: -27 };
  const CHANNELS = [PASTOR_CH, CROWD_CH];

  it('the header override is the Crowd Mic strip, labelled exactly like Session\'s board Room slot', () => {
    const override = analyzeBoardOverride(CHANNELS, CONFIG, CROWD_MIC);
    const session = eqPaneView(CHANNELS, CONFIG, CROWD_MIC, null).primary;
    expect(override).toEqual({ ch: CROWD_CH, label: session?.label });
  });

  it('has no override before the first board tick', () => {
    expect(analyzeBoardOverride(null, CONFIG, CROWD_MIC)).toBeNull();
    expect(analyzeBoardOverride([], CONFIG, CROWD_MIC)).toBeNull();
  });

  it('the report card grades the same Crowd Mic strip through the board branch of roomFeed', () => {
    const windows = [{ window: 1, channels: CHANNELS }] as unknown as LiveEvent[];
    const feed = roomFeed(false, [], '', windows, CROWD_MIC, CONFIG);
    const card = liveReportCardSource(feed.windows, feed.source, feed.config);
    expect(feed.source).toBe(CROWD_MIC);
    expect(card?.rms).toBe(CROWD_CH.rms);
  });

  it('renders the board override as the room view while listening on the board, with no secondary stream', () => {
    const override = analyzeBoardOverride(CHANNELS, CONFIG, CROWD_MIC);
    const view = analyzeLiveEqView({
      listening: true, analyzeStage: true, appMode: 'analyze', source: 'board', secondary: secondary('off', { deviceName: '' }), override,
    });
    expect(view).toEqual({ kind: 'room', override });
  });

  it('shows the empty Room notice on the board until the first tick lands', () => {
    const view = analyzeLiveEqView({
      listening: true, analyzeStage: true, appMode: 'analyze', source: 'board', secondary: secondary('off', { deviceName: '' }), override: null,
    });
    expect(view).toEqual({ kind: 'notice', text: '' });
  });
});
