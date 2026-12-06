// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, afterEach, vi } from 'vitest';
import { createAnalysisStore, useAnalysisStore } from './analysisStore';
import { createMockSoundBuddy } from '../mock-sound-buddy';
import type { AnalysisPayloadDto, AnalysisSummary, AnalyzeFileResult } from '../../../electron/ipc/api';
import type { ReportCardSource } from '../report-card';

// A complete contract-shaped analyze-file payload (#748) so mock overrides
// compile against the now-typed AnalyzeFileResult.data.
function makePayload(): AnalysisPayloadDto {
  return {
    filePath: '/path/to/file.wav',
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
    ffprobe: {
      format: {
        filename: '/path/to/file.wav',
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
    spectrum: {
      bands: {
        subBass: -30,
        bass: -22,
        lowMid: -18,
        mid: -16,
        highMid: -18,
        presence: -20,
        brilliance: -24,
      },
      spectralCentroid: 1200,
      spectralRolloff85: 4800,
      dynamicRange: 12,
    },
    loudness: { integratedLufs: -20, loudnessRange: 5, truePeakDbtp: -1 },
  };
}

// Full contract-shaped literals for the now-typed historySummary/liveSource/
// prevSummary store fields (#748).
function makeSummary(overrides: Partial<AnalysisSummary> = {}): AnalysisSummary {
  return {
    date: '2026-01-01T00:00:00.000Z',
    sourceFilename: 'sermon.wav',
    gradeLetter: 'B',
    score: 80,
    recordingType: 'Full Mix',
    topFixes: ['Tighten low end'],
    ...overrides,
  };
}

function makeLiveSource(filename: string): ReportCardSource {
  return {
    filename,
    rms: -18,
    peak: -6,
    dynamicRange: null,
    clipping: false,
    centroid: 1200,
    bands: { subBass: -30, bass: -22, lowMid: -18, mid: -16, highMid: -18, presence: -20, brilliance: -24 },
  };
}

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
});

describe('createAnalysisStore', () => {
  it('starts with a fresh, idle state', () => {
    const mock = createMockSoundBuddy();
    const store = createAnalysisStore(() => mock.api);

    expect(store.getState().currentAnalysis).toBeNull();
    expect(store.getState().isAnalyzing).toBe(false);
    expect(store.getState().status).toBe('idle');
    expect(store.getState().analysisProgress).toBeNull();
    expect(store.getState().analysisError).toBeNull();
    expect(store.getState().selectedFilePath).toBeNull();
    expect(store.getState().historySummary).toBeNull();
    expect(store.getState().liveSource).toBeNull();
    expect(store.getState().prevSummary).toBeNull();
    expect(store.getState().lastSavedSummaryFile).toBeNull();
  });

  it('runs the startAnalysis lifecycle to completion', async () => {
    const mock = createMockSoundBuddy({
      analyzeFile: async (opts) => {
        mock.calls.push({ method: 'analyzeFile', args: [opts] });
        return { success: true, data: makePayload() };
      },
    });
    const store = createAnalysisStore(() => mock.api);

    const pending = store.getState().startAnalysis('/path/to/file.wav');
    expect(store.getState().isAnalyzing).toBe(true);
    expect(store.getState().status).toBe('analyzing');

    await pending;

    expect(store.getState().currentAnalysis).toEqual(makePayload());
    expect(store.getState().isAnalyzing).toBe(false);
    expect(store.getState().status).toBe('done');
    expect(store.getState().analysisError).toBeNull();
    expect(mock.calls).toContainEqual({
      method: 'analyzeFile',
      args: [{ filePath: '/path/to/file.wav' }],
    });
  });

  it('a successful startAnalysis clears a stale history summary', async () => {
    const mock = createMockSoundBuddy({
      analyzeFile: async () => ({ success: true, data: makePayload() }),
    });
    const store = createAnalysisStore(() => mock.api);
    store.setState({ historySummary: makeSummary({ sourceFilename: 'old.wav' }) });

    await store.getState().startAnalysis('/path/to/file.wav');

    expect(store.getState().historySummary).toBeNull();
  });

  it('shows the engine message for a known failure (#1897)', async () => {
    const engineMessage = 'Sound Buddy could not read the audio in this file.';
    const mock = createMockSoundBuddy({
      analyzeFile: async () => ({ success: false, error: engineMessage, code: 'decode_failed' }),
    });
    const store = createAnalysisStore(() => mock.api);

    await store.getState().startAnalysis('/path/to/file.wav');

    expect(store.getState().isAnalyzing).toBe(false);
    expect(store.getState().status).toBe('error');
    expect(store.getState().analysisError).toBe(engineMessage);
    expect(store.getState().currentAnalysis).toBeNull();
  });

  it('never shows raw tool output for an unknown failure (#1897)', async () => {
    const mock = createMockSoundBuddy({
      analyzeFile: async () => ({ success: false, error: 'sox exploded at /path/to' }),
    });
    const store = createAnalysisStore(() => mock.api);

    await store.getState().startAnalysis('/path/to/file.wav');

    expect(store.getState().status).toBe('error');
    expect(store.getState().analysisError).not.toContain('sox exploded');
    expect(store.getState().analysisError).toContain('file.wav');
  });

  it('leaves no grade from an earlier file when the next one fails (#1897)', async () => {
    const mock = createMockSoundBuddy({
      analyzeFile: async () => ({ success: false, error: 'Could not read.', code: 'decode_failed' }),
    });
    const store = createAnalysisStore(() => mock.api);
    store.setState({ currentAnalysis: makePayload(), historySummary: makeSummary({ sourceFilename: 'old.wav' }) });

    await store.getState().startAnalysis('/path/to/bad.m4a');

    expect(store.getState().currentAnalysis).toBeNull();
    expect(store.getState().historySummary).toBeNull();
  });

  it('explains a failure envelope that has no error string', async () => {
    const mock = createMockSoundBuddy({
      analyzeFile: async () => ({ success: false }),
    });
    const store = createAnalysisStore(() => mock.api);

    await store.getState().startAnalysis('/path/to/file.wav');

    expect(store.getState().isAnalyzing).toBe(false);
    expect(store.getState().analysisError).toContain('file.wav');
  });

  it('treats a cancelled envelope as not an error', async () => {
    const mock = createMockSoundBuddy({
      analyzeFile: async () => ({ success: false, cancelled: true }),
    });
    const store = createAnalysisStore(() => mock.api);

    await store.getState().startAnalysis('/path/to/file.wav');

    expect(store.getState().isAnalyzing).toBe(false);
    expect(store.getState().status).toBe('cancelled');
    expect(store.getState().analysisError).toBeNull();
  });

  it('keeps analyzing when a second file supersedes the first, so the earlier run cannot end the newer one (#1895)', async () => {
    const pending: Array<(r: AnalyzeFileResult) => void> = [];
    const mock = createMockSoundBuddy({
      analyzeFile: () => new Promise((resolve) => { pending.push(resolve); }),
    });
    const store = createAnalysisStore(() => mock.api);

    const first = store.getState().startAnalysis('/path/to/first.wav');
    const second = store.getState().startAnalysis('/path/to/second.wav');
    pending[0]({ success: false, cancelled: true });
    await first;
    expect(store.getState().status).toBe('analyzing');
    expect(store.getState().isAnalyzing).toBe(true);

    pending[1]({ success: false });
    await second;
    expect(store.getState().status).toBe('error');
    expect(store.getState().analysisError).toContain('second.wav');
  });

  it('numbers each run, so a run that supersedes another still counts as a new start (#1895)', () => {
    const mock = createMockSoundBuddy({ analyzeFile: () => new Promise(() => {}) });
    const store = createAnalysisStore(() => mock.api);
    void store.getState().startAnalysis('/path/to/first.wav');
    const first = store.getState().analysisRun;
    void store.getState().startAnalysis('/path/to/second.wav');
    expect(store.getState().status).toBe('analyzing');
    expect(store.getState().analysisRun).not.toBe(first);
  });

  it('ignores a superseded run that throws (#1895)', async () => {
    const pending: Array<(e: Error) => void> = [];
    const mock = createMockSoundBuddy({
      analyzeFile: () => new Promise((_, reject) => { pending.push(reject); }),
    });
    const store = createAnalysisStore(() => mock.api);

    const first = store.getState().startAnalysis('/path/to/first.wav');
    void store.getState().startAnalysis('/path/to/second.wav');
    pending[0](new Error('aborted'));
    await first;
    expect(store.getState().status).toBe('analyzing');
  });

  it('captures a rejected IPC promise as a readable error (#1897)', async () => {
    const mock = createMockSoundBuddy({
      analyzeFile: () => Promise.reject(new Error('spawn failed')),
    });
    const store = createAnalysisStore(() => mock.api);

    await store.getState().startAnalysis('/path/to/file.wav');

    expect(store.getState().isAnalyzing).toBe(false);
    expect(store.getState().status).toBe('error');
    expect(store.getState().analysisError).not.toContain('spawn failed');
    expect(store.getState().analysisError).toContain('file.wav');
  });

  it('logs a rejected IPC promise instead of dropping it (#1897)', async () => {
    const err = new Error('spawn failed');
    const store = createAnalysisStore(() => createMockSoundBuddy({ analyzeFile: () => Promise.reject(err) }).api);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    await store.getState().startAnalysis('/path/to/file.wav');

    expect(logged).toHaveBeenCalledWith(expect.any(String), err);
    logged.mockRestore();
  });

  it('accepts a supported file, selecting it and clearing an earlier notice (#1897)', () => {
    const store = createAnalysisStore(() => createMockSoundBuddy().api);
    store.setState({ fileNotice: 'old notice' });

    expect(store.getState().acceptFile('/a/service.m4a')).toBe(true);
    expect(store.getState().fileNotice).toBeNull();
    expect(store.getState().selectedFilePath).toBe('/a/service.m4a');
  });

  it('refuses an unsupported file with a notice, leaving the selected file alone (#1897)', () => {
    const store = createAnalysisStore(() => createMockSoundBuddy().api);
    store.getState().selectFile('/a/service.m4a');

    expect(store.getState().acceptFile('/a/notes.txt')).toBe(false);
    expect(store.getState().fileNotice).toContain('notes.txt');
    expect(store.getState().selectedFilePath).toBe('/a/service.m4a');
    expect(store.getState().status).toBe('idle');
  });

  it('refuses a drop that carried no file (#1897)', () => {
    const store = createAnalysisStore(() => createMockSoundBuddy().api);

    expect(store.getState().acceptFile(null)).toBe(false);
    expect(store.getState().fileNotice).not.toBeNull();
  });

  it('clears a notice when an analysis starts from any entry point (#1897)', () => {
    const store = createAnalysisStore(() => createMockSoundBuddy({ analyzeFile: () => new Promise(() => {}) }).api);
    store.setState({ fileNotice: 'old notice' });

    void store.getState().startAnalysis('/a/service.m4a');

    expect(store.getState().fileNotice).toBeNull();
  });

  it('clears stale progress/error state when a new run starts', () => {
    const mock = createMockSoundBuddy({
      analyzeFile: () => new Promise(() => {}),
    });
    const store = createAnalysisStore(() => mock.api);

    store.setState({ analysisError: 'old error', analysisProgress: { status: 'running' } });

    store.getState().startAnalysis('/path/to/file.wav');

    expect(store.getState().analysisError).toBeNull();
    expect(store.getState().analysisProgress).toBeNull();
  });

  it('delegates cancelAnalysis to the api', async () => {
    const mock = createMockSoundBuddy();
    const store = createAnalysisStore(() => mock.api);

    await store.getState().cancelAnalysis();

    expect(mock.calls).toContainEqual({ method: 'cancelAnalysis', args: [] });
  });

  it('binds progress and result IPC events', () => {
    const mock = createMockSoundBuddy();
    const store = createAnalysisStore(() => mock.api);
    store.setState({ isAnalyzing: true });

    store.getState().bindIpcEvents();

    mock.emit('onAnalysisProgress', { status: 'running', stage: 'spectrum' });
    expect(store.getState().analysisProgress).toEqual({ status: 'running', stage: 'spectrum' });

    mock.emit('onAnalysisResult', { grade: 'A' });
    expect(store.getState().currentAnalysis).toEqual({ grade: 'A' });
    expect(store.getState().isAnalyzing).toBe(false);
  });

  it('binds the default hook to the window preload bridge', async () => {
    const mock = createMockSoundBuddy({
      analyzeFile: async (opts) => {
        mock.calls.push({ method: 'analyzeFile', args: [opts] });
        return { success: true, data: makePayload() };
      },
    });
    (globalThis as { window?: unknown }).window = { soundBuddy: mock.api };

    await useAnalysisStore.getState().startAnalysis('/path/to/file.wav');

    expect(mock.calls).toContainEqual({
      method: 'analyzeFile',
      args: [{ filePath: '/path/to/file.wav' }],
    });
  });

  it('selectFile sets the selected file path', () => {
    const mock = createMockSoundBuddy();
    const store = createAnalysisStore(() => mock.api);

    store.getState().selectFile('/path/to/file.wav');

    expect(store.getState().selectedFilePath).toBe('/path/to/file.wav');
  });

  it('clearAnalysis nulls the analysis + selected file and resets status to idle', () => {
    const mock = createMockSoundBuddy();
    const store = createAnalysisStore(() => mock.api);
    store.setState({
      currentAnalysis: makePayload(),
      selectedFilePath: '/path/to/file.wav',
      status: 'done',
    });

    store.getState().clearAnalysis();

    expect(store.getState().currentAnalysis).toBeNull();
    expect(store.getState().selectedFilePath).toBeNull();
    expect(store.getState().status).toBe('idle');
  });

  it('clearAnalysis also resets prevSummary to null (#259)', () => {
    const mock = createMockSoundBuddy();
    const store = createAnalysisStore(() => mock.api);
    store.setState({ prevSummary: makeSummary({ score: 83, gradeLetter: 'B' }) });

    store.getState().clearAnalysis();

    expect(store.getState().prevSummary).toBeNull();
  });

  it('clearAnalysis leaves historySummary/liveSource untouched (callers clear those separately)', () => {
    const mock = createMockSoundBuddy();
    const store = createAnalysisStore(() => mock.api);
    store.setState({ historySummary: makeSummary({ sourceFilename: 'x.wav' }), liveSource: makeLiveSource('live') });

    store.getState().clearAnalysis();

    expect(store.getState().historySummary).toEqual(makeSummary({ sourceFilename: 'x.wav' }));
    expect(store.getState().liveSource).toEqual(makeLiveSource('live'));
  });

  it('setHistorySummary stores a Recent Services record', () => {
    const mock = createMockSoundBuddy();
    const store = createAnalysisStore(() => mock.api);

    store.getState().setHistorySummary(makeSummary({ sourceFilename: 'sermon.wav' }));
    expect(store.getState().historySummary).toEqual(makeSummary({ sourceFilename: 'sermon.wav' }));

    store.getState().setHistorySummary(null);
    expect(store.getState().historySummary).toBeNull();
  });

  it('setHistorySummary resets lastSavedSummaryFile — the note field is add-at-save-time only (#267)', () => {
    const mock = createMockSoundBuddy();
    const store = createAnalysisStore(() => mock.api);
    store.setState({ lastSavedSummaryFile: 'x.json' });

    store.getState().setHistorySummary(makeSummary({ sourceFilename: 'sermon.wav' }));

    expect(store.getState().lastSavedSummaryFile).toBeNull();
  });

  it('clearAnalysis also resets lastSavedSummaryFile (#267)', () => {
    const mock = createMockSoundBuddy();
    const store = createAnalysisStore(() => mock.api);
    store.setState({ lastSavedSummaryFile: 'x.json' });

    store.getState().clearAnalysis();

    expect(store.getState().lastSavedSummaryFile).toBeNull();
  });

  it('clearAnalysis also drops a file notice, so Clear leaves nothing stale (#1897)', () => {
    const store = createAnalysisStore(() => createMockSoundBuddy().api);
    store.setState({ fileNotice: 'old notice' });

    store.getState().clearAnalysis();

    expect(store.getState().fileNotice).toBeNull();
  });

  it('setLastSavedSummaryFile stores/clears the just-written record basename (#267)', () => {
    const mock = createMockSoundBuddy();
    const store = createAnalysisStore(() => mock.api);

    store.getState().setLastSavedSummaryFile('2026-07-20T18-00-00-000Z-a1b2c3d4.json');
    expect(store.getState().lastSavedSummaryFile).toBe('2026-07-20T18-00-00-000Z-a1b2c3d4.json');

    store.getState().setLastSavedSummaryFile(null);
    expect(store.getState().lastSavedSummaryFile).toBeNull();
  });

  it('setLiveSource stores the resolved live-capture report-card source', () => {
    const mock = createMockSoundBuddy();
    const store = createAnalysisStore(() => mock.api);

    store.getState().setLiveSource(makeLiveSource('Live capture — Main (window #1)'));
    expect(store.getState().liveSource).toEqual(makeLiveSource('Live capture — Main (window #1)'));

    store.getState().setLiveSource(null);
    expect(store.getState().liveSource).toBeNull();
  });

  it('setPrevSummary stores the previous persisted summary for the "vs. last time" delta (#259)', () => {
    const mock = createMockSoundBuddy();
    const store = createAnalysisStore(() => mock.api);

    store.getState().setPrevSummary(makeSummary({ score: 83, gradeLetter: 'B' }));
    expect(store.getState().prevSummary).toEqual(makeSummary({ score: 83, gradeLetter: 'B' }));

    store.getState().setPrevSummary(null);
    expect(store.getState().prevSummary).toBeNull();
  });

  describe('setAnalysisFromEvent', () => {
    it('sets currentAnalysis and clears a stale history summary for a stats event', () => {
      const mock = createMockSoundBuddy();
      const store = createAnalysisStore(() => mock.api);
      store.setState({ historySummary: makeSummary({ sourceFilename: 'old.wav' }) });

      store.getState().setAnalysisFromEvent({ type: 'stats', data: { score: 5 } });

      expect(store.getState().currentAnalysis).toEqual({ score: 5 });
      expect(store.getState().historySummary).toBeNull();
    });

    it.each([
      ['a non-stats type', { type: 'other', data: { score: 5 } }],
      ['a stats event with no data', { type: 'stats', data: null }],
      ['null', null],
    ])('ignores %s', (_label, evt) => {
      const mock = createMockSoundBuddy();
      const store = createAnalysisStore(() => mock.api);
      store.setState({ currentAnalysis: makePayload() });

      store.getState().setAnalysisFromEvent(evt);

      expect(store.getState().currentAnalysis).toEqual(makePayload());
    });
  });
});
