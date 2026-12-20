// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, beforeEach } from 'vitest';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import type { AppSettings } from '../../../electron/ipc/api';
import { useSettingsStore } from '../stores/settingsStore';
import { useVocalCoachStore } from '../stores/vocalCoachStore';
import VocalEqCoach, { VocalEqCoachView, LEARN_BUTTON_COPY, VOCAL_COACH_TITLE, VOCAL_COACH_SUBTITLE, type VocalEqCoachViewProps } from './VocalEqCoach';
import { coachView, GENERIC_TARGET_LABEL, RELATIVE_MODE_NOTE, type CoachViewInput } from './coach-view';
import { NOT_ENOUGH_VOICE_COPY } from './coach';

const noop = () => {};
const input: CoachViewInput = {
  phase: 'idle', startedAt: null, outcome: null, selectedProfileId: null, captureIsPostEq: false,
  saveError: null, profiles: [], now: 0, hasConsoleEq: false,
};
const render = (over: Partial<CoachViewInput> = {}, props: Partial<VocalEqCoachViewProps> = {}) =>
  renderToString(createElement(VocalEqCoachView, {
    view: coachView({ ...input, ...over }), name: '', mic: '',
    onLearn: noop, onFinish: noop, onCancel: noop, onSelectProfile: noop, onTogglePostEq: noop,
    onName: noop, onMic: noop, onSave: noop, onDelete: noop, ...props,
  }));

const result = {
  kind: 'ok' as const,
  suggestion: {
    mode: 'absolute' as const,
    hpf: { freqHz: 95, slope: 18 as const },
    bands: [{ type: 'peq' as const, freqHz: 3140, gainDb: -3.5, q: 2, reason: 'resonance' as const }],
    lowFundamentalHz: 120, errorBeforeDb: 4.2, errorAfterDb: 1.3, deviationDb: [], predictedDeviationDb: [],
  },
  rawDb: [], peaks: [], voicedShare: 1,
  drift: { rmsDb: 4.5, changed: true, biggest: { freqHz: 400, deltaDb: 6 } },
};

describe('VocalEqCoachView', () => {
  it('idle: title, the no-console promise, the target picker and Learn', () => {
    const html = render();
    expect(html).toContain(VOCAL_COACH_TITLE);
    expect(html).toContain(VOCAL_COACH_SUBTITLE);
    expect(html).toContain(GENERIC_TARGET_LABEL);
    expect(html).toContain(LEARN_BUTTON_COPY);
    expect(html).not.toContain('vocal-coach-finish');
    expect(html).not.toContain('vocal-coach-save');
    expect(html).not.toMatch(/id="vocal-coach-post-eq"[^>]*checked/);
  });

  it('learning: Finish now, Cancel and a progress bar instead of Learn', () => {
    const html = render({ phase: 'learning', startedAt: 0, now: 10_000 });
    expect(html).toContain('id="vocal-coach-finish"');
    expect(html).toContain('id="vocal-coach-cancel"');
    expect(html).not.toContain(LEARN_BUTTON_COPY);
    expect(html).toContain('aria-valuenow="50"');
    expect(html).toContain('width:50%');
  });

  it('not enough singing: shows the actionable notice', () => {
    expect(render({ phase: 'done', outcome: { kind: 'not-enough-voice', voicedFrames: 1, totalFrames: 2 } })).toContain(NOT_ENOUGH_VOICE_COPY);
  });

  it('result: moves, summary, mode and drift notes, and the save form', () => {
    const html = render({ phase: 'done', outcome: result, captureIsPostEq: true, hasConsoleEq: true }, { name: 'Sarah', mic: 'SM58' });
    expect(html).toContain('High-pass');
    expect(html).toContain('3.14 kHz · −3.5 dB · Q 2.0');
    expect(html).toContain('about 1.3 dB after these moves');
    expect(html).toContain('has changed since the profile was saved');
    expect(html).toMatch(/id="vocal-coach-post-eq"[^>]*checked/);
    expect(html).toContain('(console EQ read)');
    expect(html).toMatch(/id="vocal-coach-name"[^>]*value="Sarah"/);
    expect(html).toContain('Save singer profile');
    expect(html).not.toContain('Delete profile');
  });

  it('a relative result shows the mode note and no save form', () => {
    const relative = { ...result, suggestion: { ...result.suggestion, mode: 'relative' as const } };
    const html = render({ phase: 'done', outcome: relative });
    expect(html).toContain(RELATIVE_MODE_NOTE);
    expect(html).not.toContain('Save singer profile');
  });

  it('a selected profile offers Delete, and save errors are announced', () => {
    const html = render({ selectedProfileId: 'vp-1', saveError: 'Could not save' });
    expect(html).toContain('Delete profile');
    expect(html).toContain('role="alert"');
    expect(html).toContain('Could not save');
  });
});

describe('VocalEqCoach (settings gate)', () => {
  beforeEach(() => {
    useVocalCoachStore.getState().cancel();
  });

  it('renders nothing while Settings ▸ Labs ▸ Vocal EQ coach is off or settings are loading', () => {
    useSettingsStore.setState({ settings: null });
    expect(renderToString(createElement(VocalEqCoach, { source: 'room' }))).toBe('');
    useSettingsStore.setState({ settings: { vocalAutoEqEnabled: false } as unknown as AppSettings });
    expect(renderToString(createElement(VocalEqCoach, { source: 'room' }))).toBe('');
  });

  it('renders the coach with saved profiles once the setting is on', () => {
    useSettingsStore.setState({
      settings: {
        vocalAutoEqEnabled: true,
        vocalProfiles: [{ version: 1, id: 'vp-1', name: 'Sarah', mic: 'SM58', createdAt: '', freqs: [1], rawDb: [0], approvedEq: null, lowFundamentalHz: 100, persistentPeaks: [] }],
      } as unknown as AppSettings,
    });
    const html = renderToString(createElement(VocalEqCoach, { source: 'board' }));
    expect(html).toContain(VOCAL_COACH_TITLE);
    expect(html).toContain('Sarah · SM58');
    useSettingsStore.setState({ settings: { vocalAutoEqEnabled: true } as unknown as AppSettings });
    expect(renderToString(createElement(VocalEqCoach, { source: 'room' }))).toContain(GENERIC_TARGET_LABEL);
    useSettingsStore.setState({ settings: null });
  });
});
