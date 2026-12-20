// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect } from 'vitest';
import {
  ASSIST_SYSTEM_PROMPT,
  MAX_ANSWER_CHARS,
  MAX_CONTEXT_CHANNELS,
  MAX_DIAGNOSIS_CHARS,
  MAX_PROMPT_CHARS,
  MAX_QUESTION_CHARS,
  MAX_SUMMARY_ENTRIES,
  COMPRESSION_FIRST_LINE,
  LABELS_HEADER,
  SUMMARY_GR_LINE,
  SUMMARY_HEADER,
  buildPrompt,
  capAnswer,
  parseAssistRequest,
} from './prompt';
import type { MixerAssistChannelContext, MixerAssistFeatureLabel, MixerAssistFeatureSummary, MixerAssistListenFeature, MixerAssistRequest } from '../ipc/api';

const VOX: MixerAssistChannelContext = {
  channel: 2,
  name: 'Vox 1',
  faderDb: -5,
  levelDbfs: -0.2,
  gainReductionDb: null,
  dynamics: { on: true, thresholdDb: -20, ratio: 4 },
  diagnosis: 'Input is clipping at the preamp.',
};

describe('parseAssistRequest', () => {
  it('accepts a typed question and keeps only the typed fields', () => {
    const parsed = parseAssistRequest({
      trigger: 'question',
      question: '  Why is Vox 1 flagged?  ',
      channels: [{ ...VOX, filePath: '/Users/op/Music/take.wav', notes: 'pastor mic is flaky', sceneName: 'Sunday AM' }],
      churchName: 'Grace Chapel',
      licenseKey: 'SB-LICENSE-1234',
      audio: [0.1, 0.2],
    });
    expect(parsed).toEqual({ trigger: 'question', question: 'Why is Vox 1 flagged?', channels: [VOX] });
  });

  it('accepts a typed anomaly with its issue and Sermon Quiet flag', () => {
    const issue = { key: 'clipping:2', kind: 'clipping', severity: 'issue', channel: 2, diagnosis: 'Input is clipping.' };
    expect(parseAssistRequest({ trigger: 'anomaly', issue, sermonQuiet: true, channels: [VOX] })).toEqual({
      trigger: 'anomaly',
      issue,
      sermonQuiet: true,
      channels: [VOX],
    });
  });

  it.each([
    null,
    'question',
    { trigger: 'poll' },
    { trigger: 'question', question: '   ', channels: [] },
    { trigger: 'question', question: 42, channels: [] },
    { trigger: 'anomaly', issue: { key: 'x', kind: 'mud', severity: 'issue', channel: 1, diagnosis: '' }, sermonQuiet: false, channels: [] },
    { trigger: 'anomaly', issue: { key: 'x', kind: 'clipping', severity: 'urgent', channel: 1, diagnosis: '' }, sermonQuiet: false, channels: [] },
    { trigger: 'anomaly', issue: null, sermonQuiet: false, channels: [] },
  ])('rejects the malformed request %p', (raw) => {
    expect(parseAssistRequest(raw)).toBeNull();
  });

  it('caps the question, the channel list and every string, and drops channels without a valid number', () => {
    const many = Array.from({ length: MAX_CONTEXT_CHANNELS + 4 }, (_, i) => ({ ...VOX, channel: i + 1, name: `N${'x'.repeat(40)}` }));
    const parsed = parseAssistRequest({
      trigger: 'question',
      question: 'q'.repeat(MAX_QUESTION_CHARS + 50),
      channels: [{ ...VOX, channel: 0 }, { ...VOX, channel: 2.5 }, 'junk', ...many],
    });
    expect(parsed?.trigger).toBe('question');
    expect(parsed && parsed.trigger === 'question' && parsed.question.length).toBe(MAX_QUESTION_CHARS);
    expect(parsed?.channels).toHaveLength(MAX_CONTEXT_CHANNELS);
    expect(parsed?.channels[0].name.length).toBeLessThanOrEqual(16);
  });

  it('turns non-finite or out-of-range numbers into null and strips control characters from text', () => {
    const parsed = parseAssistRequest({
      trigger: 'question',
      question: 'line one\nline two\u0007',
      channels: [{ ...VOX, name: 'Vo\u0000x', faderDb: Number.NaN, levelDbfs: 999, gainReductionDb: -3, dynamics: { on: 'yes', thresholdDb: 0, ratio: 4 }, diagnosis: 7 }],
    });
    expect(parsed).toEqual({
      trigger: 'question',
      question: 'line one line two',
      channels: [{ channel: 2, name: 'Vox', faderDb: null, levelDbfs: null, gainReductionDb: null, dynamics: null, diagnosis: null }],
    });
  });

  it('drops dynamics with an out-of-range threshold or ratio, and blanks a missing name or issue key', () => {
    const parsed = parseAssistRequest({
      trigger: 'anomaly',
      issue: { kind: 'clipping', severity: 'issue', channel: 2 },
      sermonQuiet: false,
      channels: [
        { ...VOX, name: undefined, dynamics: { on: true, thresholdDb: -500, ratio: 4 } },
        { ...VOX, channel: 3, dynamics: { on: true, thresholdDb: -10, ratio: 0.5 } },
      ],
    });
    expect(parsed?.channels.map((c) => [c.name, c.dynamics])).toEqual([
      ['', null],
      ['Vox 1', null],
    ]);
    expect(parsed?.trigger === 'anomaly' && parsed.issue).toEqual({ key: '', kind: 'clipping', severity: 'issue', channel: 2, diagnosis: '' });
  });

  it('treats a missing channel list as empty', () => {
    expect(parseAssistRequest({ trigger: 'question', question: 'hi' })).toEqual({ trigger: 'question', question: 'hi', channels: [] });
  });
});

describe('buildPrompt', () => {
  it('puts the instructions, the console readings and the question in one capped stdin prompt', () => {
    const prompt = buildPrompt({ trigger: 'question', question: 'Why is Vox 1 flagged?', channels: [VOX] });
    expect(prompt.system).toBe(ASSIST_SYSTEM_PROMPT);
    expect(prompt.user).toContain('Ch 02 "Vox 1": fader -5.0 dB, input peak -0.2 dBFS, compressor gain reduction unavailable, compressor on, threshold -20.0 dB, ratio 4.0:1');
    expect(prompt.user).toContain('Rule note: Input is clipping at the preamp.');
    expect(prompt.user).toContain('Operator question: Why is Vox 1 flagged?');
    expect(prompt.combined.startsWith(ASSIST_SYSTEM_PROMPT)).toBe(true);
    expect(prompt.combined).toContain(prompt.user);
  });

  it('frames an anomaly as a rule alert to explain, with unread values marked unavailable', () => {
    const prompt = buildPrompt({
      trigger: 'anomaly',
      issue: { key: 'clipping:2', kind: 'clipping', severity: 'issue', channel: 2, diagnosis: 'Input is clipping.' },
      sermonQuiet: false,
      channels: [{ ...VOX, faderDb: null, levelDbfs: null, gainReductionDb: 6, dynamics: { on: false, thresholdDb: -10, ratio: 2 }, diagnosis: null }],
    });
    expect(prompt.user).toContain('Rule alert (Issue): clipping on Ch 02 — Input is clipping.');
    expect(prompt.user).toContain('fader unavailable, input peak unavailable, compressor gain reduction 6.0 dB, compressor off');
    expect(prompt.user).not.toContain('Operator question');
  });

  it('names a room-level alert as the room and handles no channel readings', () => {
    const prompt = buildPrompt({
      trigger: 'anomaly',
      issue: { key: 'feedback-risk:room', kind: 'feedback-risk', severity: 'issue', channel: null, diagnosis: 'Room ring near 2.5 kHz.' },
      sermonQuiet: true,
      channels: [{ ...VOX, dynamics: null }],
    });
    expect(prompt.user).toContain('feedback-risk in the room');
    expect(prompt.user).toContain('dynamics not read');
    expect(buildPrompt({ trigger: 'question', question: 'hello', channels: [] }).user).toContain('No channel readings were included.');
  });

  it('never exceeds the prompt cap', () => {
    const channels = Array.from({ length: MAX_CONTEXT_CHANNELS }, (_, i) => ({ ...VOX, channel: i + 1, diagnosis: 'd'.repeat(240) }));
    const prompt = buildPrompt({ trigger: 'question', question: 'q'.repeat(MAX_QUESTION_CHARS), channels });
    expect(prompt.combined.length).toBeLessThanOrEqual(MAX_PROMPT_CHARS);
  });

  it('never carries audio, file paths, scene names, notes, church name or licence data', () => {
    const parsed = parseAssistRequest({
      trigger: 'question',
      question: 'What next?',
      channels: [{ ...VOX, filePath: '/Users/op/x.wav', sceneName: 'Easter', notes: 'secret note' }],
      churchName: 'Grace Chapel',
      license: 'SB-KEY',
      samples: [1, 2, 3],
    });
    const text = buildPrompt(parsed!).combined;
    for (const leaked of ['/Users/op', 'Easter', 'secret note', 'Grace Chapel', 'SB-KEY', '1,2,3']) expect(text).not.toContain(leaked);
  });
});

describe('capAnswer', () => {
  it('trims and caps the answer text', () => {
    expect(capAnswer('  short  ')).toBe('short');
    expect(capAnswer('a'.repeat(MAX_ANSWER_CHARS + 10))).toHaveLength(MAX_ANSWER_CHARS + 1);
  });
});

const LISTEN_MAIN: MixerAssistListenFeature = {
  source: 'main',
  position: 0,
  role: 'speech',
  crestDb: 12,
  psrDb: 10.5,
  plrDb: 14,
  lraDb: 5,
  spectralFlatness: 0.123,
  presenceToBodyDb: -3,
  lowToBodyDb: 2,
  mudToBodyDb: 1,
  transientDensityPerSec: 2,
};

const SUMMARY: MixerAssistFeatureSummary = {
  channels: [{ channel: 2, peakToAverageDb: 9 }],
  listen: [LISTEN_MAIN, { ...LISTEN_MAIN, source: 'room', position: 1, role: null, crestDb: null, spectralFlatness: null, transientDensityPerSec: null }],
  labels: [
    { channel: null, source: 'main', position: 1, role: 'speech', label: 'over-compressed', confidence: 'low' },
    { channel: null, source: 'main', position: 1, role: 'speech', label: 'harsh-from-over-compression', confidence: 'low' },
    { channel: 2, source: null, position: null, role: null, label: 'harsh', confidence: 'medium' },
  ],
};

function label(over: Partial<MixerAssistFeatureLabel>): MixerAssistFeatureLabel {
  return { channel: null, source: 'main', position: 0, role: 'speech', label: 'harsh', confidence: 'low', ...over };
}

const ANOMALY_ISSUE = { key: 'clipping:2', kind: 'clipping', severity: 'issue', channel: 2, diagnosis: 'Input is clipping.' } as const;

const PINNED_QUESTION_PROMPT = [
  ASSIST_SYSTEM_PROMPT,
  '',
  'Console readings (read only, from an X32/M32):',
  '- Ch 02 "Vox 1": fader -5.0 dB, input peak -0.2 dBFS, compressor gain reduction unavailable, compressor on, threshold -20.0 dB, ratio 4.0:1. Rule note: Input is clipping at the preamp.',
  'Operator question: Why is Vox 1 flagged?',
].join('\n');

const PINNED_ANOMALY_PROMPT = [
  ASSIST_SYSTEM_PROMPT,
  '',
  'Console readings (read only, from an X32/M32):',
  '- Ch 02 "Vox 1": fader -5.0 dB, input peak -0.2 dBFS, compressor gain reduction unavailable, compressor on, threshold -20.0 dB, ratio 4.0:1. Rule note: Input is clipping at the preamp.',
  'Rule alert (Issue): clipping on Ch 02 — Input is clipping.',
  'Explain in plain words what this likely means and the first thing to check.',
].join('\n');

const SECRETS = ['sk-ant-api03-ZZZZsecretZZZZ', 'Bearer abc.def.ghi-secret', 'CLAUDE_CODE_' + 'OAUTH_TOKEN=sk-ant-oat01-leak'];
const PRIVATE = ['/Users/x/y.wav', 'Easter Sunday AM', 'Pastor Dave lav', 'C:\\Users\\x\\take.wav', 'file:///Users/x/y.wav'];

function forgedSummary(value: unknown): Record<string, unknown> {
  const listenKeys = ['source', 'position', 'role', 'crestDb', 'psrDb', 'plrDb', 'lraDb', 'spectralFlatness', 'presenceToBodyDb', 'lowToBodyDb', 'mudToBodyDb', 'transientDensityPerSec'];
  const forged = { audio: value, samples: value, filePath: value, scene: value, sceneName: value, name: value, path: value };
  return {
    ...forged,
    channels: [
      { channel: value, peakToAverageDb: value, ...forged },
      { channel: 3, peakToAverageDb: value, ...forged },
    ],
    listen: [
      ...listenKeys.map((key) => ({ ...LISTEN_MAIN, [key]: value, ...forged })),
      { ...LISTEN_MAIN, position: 2, ...forged },
    ],
    labels: [
      { channel: value, label: 'harsh', confidence: 'low', ...forged },
      { channel: 4, label: value, confidence: 'low', ...forged },
      { channel: 4, label: 'harsh', confidence: value, ...forged },
      { channel: null, source: value, position: 0, role: 'speech', label: 'harsh', confidence: 'low', ...forged },
      { channel: null, source: 'main', position: value, role: 'speech', label: 'harsh', confidence: 'low', ...forged },
      { channel: null, source: 'main', position: 0, role: value, label: 'harsh', confidence: 'low', ...forged },
      { channel: 5, label: 'harsh', confidence: 'high', ...forged },
      { channel: null, source: 'main', position: 2, role: 'music', label: 'harsh-from-over-compression', confidence: 'low', ...forged },
    ],
  };
}

describe('flag mixerAssistFeatures off: nothing changes', () => {
  it('ignores a summary entirely and the prompt is byte-identical to the pinned text for both triggers', () => {
    const question = { trigger: 'question', question: 'Why is Vox 1 flagged?', channels: [VOX] };
    const anomaly = { trigger: 'anomaly', issue: ANOMALY_ISSUE, sermonQuiet: false, channels: [VOX] };
    for (const [raw, pinned] of [
      [question, PINNED_QUESTION_PROMPT],
      [anomaly, PINNED_ANOMALY_PROMPT],
    ] as const) {
      const plain = parseAssistRequest(raw);
      const withSummary = parseAssistRequest({ ...raw, summary: SUMMARY });
      const explicitOff = parseAssistRequest({ ...raw, summary: SUMMARY }, false);
      expect(withSummary).toEqual(plain);
      expect(explicitOff).toEqual(plain);
      expect(withSummary).not.toHaveProperty('summary');
      expect(buildPrompt(withSummary!).combined).toBe(pinned);
      expect(buildPrompt(explicitOff!).combined).toBe(pinned);
    }
  });

  it('rejects the harsh kind as an invalid request, as today', () => {
    const raw = { trigger: 'anomaly', issue: { ...ANOMALY_ISSUE, kind: 'harsh', severity: 'check' }, sermonQuiet: false, channels: [] };
    expect(parseAssistRequest(raw)).toBeNull();
    expect(parseAssistRequest(raw, false)).toBeNull();
    expect(parseAssistRequest(raw, true)).toMatchObject({ trigger: 'anomaly', issue: { kind: 'harsh', severity: 'check' } });
  });
});

describe('flag mixerAssistFeatures on: the derived feature summary', () => {
  it('keeps a typed summary on both triggers', () => {
    expect(parseAssistRequest({ trigger: 'question', question: 'Why?', channels: [], summary: SUMMARY }, true)).toEqual({ trigger: 'question', question: 'Why?', channels: [], summary: SUMMARY });
    expect(parseAssistRequest({ trigger: 'anomaly', issue: ANOMALY_ISSUE, sermonQuiet: false, channels: [], summary: SUMMARY }, true)).toEqual({
      trigger: 'anomaly',
      issue: ANOMALY_ISSUE,
      sermonQuiet: false,
      channels: [],
      summary: SUMMARY,
    });
  });

  it.each([undefined, null, 'summary', [SUMMARY], {}, { channels: 'x', listen: 7, labels: null }, { channels: [{ channel: 0 }], listen: [{ source: 'aux', position: 0 }], labels: [{ label: 'muddy', confidence: 'low' }] }])(
    'an absent, malformed or empty summary %p is just left off, never an error',
    (summary) => {
      const parsed = parseAssistRequest({ trigger: 'question', question: 'Why?', channels: [], summary }, true);
      expect(parsed).toEqual({ trigger: 'question', question: 'Why?', channels: [] });
      expect(buildPrompt(parsed!).user).not.toContain(SUMMARY_HEADER);
    }
  );

  it('caps every list at 8 and keeps only entries with a valid channel, position, source, label and confidence', () => {
    const many = Array.from({ length: MAX_SUMMARY_ENTRIES + 5 }, (_, i) => i);
    const parsed = parseAssistRequest(
      {
        trigger: 'question',
        question: 'Why?',
        channels: [],
        summary: {
          channels: ['junk', null, { channel: 2.5, peakToAverageDb: 3 }, { channel: 65, peakToAverageDb: 3 }, { channel: '2', peakToAverageDb: 3 }, ...many.map((i) => ({ channel: i + 1, peakToAverageDb: 3 }))],
          listen: [
            'junk',
            { ...LISTEN_MAIN, position: -1 },
            { ...LISTEN_MAIN, position: 64 },
            { ...LISTEN_MAIN, position: 1.5 },
            { ...LISTEN_MAIN, source: 'aux' },
            ...many.map((i) => ({ ...LISTEN_MAIN, position: i })),
          ],
          labels: [
            'junk',
            { channel: 0, label: 'harsh', confidence: 'low' },
            { channel: 2, label: 'muddy', confidence: 'low' },
            { channel: 2, label: 'harsh', confidence: 'certain' },
            ...many.map((i) => ({ channel: i + 1, label: 'harsh', confidence: 'high' })),
          ],
        },
      },
      true
    );
    expect(MAX_SUMMARY_ENTRIES).toBe(8);
    const summary = parsed?.summary;
    expect(summary?.channels.map((c) => c.channel)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(summary?.listen.map((l) => l.position)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(summary?.labels.map((l) => l.channel)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('accepts the edge of every range and nulls anything outside it, non-finite or not a number', () => {
    const edge = { ...LISTEN_MAIN, crestDb: 0, psrDb: -100, plrDb: 100, lraDb: 100, spectralFlatness: 1, presenceToBodyDb: -120, lowToBodyDb: 120, mudToBodyDb: 0, transientDensityPerSec: 1000 };
    const out = {
      ...LISTEN_MAIN,
      position: 63,
      crestDb: -0.1,
      psrDb: -100.1,
      plrDb: 100.1,
      lraDb: -1,
      spectralFlatness: 1.01,
      presenceToBodyDb: -121,
      lowToBodyDb: Number.POSITIVE_INFINITY,
      mudToBodyDb: Number.NaN,
      transientDensityPerSec: 1001,
    };
    const parsed = parseAssistRequest(
      {
        trigger: 'question',
        question: 'Why?',
        channels: [],
        summary: { channels: [{ channel: 1, peakToAverageDb: 0 }, { channel: 64, peakToAverageDb: 100 }, { channel: 3, peakToAverageDb: 100.5 }, { channel: 4, peakToAverageDb: '9' }, { channel: 5 }], listen: [edge, out, { source: 'room', position: 0 }] },
      },
      true
    );
    expect(parsed?.summary?.channels).toEqual([
      { channel: 1, peakToAverageDb: 0 },
      { channel: 64, peakToAverageDb: 100 },
      { channel: 3, peakToAverageDb: null },
      { channel: 4, peakToAverageDb: null },
      { channel: 5, peakToAverageDb: null },
    ]);
    expect(parsed?.summary?.listen[0]).toEqual(edge);
    expect(parsed?.summary?.listen[1]).toEqual({
      source: 'main',
      position: 63,
      role: 'speech',
      crestDb: null,
      psrDb: null,
      plrDb: null,
      lraDb: null,
      spectralFlatness: null,
      presenceToBodyDb: null,
      lowToBodyDb: null,
      mudToBodyDb: null,
      transientDensityPerSec: null,
    });
    expect(parsed?.summary?.listen[2]).toMatchObject({ source: 'room', position: 0, crestDb: null, transientDensityPerSec: null });
    expect(parsed?.summary?.labels).toEqual([]);
  });

  it('renders the block with the honest gain-reduction line, capture inputs never named as console channels, and unavailable for nulls', () => {
    const { user } = buildPrompt({ trigger: 'question', question: 'Why is Vox 1 flagged?', channels: [VOX], summary: SUMMARY });
    const lines = user.split('\n');
    const start = lines.indexOf(SUMMARY_HEADER);
    expect(SUMMARY_HEADER).toBe('Derived features (computed on this Mac, no audio):');
    expect(lines.slice(start)).toEqual([
      SUMMARY_HEADER,
      SUMMARY_GR_LINE,
      'Rule-based labels (provisional thresholds from synthetic clips, low confidence):',
      '- Capture input 2 (speech role): over-compressed, low confidence',
      '- Capture input 2 (speech role): harsh, possibly from over-compression, low confidence',
      '- Ch 02 (role unknown): harsh, medium confidence',
      'Harsh on a low-crest signal is often a side effect of over-compression: check the compressor before EQ.',
      '- Ch 02 input meter peak-to-average: 9.0 dB (from input meters, not gain reduction)',
      '- Capture input 1 (speech role): crest 12.0 dB, PSR 10.5 dB, PLR 14.0 dB, loudness range 5.0 dB, spectral flatness 0.12, presence vs body -3.0 dB, low vs body 2.0 dB, mud vs body 1.0 dB, transients 2.0 per second',
      '- Room mic (input 2) (role unknown): crest unavailable, PSR 10.5 dB, PLR 14.0 dB, loudness range 5.0 dB, spectral flatness unavailable, presence vs body -3.0 dB, low vs body 2.0 dB, mud vs body 1.0 dB, transients unavailable',
      'Operator question: Why is Vox 1 flagged?',
    ]);
    expect(SUMMARY_GR_LINE).toContain('gain reduction is unavailable on this console build');
    expect(SUMMARY_GR_LINE).toContain('must not be inferred');
    expect(lines.filter((l) => l.startsWith('- Capture input') || l.startsWith('- Room mic')).some((l) => /Ch \d/.test(l))).toBe(false);
  });

  it('places the block before the rule alert on an anomaly, and claims no gain reduction value', () => {
    const { user } = buildPrompt({ trigger: 'anomaly', issue: { ...ANOMALY_ISSUE, kind: 'over-compression', severity: 'check' }, sermonQuiet: false, channels: [VOX], summary: SUMMARY });
    expect(user.indexOf(SUMMARY_HEADER)).toBeLessThan(user.indexOf('Rule alert (Check): over-compression on Ch 02'));
    expect(user).toContain('compressor gain reduction unavailable');
    expect(user).not.toMatch(/gain reduction (of )?-?\d/);
  });

  it('worst case: 8 full channels, 8 listen entries, 8 labels and max-length text stay within 6000 characters with the alert and question intact', () => {
    const channels: MixerAssistChannelContext[] = Array.from({ length: MAX_CONTEXT_CHANNELS }, (_, i) => ({
      channel: i + 57,
      name: 'W'.repeat(16),
      faderDb: -199.9,
      levelDbfs: -199.9,
      gainReductionDb: 99.9,
      dynamics: { on: true, thresholdDb: -99.9, ratio: 99.9 },
      diagnosis: 'd'.repeat(MAX_DIAGNOSIS_CHARS),
    }));
    const listen: MixerAssistListenFeature[] = Array.from({ length: MAX_SUMMARY_ENTRIES }, (_, i) => ({
      source: 'room',
      position: 56 + i,
      role: null,
      crestDb: 99.9,
      psrDb: -99.9,
      plrDb: -99.9,
      lraDb: 99.9,
      spectralFlatness: 0.99,
      presenceToBodyDb: -119.9,
      lowToBodyDb: -119.9,
      mudToBodyDb: -119.9,
      transientDensityPerSec: 999.9,
    }));
    const summary: MixerAssistFeatureSummary = {
      channels: Array.from({ length: MAX_SUMMARY_ENTRIES }, (_, i) => ({ channel: 57 + i, peakToAverageDb: 99.9 })),
      listen,
      labels: Array.from({ length: MAX_SUMMARY_ENTRIES }, (_, i) => ({ channel: 57 + i, source: 'room', position: 56 + i, role: null, label: 'harsh-from-over-compression', confidence: 'medium' })),
    };
    const question = `${'q'.repeat(MAX_QUESTION_CHARS - 4)}END?`;
    const diagnosis = `${'a'.repeat(MAX_DIAGNOSIS_CHARS - 5)}ALERT`;
    const requests: MixerAssistRequest[] = [
      { trigger: 'question', question, channels, summary },
      { trigger: 'anomaly', issue: { key: 'k'.repeat(64), kind: 'over-compression', severity: 'check', channel: 64, diagnosis }, sermonQuiet: false, channels, summary },
    ];
    for (const request of requests) {
      const parsed = parseAssistRequest(request, true)!;
      expect(parsed).toEqual(request);
      const { combined, user } = buildPrompt(parsed);
      expect(combined.length).toBeLessThanOrEqual(MAX_PROMPT_CHARS);
      expect(combined.endsWith(user)).toBe(true);
      expect(user).toContain(SUMMARY_HEADER);
      expect(user).toContain(SUMMARY_GR_LINE);
      if (request.trigger === 'question') expect(combined.endsWith(`Operator question: ${question}`)).toBe(true);
      else {
        expect(combined).toContain(`Rule alert (Check): over-compression on Ch 64 — ${diagnosis}`);
        expect(combined.endsWith('Explain in plain words what this likely means and the first thing to check.')).toBe(true);
      }
      const lines = user.split('\n');
      const labelLines = lines.filter((l) => l.includes('possibly from over-compression'));
      const kept = lines.filter((l) => l.includes('possibly from over-compression') || l.includes('peak-to-average') || l.includes(', PSR '));
      expect(kept.length).toBeLessThan(MAX_SUMMARY_ENTRIES * 3);
      expect(labelLines).toHaveLength(MAX_SUMMARY_ENTRIES);
      expect(labelLines[0]).toBe('- Room mic (input 57) (role unknown): harsh, possibly from over-compression, medium confidence');
      expect(lines).toContain(LABELS_HEADER);
      expect(lines.filter((l) => l === COMPRESSION_FIRST_LINE)).toHaveLength(1);
      expect(lines.indexOf(COMPRESSION_FIRST_LINE)).toBe(lines.indexOf(labelLines.at(-1)!) + 1);
    }
  });

  it('drops summary lines from the end, never part of one, and emits no block at all when even its header cannot fit', () => {
    const tight = buildPrompt({ trigger: 'question', question: 'q'.repeat(MAX_PROMPT_CHARS), channels: [], summary: SUMMARY });
    expect(tight.user).not.toContain(SUMMARY_HEADER);
    expect(tight.combined.length).toBe(MAX_PROMPT_CHARS);
    const roomy = buildPrompt({ trigger: 'question', question: 'Why?', channels: [], summary: SUMMARY });
    const roomFor = MAX_PROMPT_CHARS - roomy.combined.length;
    const lastLine = roomy.user.split('\n').at(-2)!;
    const squeezed = buildPrompt({ trigger: 'question', question: `Why?${'q'.repeat(roomFor + 1)}`, channels: [], summary: SUMMARY });
    expect(squeezed.user).not.toContain(lastLine);
    expect(squeezed.user).toContain('- Capture input 2 (speech role): over-compressed, low confidence');
    expect(squeezed.combined.length).toBeLessThanOrEqual(MAX_PROMPT_CHARS);
    expect(squeezed.combined.endsWith(`Why?${'q'.repeat(roomFor + 1)}`)).toBe(true);
  });

  it('no audio, file path, scene name or forged key anywhere in the summary ever reaches the prompt', () => {
    for (const leak of PRIVATE) {
      const raw = {
        trigger: 'anomaly',
        issue: { ...ANOMALY_ISSUE, kind: 'harsh', severity: 'check' },
        sermonQuiet: false,
        channels: [VOX],
        audio: [0.25, -0.5, 0.75],
        samples: new Float32Array([0.5]),
        filePath: leak,
        sceneName: leak,
        summary: { ...forgedSummary(leak), audio: [0.25, -0.5, 0.75], samples: [0.5, 0.5], listen: [{ ...LISTEN_MAIN, name: leak, filePath: leak, audio: [0.25, -0.5] }] },
      };
      const parsed = parseAssistRequest(raw, true)!;
      const text = buildPrompt(parsed).combined;
      expect(text).toContain(SUMMARY_HEADER);
      for (const banned of [leak, 'audio:', 'samples', 'filePath', 'sceneName', '0.25', '-0.5', '0.75', 'Users']) expect(text).not.toContain(banned);
      expect(JSON.stringify(parsed.summary)).not.toMatch(/audio|samples|filePath|scene|name|path|Users/);
    }
  });

  it('secret-shaped strings placed in every new field position never appear in the prompt', () => {
    for (const secret of SECRETS) {
      const parsed = parseAssistRequest(
        {
          trigger: 'anomaly',
          issue: { key: 'over-compression:3', kind: 'over-compression', severity: 'check', channel: 3, diagnosis: 'Compressor is holding heavy gain reduction' },
          sermonQuiet: false,
          channels: [],
          summary: forgedSummary(secret),
        },
        true
      )!;
      const text = buildPrompt(parsed).combined;
      expect(text).toContain(SUMMARY_HEADER);
      for (const fragment of [secret, 'sk-ant', 'Bearer', 'OAUTH', 'secret', 'leak']) expect(text).not.toContain(fragment);
    }
  });
});

describe('flag mixerAssistFeatures on: rule-based labels in the prompt', () => {
  function promptFor(labels: MixerAssistFeatureLabel[]): string[] {
    return buildPrompt({ trigger: 'question', question: 'Why?', channels: [], summary: { channels: [], listen: [], labels } }).user.split('\n');
  }

  it('pins the provisional labels header and the compression-first line', () => {
    expect(LABELS_HEADER).toBe('Rule-based labels (provisional thresholds from synthetic clips, low confidence):');
    expect(COMPRESSION_FIRST_LINE).toBe('Harsh on a low-crest signal is often a side effect of over-compression: check the compressor before EQ.');
  });

  it('over-compressed plus harsh-from-over-compression: labels in order, then exactly one compression-first line', () => {
    const lines = promptFor([label({ position: 1, label: 'over-compressed' }), label({ position: 1, label: 'harsh-from-over-compression' }), label({ position: 3, role: 'music', label: 'harsh-from-over-compression' })]);
    expect(lines.slice(lines.indexOf(LABELS_HEADER))).toEqual([
      LABELS_HEADER,
      '- Capture input 2 (speech role): over-compressed, low confidence',
      '- Capture input 2 (speech role): harsh, possibly from over-compression, low confidence',
      '- Capture input 4 (music role): harsh, possibly from over-compression, low confidence',
      COMPRESSION_FIRST_LINE,
      'Operator question: Why?',
    ]);
  });

  it('plain harsh gets no compression-first line and no EQ-first or compression-first claim', () => {
    const lines = promptFor([label({ position: 0, label: 'harsh' })]);
    expect(lines).toContain('- Capture input 1 (speech role): harsh, low confidence');
    const text = lines.join('\n');
    for (const claim of [COMPRESSION_FIRST_LINE, 'possibly from over-compression', 'check the compressor', 'before EQ', 'EQ first', 'cut ']) expect(text).not.toContain(claim);
  });

  it('over-compressed alone gets no compression-first line', () => {
    const lines = promptFor([label({ label: 'over-compressed', role: 'music' })]);
    expect(lines).toContain('- Capture input 1 (music role): over-compressed, low confidence');
    expect(lines).not.toContain(COMPRESSION_FIRST_LINE);
  });

  it('names the room mic, an unknown role and an input that is not identified', () => {
    const lines = promptFor([label({ source: 'room', position: 0, role: null }), label({ source: null, position: null, role: null, confidence: 'high' }), label({ source: 'main', position: null, channel: 7 })]);
    expect(lines).toContain('- Room mic (input 1) (role unknown): harsh, low confidence');
    expect(lines).toContain('- Input not identified (role unknown): harsh, high confidence');
    expect(lines).toContain('- Ch 07 (speech role): harsh, low confidence');
  });

  it('no labels: no labels header and no compression-first line', () => {
    const { user } = buildPrompt({ trigger: 'question', question: 'Why?', channels: [], summary: { ...SUMMARY, labels: [] } });
    expect(user).not.toContain(LABELS_HEADER);
    expect(user).not.toContain(COMPRESSION_FIRST_LINE);
    expect(user).toContain('- Capture input 1 (speech role): crest 12.0 dB');
  });

  it('claims no gain reduction value anywhere in the labels block', () => {
    const text = promptFor(SUMMARY.labels).join('\n');
    expect(text).not.toMatch(/gain reduction (of )?-?\d/);
    expect(text).not.toMatch(/\bGR\b/);
  });

  it('never leaves a labels header with no label under it when the budget is tight', () => {
    const one = { channels: [], listen: [], labels: [label({ label: 'over-compressed' })] };
    const roomy = buildPrompt({ trigger: 'question', question: 'Why?', channels: [], summary: one });
    const slack = MAX_PROMPT_CHARS - roomy.combined.length;
    const question = `Why?${'q'.repeat(slack + 1)}`;
    const squeezed = buildPrompt({ trigger: 'question', question, channels: [], summary: one });
    expect(squeezed.user).toContain(SUMMARY_HEADER);
    expect(squeezed.user).toContain(SUMMARY_GR_LINE);
    expect(squeezed.user).not.toContain(LABELS_HEADER);
    expect(squeezed.combined.endsWith(`Operator question: ${question}`)).toBe(true);
    expect(squeezed.combined.length).toBeLessThanOrEqual(MAX_PROMPT_CHARS);
  });

  it('parses every label field with its bounds and enums, dropping a label with any invalid field and every unknown key', () => {
    const kept = [
      { channel: null, source: 'main', position: 0, role: 'speech', label: 'over-compressed', confidence: 'low' },
      { channel: 64, source: 'room', position: 63, role: 'music', label: 'harsh-from-over-compression', confidence: 'high' },
      { channel: 1, source: null, position: null, role: null, label: 'harsh', confidence: 'medium' },
    ];
    const parsed = parseAssistRequest(
      {
        trigger: 'question',
        question: 'Why?',
        channels: [],
        summary: {
          labels: [
            { ...kept[0], name: 'Pastor lav', filePath: '/Users/x/y.wav' },
            kept[1],
            { label: 'harsh', confidence: 'medium', channel: 1 },
            label({ channel: 65 }),
            label({ source: 'aux' as never }),
            label({ position: 64 }),
            label({ position: -1 }),
            label({ position: 1.5 }),
            label({ role: 'main' as never }),
            label({ role: 'Speech' as never }),
            label({ label: 'harsh-from-compression' as never }),
          ],
        },
      },
      true
    );
    expect(parsed?.summary?.labels).toEqual(kept);
    expect(JSON.stringify(parsed?.summary)).not.toMatch(/name|filePath|Pastor/);
  });

  it('parses the listen role as speech or music, null for anything else and always null on the room mic', () => {
    const parsed = parseAssistRequest(
      {
        trigger: 'question',
        question: 'Why?',
        channels: [],
        summary: {
          listen: [{ ...LISTEN_MAIN, role: 'music' }, { ...LISTEN_MAIN, role: 'main' }, { ...LISTEN_MAIN, role: 'Pastor lav' }, { ...LISTEN_MAIN, role: undefined }, LISTEN_MAIN, { ...LISTEN_MAIN, source: 'room', role: 'speech' }],
        },
      },
      true
    );
    expect(parsed?.summary?.listen.map((l) => l.role)).toEqual(['music', null, null, null, 'speech', null]);
  });
});
