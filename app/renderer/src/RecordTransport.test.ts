// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import RecordTransport, { RecordMessages, RecordTakeStrip } from './RecordTransport';
import { useLiveCaptureStore } from './stores/liveCaptureStore';
import { RECORD_DEFAULT_DIR_NOTE, useRecordTakeStore } from './stores/recordTakeStore';
import { SESSION_RECORDING_TITLE, SHOW_IN_FINDER_LABEL } from './record-panel-view';
import {
  PLAY_FROM_START_LABEL,
  PLAY_TAKE_LABEL,
  RECORD_SAVING_STATUS,
  RECORD_START_LABEL,
  RECORD_STOP_LABEL,
  TAKE_NOT_PLAYABLE_NOTE,
  savedFileNames,
  savedFilePaths,
  takeName,
} from './record-take';

const liveTransitionState = require('../live-transition-state.js');

const INITIAL_LIVE = useLiveCaptureStore.getInitialState();
const INITIAL_TAKE = useRecordTakeStore.getInitialState();

const TAKE = {
  dir: '/Music/Sound Buddy/sound-buddy-20261129-150000-000',
  files: { main: '/t/main/01-main.wav', measurement: '/t/measurement/01-measurement.wav' },
  armed: ['/t/inputs-1/01-kick.wav'],
  playable: true,
  playbackSkipped: [],
};

beforeEach(() => {
  (globalThis as { window?: unknown }).window = { liveTransitionState };
});

afterEach(() => {
  useLiveCaptureStore.setState({
    liveMode: INITIAL_LIVE.liveMode,
    isCapturing: INITIAL_LIVE.isCapturing,
    promoting: INITIAL_LIVE.promoting,
    stopping: INITIAL_LIVE.stopping,
    demoting: INITIAL_LIVE.demoting,
  });
  useRecordTakeStore.setState(INITIAL_TAKE);
});

const transport = () => renderToString(createElement(RecordTransport));
const strip = () => renderToString(createElement(RecordTakeStrip));
const messages = () => renderToString(createElement(RecordMessages));

function toggle(html: string): string {
  return html.match(/<button[^>]*id="record-transport-toggle"[^>]*>/)?.[0] ?? '';
}

describe('RecordTransport', () => {
  it('idle: an enabled Start control with the circle glyph and a zero elapsed readout', () => {
    const html = transport();
    const button = toggle(html);
    expect(button).toContain(`aria-label="${RECORD_START_LABEL}"`);
    expect(button).toContain('data-glyph="circle"');
    expect(button).toContain('aria-pressed="false"');
    expect(button).not.toContain('disabled');
    expect(html).toContain('id="record-elapsed"');
    expect(html).not.toContain('id="record-transport-status"');
  });

  it('recording: Stop, pressed, the square glyph, elapsed from the store startedAt', () => {
    useRecordTakeStore.setState({ phase: 'recording', startedAt: Date.now() - 65_000 });
    const html = transport();
    const button = toggle(html);
    expect(button).toContain(`aria-label="${RECORD_STOP_LABEL}"`);
    expect(button).toContain('data-glyph="square"');
    expect(button).toContain('aria-pressed="true"');
    expect(html).toMatch(/id="record-elapsed"[^>]*>1:0[5-6]</);
    expect(html).toContain('data-phase="recording"');
  });

  it('stopping: disabled while the take saves, with the saving status', () => {
    useRecordTakeStore.setState({ phase: 'stopping', startedAt: Date.now() });
    const html = transport();
    expect(toggle(html)).toContain('disabled=""');
    expect(html).toContain(RECORD_SAVING_STATUS);
  });

  it('says what the take records and names the running sources in a title', () => {
    useRecordTakeStore.setState({
      phase: 'recording', startedAt: Date.now(),
      armed: [{ device: '2', deviceName: 'Dante Virtual Soundcard', channels: '0', label: 'Kick' }],
      sources: { main: 'X32 USB', measurement: 'UMIK-1' },
    });
    const html = transport();
    expect(html).toMatch(/class="record-transport-subject"[^>]*title="X32 USB\nUMIK-1"/);
  });

  it('is disabled while a Session recording holds the recorder, with a title saying why', () => {
    useLiveCaptureStore.setState({ isCapturing: true, liveMode: 'record' });
    const button = toggle(transport());
    expect(button).toContain('disabled=""');
    expect(button).toContain(`title="${SESSION_RECORDING_TITLE}"`);
  });

  it('stays enabled while the Session only monitors', () => {
    useLiveCaptureStore.setState({ isCapturing: true, liveMode: 'monitor' });
    expect(toggle(transport())).not.toContain('disabled');
  });
});

describe('RecordTakeStrip', () => {
  it('renders nothing before the first take', () => {
    expect(strip()).toBe('');
  });

  it('after a take: the saved file names with full paths as title, Show in Finder, Play and Stop', () => {
    useRecordTakeStore.setState({ lastTake: TAKE });
    const html = strip();
    expect(html).toContain(takeName(TAKE.dir));
    expect(html).toContain(savedFileNames(TAKE));
    expect(html).toContain(`title="${savedFilePaths(TAKE)}"`);
    expect(html).toMatch(new RegExp(`id="record-take-reveal"[^>]*>${SHOW_IN_FINDER_LABEL}<`));
    expect(html).toMatch(new RegExp(`id="record-take-play"[^>]*>${PLAY_TAKE_LABEL}<`));
    expect(html).toMatch(/id="record-take-stop"[^>]*disabled=""/);
  });

  it('reads Play from start while the take plays, and Stop is enabled', () => {
    useRecordTakeStore.setState({ lastTake: TAKE, playback: 'playing' });
    const html = strip();
    expect(html).toMatch(new RegExp(`id="record-take-play"[^>]*>${PLAY_FROM_START_LABEL}<`));
    expect(html).not.toMatch(/id="record-take-stop"[^>]*disabled=""/);
  });

  it('explains a take it cannot play', () => {
    useRecordTakeStore.setState({ lastTake: { ...TAKE, playable: false } });
    const html = strip();
    expect(html).toContain(TAKE_NOT_PLAYABLE_NOTE);
    expect(html).toMatch(/id="record-take-play"[^>]*disabled=""/);
  });
});

describe('RecordMessages', () => {
  it('renders nothing with no note and no error', () => {
    expect(messages()).toBe('');
  });

  it('shows the default folder note while the take goes to the default folder, also while recording', () => {
    useRecordTakeStore.setState({ phase: 'recording', startedAt: Date.now(), usedDefaultDir: true, recordDir: '/Users/x/Music/Sound Buddy' });
    const html = messages();
    expect(html).toMatch(new RegExp(`id="record-default-dir-note"[^>]*title="/Users/x/Music/Sound Buddy"[^>]*>${RECORD_DEFAULT_DIR_NOTE}<`));
  });

  it('shows the take and playback errors as alerts', () => {
    useRecordTakeStore.setState({ error: 'take broke', playbackError: 'play broke' });
    const html = messages();
    expect(html.match(/role="alert"/g)).toHaveLength(2);
    expect(html).toContain('take broke');
    expect(html).toContain('play broke');
  });
});
