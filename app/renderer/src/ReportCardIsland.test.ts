// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { createRequire } from 'node:module';
import ReportCardIsland, { EmptyState } from './ReportCardIsland';
import { TROUBLESHOOTING_EMPTY_MESSAGE } from './report-card-troubleshooting';
import { ElectronContext } from './useElectron';
import { ACCEPTED_TYPES_SUMMARY } from '../../electron/audio-types';
import { useAnalysisStore } from './stores/analysisStore';
import { useSpectrumStore } from './stores/spectrumStore';
import { useSettingsStore } from './stores/settingsStore';
import { createMockSoundBuddy } from './mock-sound-buddy';
import type { GradingPillApi, BandDiffApi } from './report-card';
import type { AnalysisSummary } from '../../electron/ipc/api';
import type { AnalysisPayload } from '@sound-buddy/shared';

const require = createRequire(import.meta.url);

const gradingMock: GradingPillApi & BandDiffApi & {
  computeGrade(): string;
  computeScore(): number;
  analyzeRecordingType(): { type: string; label: string; note: string; tone: 'good' };
  explainGrade(): { grade: string; clipping: boolean; deductions: never[]; notMeasured: never[] };
  computeRecommendations(): string[];
  getGradingProfile(): { id: string; label: string };
} = {
  computeGrade: () => 'A',
  computeScore: () => 92,
  analyzeRecordingType: () => ({ type: 'music', label: 'Music', note: 'Balanced', tone: 'good' }),
  explainGrade: () => ({ grade: 'A', clipping: false, deductions: [], notMeasured: [] }),
  computeRecommendations: () => ['Sounds great'],
  getGradingProfile: () => ({ id: 'casual', label: 'Casual / volunteer' }),
  rcPeakStatus: () => 'good',
  rcRmsStatus: () => 'good',
  rcDrStatus: () => 'good',
  rcCentroidStatus: () => 'good',
  rcLufsStatus: () => 'good',
  rcTruePeakStatus: () => 'good',
  rcMetricTarget: () => null,
  clipSeverity: () => 'none',
  clipTimesText: () => '',
  levelGraded: () => true,
  bandDiffFromOthers: () => 0,
  CONFIG: { bandBalance: { hotDiff: 5, quietDiff: -5, severeHotDiff: 15 } },
};

const phaseDoublingStateMock = { detectPhaseSignal: () => false };
const feedbackRingoutMock = {
  detectFeedbackSignal: (): { freq: number; prominence: number } | null => null,
  reportCardCallout: () => ({
    detected: false,
    title: 'Fighting feedback in your monitors?',
    sub: 'Walk through ringing out a mic step by step — no console access needed.',
    buttonLabel: 'Open the ring-out wizard',
  }),
};
const audioEngineSpectralMock = { findSpectralPeaks: () => [] };

const ANALYSIS = {
  filePath: '/fake/silence.wav',
  sox: {
    samplesRead: 441000,
    lengthSeconds: 10,
    scaledBy: 1,
    maximumAmplitude: 0.9,
    minimumAmplitude: -0.9,
    midlineAmplitude: 0,
    meanNorm: 0.2,
    meanAmplitude: 0.1,
    rmsAmplitude: 0.2,
    maximumDelta: 0.8,
    minimumDelta: 0,
    meanDelta: 0.1,
    rmsDelta: 0.15,
    roughFrequency: 440,
    volumeAdjustment: 0,
    rmsDbfs: -18,
    peakDbfs: -6,
    dynamicRangeDb: 12,
    clipping: false,
  },
  spectrum: {
    spectralCentroid: 1200,
    spectralRolloff85: 4800,
    dynamicRange: 12,
    bands: { subBass: -20, bass: -18, lowMid: -22, mid: -16, highMid: -25, presence: -30, brilliance: -35 },
    contentType: 'speech',
    frames: [],
  },
  ffprobe: {
    format: {
      filename: '/fake/silence.wav',
      formatName: 'wav',
      formatLongName: 'WAV / WAVE (Waveform Audio)',
      durationSeconds: 10,
      sizeBytes: 441000,
      bitRate: 1411200,
      tags: {},
    },
    stream: {
      codecName: 'pcm_s16le',
      codecLongName: 'PCM signed 16-bit little-endian',
      channels: 1,
      channelLayout: 'mono',
      sampleRate: 44100,
      bitDepth: 16,
      bitRate: 705600,
      durationSeconds: 10,
    },
  },
  loudness: null,
} satisfies AnalysisPayload;

// Full contract-shaped literal for the now-typed prevSummary store field
// (#748) — the "vs. last time" delta reads only score/gradeLetter, but the
// store field demands the whole AnalysisSummary shape.
function makeSummary(overrides: Partial<AnalysisSummary> = {}): AnalysisSummary {
  return {
    date: '2026-07-01T09:00:00.000Z',
    sourceFilename: 'prev.wav',
    gradeLetter: 'B',
    score: 83,
    recordingType: 'Music',
    topFixes: [],
    ...overrides,
  };
}

// #862 troubleshooting fixtures — the same fixed frequency grid as
// packages/audio-engine/src/analyze/rules.test.ts so the harshness engine
// fires on known indices.
const TROUBLESHOOT_FREQS = [80, 200, 400, 800, 1600, 3000, 4200, 5000, 7000, 10000];
// Fires only `harsh`: the 2–4 kHz band (idx 5) sits 20 dB over the 500 Hz–2 kHz
// reference (idx 3,4); edgy's 3.5–6 kHz reference (idx 6,7 = -25) makes its
// excess 5 < 8, and muddy's low end matches its reference.
const FIRING_DB = [-40, -40, -40, -40, -40, -20, -25, -25, -40, -40];
// A flat grid — no rule fires (every band equals its reference).
const NO_HIT_DB = TROUBLESHOOT_FREQS.map(() => -40);

beforeEach(() => {
  (globalThis as { window?: unknown }).window = {
    grading: gradingMock,
    phaseDoublingState: phaseDoublingStateMock,
    feedbackRingout: feedbackRingoutMock,
    audioEngineSpectral: audioEngineSpectralMock,
  };
});

afterEach(() => {
  delete (globalThis as { window?: unknown }).window;
  useAnalysisStore.setState({
    currentAnalysis: null,
    isAnalyzing: false,
    status: 'idle',
    analysisProgress: null,
    analysisError: null,
    fileNotice: null,
    selectedFilePath: null,
    historySummary: null,
    liveSource: null,
    prevSummary: null,
    lastSavedSummaryFile: null,
  });
  useSpectrumStore.setState({
    spectrumData: null,
    bands: {},
    spectralCentroid: null,
    rolloff: null,
    idealProfile: null,
    isAutoProfile: false,
  });
  useSettingsStore.setState({ settings: null, settingsError: null, dialogOpen: false });
});

function renderMarkup(): string {
  const mock = createMockSoundBuddy();
  return renderToString(
    createElement(ElectronContext.Provider, { value: mock.api }, createElement(ReportCardIsland))
  );
}

describe('ReportCardIsland', () => {
  it('renders the empty dropzone state when there is no analysis/live/history data', () => {
    const html = renderMarkup();

    expect(html).toContain('id="rc-empty"');
    expect(html).toContain('style="display:flex"');
    expect(html).toContain('Drop audio file here');
    expect(html).toContain('id="analyze-btn"');
    expect(html).toMatch(/id="analyze-btn"[^>]*disabled/);
    expect(html).not.toContain('id="rc-content"><div class="rc-header"');
  });

  it('shows the accepted types summary under the dropzone (#1896)', () => {
    const html = renderMarkup();
    expect(html.replaceAll('<!-- -->', '')).toMatch(new RegExp(`<p class="dz-hint"[^>]*>[^<]*${ACCEPTED_TYPES_SUMMARY}`));
  });

  it('announces a refused file beside the dropzone (#1897)', () => {
    useAnalysisStore.setState({ fileNotice: 'refused' });
    expect(renderMarkup()).toMatch(/role="alert"[^>]*>refused</);
  });

  it('shows the run working at the dropzone while analyzing, and drops it when the run ends (#1895)', () => {
    const atDropzone = () => renderMarkup().split('id="rc-content"')[0].split('id="rc-empty"')[1];
    useAnalysisStore.setState({ selectedFilePath: '/x/service.m4a', status: 'analyzing' });
    expect(atDropzone()).toMatch(/role="status"[^]*class="stage-row/);
    useAnalysisStore.setState({ status: 'error' });
    expect(atDropzone()).toContain('role="status"');
    expect(atDropzone()).not.toContain('stage-row');
  });

  it('announces a file refused from Load a file while a report is showing (#1897)', () => {
    useAnalysisStore.setState({ currentAnalysis: ANALYSIS, status: 'done', fileNotice: 'refused' });
    const html = renderMarkup();
    expect(html.match(/role="alert"[^>]*>refused</g)).toHaveLength(1);
    // The empty state is hidden (display:none) while a report shows, so the
    // notice must sit outside it.
    expect(html.indexOf('role="alert"')).toBeLessThan(html.indexOf('id="rc-empty"'));
  });

  it('leaves a failed analysis to the spectrum panel, which already shows it (#1897)', () => {
    useAnalysisStore.setState({ status: 'error', analysisError: 'failed' });
    expect(renderMarkup()).not.toMatch(/role="alert"[^>]*>failed</);
  });

  // No jsdom here, so render EmptyState inside a probe (hooks need a render)
  // and call the real onDrop it returned.
  it('selects a dropped file by the path Electron resolves for it (#1896)', () => {
    const dropped = {} as File;
    const resolved = '/Users/someone/service.m4a';
    const mock = createMockSoundBuddy({ getPathForFile: (f) => (f === dropped ? resolved : '') });
    let tree: ReactNode = null;
    const Probe = () => {
      tree = EmptyState({ visible: true, selectedFilePath: null, status: 'idle' });
      return tree;
    };
    renderToString(createElement(ElectronContext.Provider, { value: mock.api }, createElement(Probe)));

    const find = (node: ReactNode): ReactElement<{ id?: string; children?: ReactNode; onDrop?: (e: unknown) => void }> | undefined => {
      if (!isValidElement<{ id?: string; children?: ReactNode }>(node)) return undefined;
      if (node.props.id === 'file-dropzone') return node;
      return [node.props.children].flat().map(find).find(Boolean);
    };
    find(tree)!.props.onDrop!({ preventDefault: () => {}, dataTransfer: { files: [dropped] } });

    expect(useAnalysisStore.getState().selectedFilePath).toBe(resolved);
  });

  it('refuses a picked file Sound Buddy cannot analyze, keeping the earlier pick (#1897)', async () => {
    useAnalysisStore.setState({ selectedFilePath: '/Users/someone/service.m4a' });
    const mock = createMockSoundBuddy({ openFileDialog: async () => '/Users/someone/notes.txt' });
    let tree: ReactNode = null;
    const Probe = () => {
      tree = EmptyState({ visible: true, selectedFilePath: null, status: 'idle' });
      return tree;
    };
    renderToString(createElement(ElectronContext.Provider, { value: mock.api }, createElement(Probe)));

    const find = (node: ReactNode): ReactElement<{ id?: string; children?: ReactNode; onClick?: () => void }> | undefined => {
      if (!isValidElement<{ id?: string; children?: ReactNode }>(node)) return undefined;
      if (node.props.id === 'file-dropzone') return node;
      return [node.props.children].flat().map(find).find(Boolean);
    };
    find(tree)!.props.onClick!();
    await new Promise((r) => setTimeout(r, 0));

    expect(useAnalysisStore.getState().fileNotice).toContain('notes.txt');
    expect(useAnalysisStore.getState().selectedFilePath).toBe('/Users/someone/service.m4a');
  });

  it('shows the picked filename and enables Analyze once a file is selected', () => {
    useAnalysisStore.setState({ selectedFilePath: '/fake/path/silence.wav' });

    const html = renderMarkup();

    expect(html).toContain('dropzone loaded');
    expect(html).toContain('silence.wav');
    expect(html).not.toMatch(/id="analyze-btn"[^>]*disabled/);
    expect(html).toContain('>Analyze<');
  });

  it('disables Analyze while a run is in flight', () => {
    useAnalysisStore.setState({ selectedFilePath: '/fake/path/silence.wav', status: 'analyzing' });

    const html = renderMarkup();

    expect(html).toMatch(/id="analyze-btn"[^>]*disabled/);
  });

  it('shows "Re-analyze" once status is done', () => {
    useAnalysisStore.setState({ selectedFilePath: '/fake/path/silence.wav', status: 'done' });

    const html = renderMarkup();

    expect(html).toContain('>Re-analyze<');
  });

  it('hides the empty state and renders the full report card once currentAnalysis lands', () => {
    useAnalysisStore.setState({ currentAnalysis: ANALYSIS, status: 'done' });

    const html = renderMarkup();

    expect(html).toMatch(/id="rc-empty"[^>]*style="display:none"/);
    expect(html).toContain('id="rc-content"');
    expect(html).toContain('silence.wav');
    expect(html).toContain('rc-contenttype speech');
    expect(html).toContain('rc-bands-section');
    expect(html).toContain('rc-phase-doubling');
    expect(html).toContain('rc-build-guide-link');
  });

  it('shows the channel note for a multichannel file with one live channel, and none for a plain file (#1867)', () => {
    useAnalysisStore.setState({ currentAnalysis: ANALYSIS, status: 'done' });
    expect(renderMarkup()).not.toContain('id="rc-channel-note"');

    useAnalysisStore.setState({
      currentAnalysis: {
        ...ANALYSIS,
        channels: {
          count: 6,
          layout: '5.1',
          active: [2],
          mode: 'mono',
          perChannel: [1, 2, 3, 4, 5, 6].map((index) => ({ index, rmsDbfs: -20, peakDbfs: -8, active: index === 2 })),
        },
      },
      status: 'done',
    });
    const html = renderMarkup();
    const note = html.match(/id="rc-channel-note"[^>]*>([^<]*)</);
    expect(note).not.toBeNull();
    expect(note?.[1].match(/\d+/g)?.map(Number)).toEqual([2, 6]);
  });

  it('renders the live-capture card from liveSource when there is no currentAnalysis', () => {
    useAnalysisStore.setState({
      liveSource: {
        filename: 'Live capture — Main (window #1)',
        rms: -18,
        peak: -6,
        dynamicRange: null,
        clipping: false,
        centroid: 1200,
        bands: { subBass: -20, bass: -18, lowMid: -22, mid: -16, highMid: -25, presence: -30, brilliance: -35 },
      },
    });

    const html = renderMarkup();

    expect(html).toContain('Live capture — Main (window #1)');
    expect(html).toContain('id="rc-content"');
    // liveSource carries no curve, so the troubleshooting section renders nothing (#862).
    expect(html).not.toContain('rc-troubleshooting-section');
  });

  it('shows the No signal state instead of a grade for a live source with no signal', () => {
    const calls: string[] = [];
    (globalThis as unknown as { window: { grading: unknown } }).window.grading = {
      ...gradingMock,
      computeGrade: () => { calls.push('grade'); return 'A'; },
      computeScore: () => { calls.push('score'); return 99; },
    };
    useAnalysisStore.setState({
      liveSource: {
        filename: 'Live capture — Room (window #1)', rms: -240, peak: -240, dynamicRange: null, clipping: false, centroid: 1000,
        bands: { subBass: -120, bass: -120, lowMid: -120, mid: -120, highMid: -120, presence: -120, brilliance: -120 },
        noSignal: true,
      },
    });

    const html = renderMarkup();

    expect(html).toMatch(/id="rc-no-signal"[^>]*role="status"/);
    expect(html).not.toContain('id="rc-ring"');
    expect(html).not.toContain('id="rc-content"');
    expect(html).toMatch(/id="rc-empty"[^>]*style="display:none"/);
    expect(calls).toEqual([]);
  });

  it('still grades a silent file analysis as before (the gate is live only)', () => {
    const silentBands = { subBass: -120, bass: -120, lowMid: -120, mid: -120, highMid: -120, presence: -120, brilliance: -120 };
    useAnalysisStore.setState({
      currentAnalysis: {
        ...ANALYSIS,
        sox: { ...ANALYSIS.sox, rmsDbfs: -240, peakDbfs: -240, maximumAmplitude: 0, minimumAmplitude: 0, rmsAmplitude: 0 },
        spectrum: { ...ANALYSIS.spectrum, bands: silentBands },
      },
    });

    const html = renderMarkup();

    expect(html).toContain('id="rc-ring"');
    expect(html).not.toContain('id="rc-no-signal"');
  });

  it('does not show the No signal state for a graded live source', () => {
    useAnalysisStore.setState({
      liveSource: { filename: 'Live capture — Main (window #1)', rms: -45, peak: -30, dynamicRange: null, clipping: false, centroid: 1, bands: {} },
    });

    const html = renderMarkup();

    expect(html).not.toContain('id="rc-no-signal"');
    expect(html).toContain('id="rc-ring"');
  });

  it('currentAnalysis wins over liveSource when both are present', () => {
    useAnalysisStore.setState({
      currentAnalysis: ANALYSIS,
      liveSource: { filename: 'Live capture — Main (window #1)', rms: -1, peak: -1, dynamicRange: null, clipping: false, centroid: 1, bands: {} },
    });

    const html = renderMarkup();

    expect(html).toContain('silence.wav');
    expect(html).not.toContain('Live capture');
  });

  it('renders the frozen history card when only historySummary is present', () => {
    useAnalysisStore.setState({
      historySummary: {
        sourceFilename: 'sermon.wav',
        date: '2026-07-01T09:00:00.000Z',
        gradeLetter: 'B',
        score: 84,
        recordingType: 'Music',
        topFixes: ['Reduce low mids'],
      },
    });

    const html = renderMarkup();

    expect(html).toMatch(/id="rc-empty"[^>]*style="display:none"/);
    expect(html).toContain('id="rc-content"');
    expect(html).toContain('sermon.wav');
    expect(html).toContain('Reduce low mids');
    expect(html).not.toContain('rc-metrics-section');
    expect(html).not.toContain('rc-why-section');
    expect(html).not.toContain('rc-bands-section');
    expect(html).not.toContain('rc-frames-section');
    expect(html).not.toContain('rc-profile-section');
  });

  it('a real analysis wins over a stale historySummary', () => {
    useAnalysisStore.setState({
      currentAnalysis: ANALYSIS,
      historySummary: { sourceFilename: 'old.wav', date: '2026-01-01T00:00:00.000Z', gradeLetter: 'C', score: 60, recordingType: 'Music', topFixes: [] },
    });

    const html = renderMarkup();

    expect(html).toContain('silence.wav');
    expect(html).not.toContain('old.wav');
  });

  it('renders the tonal-balance section when an ideal profile and usable curve are both present', () => {
    const curveAnalysis = {
      ...ANALYSIS,
      spectrum: { ...ANALYSIS.spectrum, curve: { freqs: [100, 200, 300], db: [-10, -12, -14] } },
    };
    useAnalysisStore.setState({ currentAnalysis: curveAnalysis });
    useSpectrumStore.setState({ idealProfile: { label: 'Flat / neutral', dbOffsets: [-10, -12, -14] }, isAutoProfile: true });

    const html = renderMarkup();

    expect(html).toContain('rc-profile-section');
    expect(html).toContain('Flat / neutral');
  });

  it('shows the "vs. last time" delta on the fresh file-analysis card when prevSummary is set (#259)', () => {
    useAnalysisStore.setState({
      currentAnalysis: ANALYSIS,
      prevSummary: makeSummary({ score: 83, gradeLetter: 'B' }),
    });

    const html = renderMarkup();

    expect(html).toContain('id="rc-delta"');
    expect(html).toContain('+9 pts vs. last service (B → A)');
  });

  it('omits the delta on a first-ever analysis (no prevSummary, AC2)', () => {
    useAnalysisStore.setState({ currentAnalysis: ANALYSIS, prevSummary: null });

    const html = renderMarkup();

    expect(html).not.toContain('rc-delta');
  });

  it('shows the delta on the frozen history card from its stored score/letter', () => {
    useAnalysisStore.setState({
      historySummary: {
        sourceFilename: 'sermon.wav',
        date: '2026-07-01T09:00:00.000Z',
        gradeLetter: 'A',
        score: 92,
        recordingType: 'Music',
        topFixes: [],
      },
      prevSummary: makeSummary({ score: 83, gradeLetter: 'B' }),
    });

    const html = renderMarkup();

    expect(html).toContain('id="rc-delta"');
    expect(html).toContain('+9 pts vs. last service (B → A)');
  });

  it('never shows a delta on a live-capture card, even with prevSummary set (source-type gate)', () => {
    useAnalysisStore.setState({
      liveSource: {
        filename: 'Live capture — Main (window #1)',
        rms: -18,
        peak: -6,
        dynamicRange: null,
        clipping: false,
        centroid: 1200,
        bands: { subBass: -20, bass: -18, lowMid: -22, mid: -16, highMid: -25, presence: -30, brilliance: -35 },
      },
      prevSummary: makeSummary({ score: 83, gradeLetter: 'B' }),
    });

    const html = renderMarkup();

    expect(html).not.toContain('rc-delta');
  });

  it('renders the score-circle metric rows', () => {
    useAnalysisStore.setState({ currentAnalysis: ANALYSIS, status: 'done' });

    const html = renderMarkup();

    expect(html).toContain('rc-metric-rows');
    expect(html).not.toContain('metric-table');
  });

  it('keeps the metric rows while settings are still null/loading', () => {
    useAnalysisStore.setState({ currentAnalysis: ANALYSIS, status: 'done' });
    useSettingsStore.setState({ settings: null });

    const html = renderMarkup();

    expect(html).toContain('rc-metric-rows');
    expect(html).not.toContain('metric-table');
  });
});

describe('ReportCardIsland — troubleshooting section (#862)', () => {
  it('renders the section from a curve that fires a harshness rule, keeping every grading section', () => {
    const firingAnalysis = {
      ...ANALYSIS,
      spectrum: { ...ANALYSIS.spectrum, curve: { freqs: TROUBLESHOOT_FREQS, db: FIRING_DB } },
    };
    useAnalysisStore.setState({ currentAnalysis: firingAnalysis, status: 'done' });

    const html = renderMarkup();

    expect(html).toContain('id="rc-troubleshooting-section"');
    expect(html).toContain('The mix reads as Quacky/harsh');
    expect(html).toContain('Cut 2–4 kHz to tame it.');
    // supplements, not replaces — the grading sections still render.
    expect(html).toContain('id="rc-metrics-section"');
    expect(html).toContain('id="rc-recommendations"');
  });

  it('omits the section when the analysis carries no curve', () => {
    useAnalysisStore.setState({ currentAnalysis: ANALYSIS, status: 'done' });

    const html = renderMarkup();

    expect(html).not.toContain('rc-troubleshooting-section');
  });

  it('renders the calm empty-state message when a usable curve fires no rules (#863)', () => {
    const noHitAnalysis = {
      ...ANALYSIS,
      spectrum: { ...ANALYSIS.spectrum, curve: { freqs: TROUBLESHOOT_FREQS, db: NO_HIT_DB } },
    };
    useAnalysisStore.setState({ currentAnalysis: noHitAnalysis, status: 'done' });

    const html = renderMarkup();

    // The full card renders without throwing; the empty state surfaces the calm
    // message and no error.
    expect(html).toContain('id="rc-content"');
    expect(html).toContain('id="rc-troubleshooting-section"');
    expect(html).toContain('id="rc-troubleshooting-empty"');
    expect(html).toContain(TROUBLESHOOTING_EMPTY_MESSAGE);
  });
});

describe('ReportCardIsland — contextual tool links (#545)', () => {
  it('no feedback peak: shows the Build Guide link and hides the Ring-Out callout', () => {
    useAnalysisStore.setState({ currentAnalysis: ANALYSIS, status: 'done' });

    const html = renderMarkup();

    expect(html).toContain('rc-build-guide-btn');
    expect(html).not.toContain('rc-feedback-ringout');
  });

  it('feedback peak detected: shows the Ring-Out callout with the detected class', () => {
    useAnalysisStore.setState({ currentAnalysis: ANALYSIS, status: 'done' });
    const realFeedbackRingout = require('../feedback-ringout-state.js');
    (globalThis as { window?: { feedbackRingout?: typeof feedbackRingoutMock } }).window!.feedbackRingout = {
      ...feedbackRingoutMock,
      detectFeedbackSignal: () => ({ freq: 2000, prominence: 12 }),
      reportCardCallout: realFeedbackRingout.reportCardCallout,
    };

    const html = renderMarkup();

    expect(html).toContain('rc-feedback-ringout');
    expect(html).toContain('pd-launch detected');
  });

  it('settings null/loading keeps contextual links enabled', () => {
    useAnalysisStore.setState({ currentAnalysis: ANALYSIS, status: 'done' });
    useSettingsStore.setState({ settings: null });

    const html = renderMarkup();

    expect(html).toContain('rc-build-guide-btn');
    expect(html).not.toContain('rc-feedback-ringout');
  });
});

describe('ReportCardIsland — handoff note (#267)', () => {
  it('leaves the note input disabled on a fresh card before the save round trip resolves', () => {
    useAnalysisStore.setState({ currentAnalysis: ANALYSIS, status: 'done', lastSavedSummaryFile: null });

    const html = renderMarkup();

    expect(html).toMatch(/id="rc-note-input"[^>]*disabled=""/);
  });

  it('enables the note input once lastSavedSummaryFile is set', () => {
    useAnalysisStore.setState({ currentAnalysis: ANALYSIS, status: 'done', lastSavedSummaryFile: 'x.json' });

    const html = renderMarkup();

    expect(html).not.toMatch(/id="rc-note-input"[^>]*disabled=""/);
  });

  it('renders a saved note as read-only text on the frozen history card', () => {
    useAnalysisStore.setState({
      historySummary: {
        sourceFilename: 'sermon.wav',
        date: '2026-07-01T09:00:00.000Z',
        gradeLetter: 'B',
        score: 84,
        recordingType: 'Music',
        topFixes: ['Reduce low mids'],
        note: 'board tech was out',
      },
    });

    const html = renderMarkup();

    expect(html).toContain('id="rc-note-text"');
    expect(html).toContain('board tech was out');
    expect(html).not.toContain('id="rc-note-input"');
  });

  it('omits the note paragraph on a history card with no saved note', () => {
    useAnalysisStore.setState({
      historySummary: {
        sourceFilename: 'sermon.wav',
        date: '2026-07-01T09:00:00.000Z',
        gradeLetter: 'B',
        score: 84,
        recordingType: 'Music',
        topFixes: [],
      },
    });

    const html = renderMarkup();

    expect(html).not.toContain('id="rc-note-text"');
  });
});

describe('ReportCardIsland — "save this mix as your target" CTA (#263)', () => {
  const CURVE_ANALYSIS = {
    ...ANALYSIS,
    spectrum: { ...ANALYSIS.spectrum, curve: { freqs: [100, 200, 300], db: [-10, -12, -14] } },
  };

  afterEach(() => {
    gradingMock.computeGrade = () => 'A';
  });

  it('shows the CTA for an A grade with a usable curve', () => {
    useAnalysisStore.setState({ currentAnalysis: CURVE_ANALYSIS, status: 'done' });

    const html = renderMarkup();

    expect(html).toContain('id="rc-save-target"');
    expect(html).toContain('Save this mix’s tone as your target');
  });

  it('flips to the saved/disabled state once the matching custom profile is active', () => {
    useAnalysisStore.setState({ currentAnalysis: CURVE_ANALYSIS, status: 'done' });
    useSpectrumStore.setState({
      idealProfile: {
        id: 'strongmix-silence', source: 'custom', label: 'Target from silence', dbOffsets: [-10, -12, -14],
      } as unknown as { label: string; dbOffsets: number[] },
    });

    const html = renderMarkup();

    expect(html).toContain('Saved as a target curve');
    expect(html).toMatch(/id="rc-save-target-btn"[^>]*disabled=""/);
  });

  it('hides the CTA for a C-or-below grade', () => {
    gradingMock.computeGrade = () => 'C';
    useAnalysisStore.setState({ currentAnalysis: CURVE_ANALYSIS, status: 'done' });

    const html = renderMarkup();

    expect(html).not.toContain('id="rc-save-target"');
  });

  it('hides the CTA for an A grade with no usable curve', () => {
    useAnalysisStore.setState({ currentAnalysis: ANALYSIS, status: 'done' });

    const html = renderMarkup();

    expect(html).not.toContain('id="rc-save-target"');
  });
});
