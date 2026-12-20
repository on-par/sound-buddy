// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, beforeEach } from 'vitest';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import type { AppSettings } from '../../../electron/ipc/api';
import { useSettingsStore } from '../stores/settingsStore';
import { useVocalCoachStore } from '../stores/vocalCoachStore';
import { useConsoleStore } from '../stores/consoleStore';
import { useVocalEqConsoleStore } from '../stores/vocalEqConsoleStore';
import VocalEqCoach, {
  VocalEqCoachView,
  LEARN_BUTTON_COPY,
  VOCAL_COACH_TITLE,
  VOCAL_COACH_SUBTITLE,
  VOCAL_COACH_WRITE_SUBTITLE,
  type VocalEqCoachViewProps,
} from './VocalEqCoach';
import {
  consoleWriteView,
  APPLY_BUTTON_COPY,
  UNDO_BUTTON_COPY,
  NEEDS_CONNECTION_COPY,
  NEEDS_CONSENT_COPY,
  RELATIVE_APPLY_NOTE,
  type ConsoleWriteViewInput,
} from './console-write-view';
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
    onName: noop, onMic: noop, onSave: noop, onDelete: noop,
    consoleWrite: null, onPickConsoleChannel: noop, onApplyToConsole: noop, onUndoOnConsole: noop, ...props,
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

const writeInput: ConsoleWriteViewInput = {
  writeEnabled: true, consentGranted: true, connectedIp: '192.168.1.50', suggestionMode: 'absolute', channel: 3,
  channelNames: [{ index: 3, name: 'Lead Vox' }], status: 'idle', undoTarget: null, message: null, error: null,
};

describe('VocalEqCoachView — Apply to console (#1940)', () => {
  const withWrite = (over: Partial<ConsoleWriteViewInput>) =>
    render({ phase: 'done', outcome: result }, { consoleWrite: consoleWriteView({ ...writeInput, ...over }) });

  it('without the Labs opt-in: no console controls, and the no-console promise stays', () => {
    const html = render({ phase: 'done', outcome: result });
    expect(html).not.toContain(APPLY_BUTTON_COPY);
    expect(html).not.toContain('vocal-coach-console');
    expect(html).toContain(VOCAL_COACH_SUBTITLE);
  });

  it('with the opt-in: the subtitle says the console changes only on Apply, plus a channel picker and Apply', () => {
    const html = withWrite({});
    expect(html).toContain(VOCAL_COACH_WRITE_SUBTITLE);
    expect(html).toMatch(/<select id="vocal-coach-console-channel"/);
    expect(html).toContain('Ch 3 · Lead Vox');
    expect(html).toMatch(/<option value="3" selected="">/);
    expect(html).toMatch(/<button type="button" id="vocal-coach-apply"[^>]*>Apply to console<\/button>/);
    expect(html).not.toMatch(/id="vocal-coach-apply"[^>]*disabled/);
    expect(html).not.toContain(UNDO_BUTTON_COPY);
  });

  it('a blocked Apply is disabled and says why', () => {
    const html = withWrite({ connectedIp: null });
    expect(html).toMatch(/id="vocal-coach-apply"[^>]*disabled=""/);
    expect(html).toContain(NEEDS_CONNECTION_COPY);
    expect(withWrite({ consentGranted: false })).toContain(NEEDS_CONSENT_COPY);
  });

  it('after an apply: Undo on console, the result message, and an announced error', () => {
    const html = withWrite({ undoTarget: { ip: '192.168.1.50', channel: 3 }, message: 'Applied to channel 3.', error: 'Channel 3 is muted' });
    expect(html).toMatch(/<button type="button" id="vocal-coach-undo"[^>]*>Undo on console<\/button>/);
    expect(html).toContain('Applied to channel 3.');
    expect(html).toMatch(/role="alert"[^>]*>Channel 3 is muted/);
  });

  it('a relative result shows how to get a full one instead of Apply', () => {
    const html = withWrite({ suggestionMode: 'relative' });
    // renderToString escapes the note's quote marks; match the unescaped lead.
    expect(html).toContain(RELATIVE_APPLY_NOTE.split(' Connect')[0]);
    expect(html).not.toContain('id="vocal-coach-apply"');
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

  it('wires the console write row from settings, the console connection and the write store (#1940)', () => {
    useSettingsStore.setState({
      settings: { vocalAutoEqEnabled: true, vocalAutoEqConsoleWriteEnabled: true, consoleNetworkConsentGranted: true } as unknown as AppSettings,
    });
    useConsoleStore.setState({ selectedIp: '192.168.1.50', liveStateStatus: 'watching', liveChannels: [{ index: 3, name: 'Lead Vox' }] as never });
    useVocalEqConsoleStore.setState({ channel: 3, undoTarget: { ip: '192.168.1.50', channel: 3 } });
    useVocalCoachStore.setState({ phase: 'done', outcome: result });
    const html = renderToString(createElement(VocalEqCoach, { source: 'board' }));
    expect(html).toContain(VOCAL_COACH_WRITE_SUBTITLE);
    expect(html).toContain('Ch 3 · Lead Vox');
    expect(html).toContain(UNDO_BUTTON_COPY);
    expect(html).toMatch(/id="vocal-coach-apply"(?![^>]*disabled)/);
    useVocalCoachStore.getState().cancel();
    const undoOnly = renderToString(createElement(VocalEqCoach, { source: 'board' }));
    expect(undoOnly).toContain(UNDO_BUTTON_COPY);
    expect(undoOnly).not.toContain('id="vocal-coach-apply"');
    useVocalEqConsoleStore.setState({ channel: null, undoTarget: null });
    useConsoleStore.setState({ selectedIp: null, liveStateStatus: 'idle', liveChannels: [] });
    useSettingsStore.setState({ settings: null });
  });
});
