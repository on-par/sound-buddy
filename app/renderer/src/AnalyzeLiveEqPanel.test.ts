// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import AnalyzeLiveEqPanel from './AnalyzeLiveEqPanel';
import { useLiveCaptureStore } from './stores/liveCaptureStore';
import { useAnalyzeEntryStore } from './stores/analyzeEntryStore';
import { useAnalysisStore } from './stores/analysisStore';
import { useSpectrumStore } from './stores/spectrumStore';
import { useSettingsStore } from './stores/settingsStore';
import { ALL_FEATURE_FLAGS_OFF, resolveFeatureFlags } from '../../electron/feature-flags';
import { ANALYZER_GRID_FREQS, measurementSourceOptionLabel, type ChannelWindowData, type StripConfig, type WindowData } from './live-capture-panel';
import type { IdealProfileLike } from './spectrum-display';
import { ElectronContext } from './useElectron';
import { createMockSoundBuddy } from './mock-sound-buddy';
import { ACCEPTED_TYPES_SUMMARY } from '../../electron/audio-types';
import type { AppSettings } from '../../electron/ipc/api';

const ROOM_CH: ChannelWindowData = {
  index: 0, name: 'Room', rms: -30, peak: -12, clipping: false, centroid: 1000, rolloff: 0,
  bands: { sub_bass: -40, bass: -34, low_mid: -28, mid: -24, high_mid: -32, presence: -44, brilliance: -60 },
};

const GRID_ROOM_CH: ChannelWindowData = { ...ROOM_CH, curve: new Array(48).fill(-30) };

const PROFILE_A: IdealProfileLike = { id: 'flat', label: 'Flat / neutral', dbOffsets: new Array(48).fill(0) };
const PROFILE_B: IdealProfileLike = {
  id: 'speech', label: 'Speech clarity',
  dbOffsets: ANALYZER_GRID_FREQS.map((f) => (f > 1000 ? 3 : -2)),
};

function renderMarkup(): string {
  const mock = createMockSoundBuddy();
  return renderToString(
    createElement(ElectronContext.Provider, { value: mock.api }, createElement(AnalyzeLiveEqPanel))
  );
}

// AnalyzeResultsPanel (#1487) reads window.grading the same way
// ReportCardIsland does — a classic boot script, not an ES import (see its
// own file header). Never exercises the 'result' branch in this file (no
// test here sets currentAnalysis/liveSource), so an empty stub is enough to
// let the unconditional analyzeResultsView() call resolve without throwing.
beforeEach(() => {
  (globalThis as { window?: unknown }).window = { grading: {} };
});

afterEach(() => {
  delete (globalThis as { window?: unknown }).window;
  useAnalyzeEntryStore.setState({ listening: false, analyzeStage: false, listenChannel: 0, listenSource: 'room' });
  useAnalysisStore.setState({ fileNotice: null, status: 'idle', analysisError: null });
  useLiveCaptureStore.setState({
    appMode: 'reportcard',
    secondaryMeasurement: { status: 'off', deviceName: '' },
    secondaryWindows: [],
    lastMeasurementChannels: null,
    devices: [],
    liveWindows: [],
    lastLiveChannels: null,
    channelConfig: [],
    measurementSource: null,
  });
  useSpectrumStore.setState({ idealProfile: null, isAutoProfile: false });
  useSettingsStore.setState({ featureFlags: ALL_FEATURE_FLAGS_OFF });
});

describe('AnalyzeLiveEqPanel (#1469, lc-06)', () => {
  it('renders nothing while not listening', () => {
    useAnalyzeEntryStore.setState({ listening: false });
    useLiveCaptureStore.setState({
      appMode: 'reportcard',
      secondaryMeasurement: { status: 'active', deviceName: 'MacBook Pro Microphone' },
      lastMeasurementChannels: [ROOM_CH],
    });

    expect(renderMarkup()).toBe('');
  });

  it('renders nothing on the Session (live) workspace, even while listening (AC2)', () => {
    useAnalyzeEntryStore.setState({ listening: true });
    useLiveCaptureStore.setState({
      appMode: 'live',
      secondaryMeasurement: { status: 'active', deviceName: 'MacBook Pro Microphone' },
      lastMeasurementChannels: [ROOM_CH],
    });

    expect(renderMarkup()).toBe('');
  });

  it('renders the room-mic EQ as the primary section once listening and connected', () => {
    useAnalyzeEntryStore.setState({ listening: true });
    useLiveCaptureStore.setState({
      appMode: 'analyze',
      secondaryMeasurement: { status: 'active', deviceName: 'MacBook Pro Microphone' },
      lastMeasurementChannels: [ROOM_CH],
    });

    const html = renderMarkup();

    expect(html).toContain('eq-pane-primary');
    expect(html).toContain('Room — MacBook Pro Microphone');
    // #1654: the header Record button is the only Record control — the
    // listening footer no longer mounts AnalyzeRecordControl.
    expect(html).not.toContain('id="analyze-record"');
    expect(html).not.toMatch(/>(Record|Stop recording)</);
    expect(html).toContain('analyze-live-eq-stop');
    expect(html).toContain('Stop listening');
    // Multitrack recording moved to its own Record tab: Analyze renders no
    // record inputs section, with the `record` flag off or on.
    expect(html).not.toContain('analyze-record-inputs');
    useSettingsStore.setState({ featureFlags: resolveFeatureFlags({ SOUND_BUDDY_FEATURES: 'record' }) });
    const withRecord = renderMarkup();
    expect(withRecord).toContain('eq-pane-primary');
    expect(withRecord).not.toContain('analyze-record-inputs');
    expect(withRecord).not.toContain('analyze-armed-');
    expect(html).toContain('id="analyze-live-eq-choose-file"');
    expect(html).toContain('Load file');
  });

  it('mounts the vocal EQ coach under the live arc only while Settings ▸ Labs ▸ Vocal EQ coach is on (#1938)', () => {
    useAnalyzeEntryStore.setState({ listening: true });
    useLiveCaptureStore.setState({
      appMode: 'analyze',
      secondaryMeasurement: { status: 'active', deviceName: 'MacBook Pro Microphone' },
      lastMeasurementChannels: [ROOM_CH],
    });
    useSettingsStore.setState({ settings: { vocalAutoEqEnabled: false } as unknown as AppSettings });
    expect(renderMarkup()).not.toContain('class="vocal-coach"');
    useSettingsStore.setState({ settings: { vocalAutoEqEnabled: true } as unknown as AppSettings });
    const html = renderMarkup();
    expect(html).toContain('class="vocal-coach"');
    expect(html.indexOf('eq-pane-primary')).toBeLessThan(html.indexOf('class="vocal-coach"'));
    useSettingsStore.setState({ settings: null });
  });

  it('renders nothing (including the Load file button) while not listening', () => {
    useAnalyzeEntryStore.setState({ listening: false });
    useLiveCaptureStore.setState({
      appMode: 'reportcard',
      secondaryMeasurement: { status: 'off', deviceName: '' },
      lastMeasurementChannels: null,
    });

    expect(renderMarkup()).toBe('');
  });

  it('never renders LiveEqPane\'s docked-pane markup (AC2 — no reuse of the Session pane)', () => {
    useAnalyzeEntryStore.setState({ listening: true });
    useLiveCaptureStore.setState({
      appMode: 'analyze',
      secondaryMeasurement: { status: 'active', deviceName: 'MacBook Pro Microphone' },
      lastMeasurementChannels: [ROOM_CH],
    });

    expect(renderMarkup()).not.toContain('eq-pane-inspector');
  });

  it('honestly reflects DISCONNECTED instead of freezing on the last reading (AC3)', () => {
    useAnalyzeEntryStore.setState({ listening: true });
    useLiveCaptureStore.setState({
      appMode: 'analyze',
      secondaryMeasurement: { status: 'disconnected', deviceName: 'MacBook Pro Microphone' },
      lastMeasurementChannels: [ROOM_CH],
    });

    const html = renderMarkup();

    expect(html).toContain('disconnected');
    expect(html).not.toContain('class="veq"');
  });

  it('renders the room RTA from a meter tick alone, before any window tick (#1637)', () => {
    useAnalyzeEntryStore.setState({ listening: true, analyzeStage: true });
    useLiveCaptureStore.setState({
      appMode: 'analyze',
      secondaryMeasurement: { status: 'active', deviceName: 'Room Mic' },
      secondaryWindows: [],
      lastMeasurementChannels: [GRID_ROOM_CH],
    });

    const html = renderMarkup();

    expect(html).toContain('Room — Room Mic');
    expect(html).not.toContain('Measuring room via');
  });

  it('still offers a Stop listening control while showing a notice', () => {
    useAnalyzeEntryStore.setState({ listening: true });
    useLiveCaptureStore.setState({
      appMode: 'analyze',
      secondaryMeasurement: { status: 'starting', deviceName: 'MacBook Pro Microphone' },
    });

    expect(renderMarkup()).toContain('analyze-live-eq-stop');
  });

  describe('#1497 ideal-curve overlay on the room arc', () => {
    it('draws the overlay and a legend naming the active profile', () => {
      useAnalyzeEntryStore.setState({ listening: true });
      useLiveCaptureStore.setState({
        appMode: 'analyze',
        secondaryMeasurement: { status: 'active', deviceName: 'MacBook Pro Microphone' },
        lastMeasurementChannels: [GRID_ROOM_CH],
      });
      useSpectrumStore.setState({ idealProfile: PROFILE_A, isAutoProfile: false });

      const html = renderMarkup();

      expect(html).toContain('sb-target-line');
      expect(html).toContain('spectrum-legend');
      expect(html).toContain('Flat / neutral');
    });

    // Collision fix: the legend's own wrapper is the flex item of the
    // .analyze-live-eq column, so it carries the class app.css pins with
    // flex-shrink:0 (the inner .spectrum-legend's rule cannot protect it).
    it('wraps the legend in a classed .analyze-live-legend div right after the room card', () => {
      useAnalyzeEntryStore.setState({ listening: true });
      useLiveCaptureStore.setState({
        appMode: 'analyze',
        secondaryMeasurement: { status: 'active', deviceName: 'MacBook Pro Microphone' },
        lastMeasurementChannels: [GRID_ROOM_CH],
      });
      useSpectrumStore.setState({ idealProfile: PROFILE_A, isAutoProfile: false });

      const html = renderMarkup();

      expect(html).toMatch(/<div class="analyze-live-legend"><div class="spectrum-legend">/);
      expect(html.indexOf('veq-fit')).toBeLessThan(html.indexOf('analyze-live-legend'));
      expect(html.indexOf('analyze-live-legend')).toBeLessThan(html.indexOf('analyze-live-eq-actions'));
    });

    it('draws neither the overlay nor the legend when no profile is active', () => {
      useAnalyzeEntryStore.setState({ listening: true });
      useLiveCaptureStore.setState({
        appMode: 'analyze',
        secondaryMeasurement: { status: 'active', deviceName: 'MacBook Pro Microphone' },
        lastMeasurementChannels: [GRID_ROOM_CH],
      });
      useSpectrumStore.setState({ idealProfile: null, isAutoProfile: false });

      const html = renderMarkup();

      expect(html).not.toContain('sb-target-line');
      expect(html).not.toContain('spectrum-legend');
    });

    it('re-renders a different overlay path when the selected profile changes (AC3)', () => {
      useAnalyzeEntryStore.setState({ listening: true });
      useLiveCaptureStore.setState({
        appMode: 'analyze',
        secondaryMeasurement: { status: 'active', deviceName: 'MacBook Pro Microphone' },
        lastMeasurementChannels: [GRID_ROOM_CH],
      });

      useSpectrumStore.setState({ idealProfile: PROFILE_A, isAutoProfile: false });
      const firstD = renderMarkup().match(/<path class="sb-target-line" d="([^"]+)"/)?.[1];

      useSpectrumStore.setState({ idealProfile: PROFILE_B, isAutoProfile: false });
      const secondD = renderMarkup().match(/<path class="sb-target-line" d="([^"]+)"/)?.[1];

      expect(firstD).toBeTruthy();
      expect(secondD).toBeTruthy();
      expect(secondD).not.toBe(firstD);
    });

    it('suffixes the legend with " (auto)" when the profile was auto-resolved', () => {
      useAnalyzeEntryStore.setState({ listening: true });
      useLiveCaptureStore.setState({
        appMode: 'analyze',
        secondaryMeasurement: { status: 'active', deviceName: 'MacBook Pro Microphone' },
        lastMeasurementChannels: [GRID_ROOM_CH],
      });
      useSpectrumStore.setState({ idealProfile: PROFILE_A, isAutoProfile: true });

      expect(renderMarkup()).toContain('(auto)');
    });

    it('still names the active profile in the legend when the channel only has the 7-band fallback curve', () => {
      useAnalyzeEntryStore.setState({ listening: true });
      useLiveCaptureStore.setState({
        appMode: 'analyze',
        secondaryMeasurement: { status: 'active', deviceName: 'MacBook Pro Microphone' },
        lastMeasurementChannels: [ROOM_CH],
      });
      useSpectrumStore.setState({ idealProfile: PROFILE_A, isAutoProfile: false });

      const html = renderMarkup();

      expect(html).not.toContain('sb-target-line');
      expect(html).toContain('spectrum-legend');
      expect(html).toContain('Flat / neutral');
    });
  });

  // #1487: the Analyze stage folds in a results rail beside the room EQ.
  describe('the Analyze results rail (#1487)', () => {
    it('renders the results rail alongside the room EQ while listening', () => {
      useAnalyzeEntryStore.setState({ listening: true });
      useLiveCaptureStore.setState({
        appMode: 'analyze',
        secondaryMeasurement: { status: 'active', deviceName: 'MacBook Pro Microphone' },
        lastMeasurementChannels: [ROOM_CH],
      });

      const html = renderMarkup();

      expect(html).toContain('analyze-results-rail');
      expect(html).toContain('id="arc-empty"');
    });

    it('keeps the stage (and the rail) open once listening stops but the Analyze stage is still open', () => {
      useAnalyzeEntryStore.setState({ listening: false, analyzeStage: true });
      useLiveCaptureStore.setState({
        appMode: 'analyze',
        secondaryMeasurement: { status: 'off', deviceName: '' },
        lastMeasurementChannels: null,
      });

      const html = renderMarkup();

      expect(html).not.toBe('');
      expect(html).toContain('id="analyze-file-dropzone"');
      expect(html).toContain('analyze-results-rail');
    });

    it('shows the accepted types summary at the file dropzone (#1896)', () => {
      useAnalyzeEntryStore.setState({ listening: false, analyzeStage: true });
      useLiveCaptureStore.setState({
        appMode: 'analyze',
        secondaryMeasurement: { status: 'off', deviceName: '' },
        lastMeasurementChannels: null,
      });

      const html = renderMarkup();

      expect(html.replaceAll('<!-- -->', '')).toMatch(new RegExp(`<p class="dz-hint"[^>]*>[^<]*${ACCEPTED_TYPES_SUMMARY}`));
    });

    it('shows the run working at the file dropzone, since Analyze hides the spectrum panel (#1895)', () => {
      useAnalyzeEntryStore.setState({ listening: false, analyzeStage: true });
      useLiveCaptureStore.setState({
        appMode: 'analyze',
        secondaryMeasurement: { status: 'off', deviceName: '' },
        lastMeasurementChannels: null,
      });
      useAnalysisStore.setState({ status: 'analyzing' });
      expect(renderMarkup()).toMatch(/id="analyze-file-dropzone"[^]*role="status"[^]*class="stage-row/);

      useAnalysisStore.setState({ status: 'cancelled' });
      expect(renderMarkup()).toContain('role="status"');
      expect(renderMarkup()).not.toContain('stage-row');
    });

    it('announces a failed analysis beside the file dropzone, since Analyze hides the spectrum panel (#1897)', () => {
      useAnalyzeEntryStore.setState({ listening: false, analyzeStage: true });
      useLiveCaptureStore.setState({
        appMode: 'analyze',
        secondaryMeasurement: { status: 'off', deviceName: '' },
        lastMeasurementChannels: null,
      });
      useAnalysisStore.setState({ status: 'error', analysisError: 'failed' });

      expect(renderMarkup()).toMatch(/role="alert"[^>]*>failed</);
    });

    it('drops the Stop listening control once listening has stopped, keeping Load file', () => {
      useAnalyzeEntryStore.setState({ listening: false, analyzeStage: true });
      useLiveCaptureStore.setState({
        appMode: 'analyze',
        secondaryMeasurement: { status: 'off', deviceName: '' },
        lastMeasurementChannels: null,
      });

      const html = renderMarkup();

      expect(html).not.toContain('id="analyze-live-eq-stop"');
      expect(html).toContain('id="analyze-live-eq-choose-file"');
    });

    it('never duplicates a ReportCardIsland rc-* id — every rail id is arc-*', () => {
      useAnalyzeEntryStore.setState({ listening: false, analyzeStage: true });
      useLiveCaptureStore.setState({
        appMode: 'analyze',
        secondaryMeasurement: { status: 'off', deviceName: '' },
        lastMeasurementChannels: null,
      });

      expect(renderMarkup()).not.toContain('id="rc-');
    });
  });

  // #1522: the Live/File segmented toggle and the File-mode dropzone.
  describe('Live/File mode toggle and dropzone (#1522)', () => {
    it('while listening, the Live toggle is pressed and the dropzone is absent', () => {
      useAnalyzeEntryStore.setState({ listening: true, analyzeStage: true });
      useLiveCaptureStore.setState({
        appMode: 'analyze',
        secondaryMeasurement: { status: 'active', deviceName: 'MacBook Pro Microphone' },
        lastMeasurementChannels: [ROOM_CH],
      });

      const html = renderMarkup();

      expect(html).toMatch(/id="analyze-mode-live"[^>]*aria-pressed="true"/);
      expect(html).toMatch(/id="analyze-mode-file"[^>]*aria-pressed="false"/);
      expect(html).not.toContain('id="analyze-file-dropzone"');
    });

    it('while listening with 1 input, no channel picker is rendered', () => {
      useAnalyzeEntryStore.setState({ listening: true, analyzeStage: true, listenChannel: 0 });
      useLiveCaptureStore.setState({
        appMode: 'analyze',
        secondaryMeasurement: { status: 'active', deviceName: 'MacBook Pro Microphone' },
        lastMeasurementChannels: [ROOM_CH],
        devices: [{ index: 0, name: 'MacBook Pro Microphone', channels: 1, default_sr: 48000 }],
      });

      const html = renderMarkup();

      expect(html).not.toContain('id="analyze-listen-channel"');
    });

    it('with the stage open and not listening, the File toggle is pressed and the dropzone is present', () => {
      useAnalyzeEntryStore.setState({ listening: false, analyzeStage: true });
      useLiveCaptureStore.setState({
        appMode: 'analyze',
        secondaryMeasurement: { status: 'off', deviceName: '' },
        lastMeasurementChannels: null,
      });

      const html = renderMarkup();

      expect(html).toMatch(/id="analyze-mode-file"[^>]*aria-pressed="true"/);
      expect(html).toMatch(/id="analyze-mode-live"[^>]*aria-pressed="false"/);
      expect(html).toContain('id="analyze-file-dropzone"');
      expect(html).toContain('Drop audio file here');
      expect(html).not.toContain('Not listening');
    });
  });

  // #1524: the single-select channel picker on the Analyze live-EQ island.
  describe('channel picker (#1524)', () => {
    const EIGHT_CH_DEVICE = { index: 0, name: 'Scarlett 18i20', channels: 8, default_sr: 48000 };

    it('while listening with a multi-input device, renders a single <select> with one option per channel, no multiple', () => {
      useAnalyzeEntryStore.setState({ listening: true, analyzeStage: true, listenChannel: 0 });
      useLiveCaptureStore.setState({
        appMode: 'analyze',
        secondaryMeasurement: { status: 'active', deviceName: 'Scarlett 18i20' },
        lastMeasurementChannels: [ROOM_CH],
        devices: [EIGHT_CH_DEVICE],
      });

      const html = renderMarkup();

      expect(html).toContain('id="analyze-listen-channel"');
      const selectMatch = html.match(/<select id="analyze-listen-channel"[^>]*>[\s\S]*?<\/select>/);
      expect(selectMatch).not.toBeNull();
      const selectMarkup = selectMatch![0];
      expect(selectMarkup).not.toContain('multiple');
      expect((selectMarkup.match(/<option/g) ?? []).length).toBe(8);
      expect(selectMarkup).toContain('>Ch 1<');
      expect(selectMarkup).toContain('>Ch 8<');
    });

    // Collision fix: the picker is the app's dark select (.select-wrap +
    // .select-caret, app.css's appearance:none rule), not a bare native one.
    it('renders the picker inside .select-wrap with a .select-caret after the select', () => {
      useAnalyzeEntryStore.setState({ listening: true, analyzeStage: true, listenChannel: 0 });
      useLiveCaptureStore.setState({
        appMode: 'analyze',
        secondaryMeasurement: { status: 'active', deviceName: 'Scarlett 18i20' },
        lastMeasurementChannels: [ROOM_CH],
        devices: [EIGHT_CH_DEVICE],
      });

      const html = renderMarkup();

      expect(html).toMatch(/<label class="analyze-listen-channel">[^<]*<div class="select-wrap"><select id="analyze-listen-channel"[^>]*>[\s\S]*?<\/select><span class="select-caret">/);
    });

    it('device with 1 channel: no picker even while listening', () => {
      useAnalyzeEntryStore.setState({ listening: true, analyzeStage: true, listenChannel: 0 });
      useLiveCaptureStore.setState({
        appMode: 'analyze',
        secondaryMeasurement: { status: 'active', deviceName: 'MacBook Pro Microphone' },
        lastMeasurementChannels: [ROOM_CH],
        devices: [{ index: 0, name: 'MacBook Pro Microphone', channels: 1, default_sr: 48000 }],
      });

      expect(renderMarkup()).not.toContain('id="analyze-listen-channel"');
    });

    it('not listening (file mode): no picker even with a multi-input device', () => {
      useAnalyzeEntryStore.setState({ listening: false, analyzeStage: true, listenChannel: 0 });
      useLiveCaptureStore.setState({
        appMode: 'analyze',
        secondaryMeasurement: { status: 'off', deviceName: 'Scarlett 18i20' },
        lastMeasurementChannels: null,
        devices: [EIGHT_CH_DEVICE],
      });

      expect(renderMarkup()).not.toContain('id="analyze-listen-channel"');
    });

    it('marks the option matching listenChannel as selected', () => {
      useAnalyzeEntryStore.setState({ listening: true, analyzeStage: true, listenChannel: 2 });
      useLiveCaptureStore.setState({
        appMode: 'analyze',
        secondaryMeasurement: { status: 'active', deviceName: 'Scarlett 18i20' },
        lastMeasurementChannels: [ROOM_CH],
        devices: [EIGHT_CH_DEVICE],
      });

      const html = renderMarkup();

      expect(html).toMatch(/<option value="2"[^>]*selected[^>]*>Ch 3</);
    });
  });
});

// Measurement Input "None (use board channel)": Analyze Live shows the Board
// measurement channel strip with Session's board strip label.
describe('AnalyzeLiveEqPanel on the board measurement channel', () => {
  const CONFIG: StripConfig[] = [
    { kind: 'mono', a: 1, b: 0, label: 'Pastor' },
    { kind: 'mono', a: 2, b: 0, label: 'Crowd Mic' },
  ];
  const CROWD_MIC = 1;
  const PASTOR: ChannelWindowData = { ...ROOM_CH, index: 0, name: 'Pastor' };
  const CROWD: ChannelWindowData = { ...ROOM_CH, index: 1, name: 'Crowd Mic' };
  const boardHeader = `Room — ${measurementSourceOptionLabel(CONFIG[CROWD_MIC], CROWD_MIC)}`;

  beforeEach(() => {
    useAnalyzeEntryStore.setState({ listening: true, analyzeStage: true, listenSource: 'board' });
    useLiveCaptureStore.setState({ appMode: 'analyze', channelConfig: CONFIG, measurementSource: CROWD_MIC });
  });

  it('renders the Board measurement channel from the board meter ticks', () => {
    useLiveCaptureStore.setState({ lastLiveChannels: [PASTOR, CROWD] });

    expect(renderMarkup()).toContain(boardHeader);
  });

  it('falls back to the last board window before the first meter tick', () => {
    useLiveCaptureStore.setState({ liveWindows: [{ window: 1, channels: [PASTOR, CROWD] }] as unknown as WindowData[] });

    expect(renderMarkup()).toContain(boardHeader);
  });

  it('shows the empty Room notice until the board has a reading', () => {
    const html = renderMarkup();

    expect(html).toContain('eq-pane-empty');
    expect(html).not.toContain(boardHeader);
  });
});
