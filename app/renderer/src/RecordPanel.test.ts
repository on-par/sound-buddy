// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import RecordPanel from './RecordPanel';
import { useLiveCaptureStore } from './stores/liveCaptureStore';
import { useRecordTakeStore } from './stores/recordTakeStore';

const liveTransitionState = require('../live-transition-state.js');
const INITIAL_LIVE = useLiveCaptureStore.getInitialState();
const INITIAL_TAKE = useRecordTakeStore.getInitialState();
const DANTE = { index: 2, name: 'Dante Virtual Soundcard', channels: 32, default_sr: 48000 };

const read = (file: string) => fs.readFileSync(fileURLToPath(new URL(file, import.meta.url)), 'utf8');
const RECORD_UI_FILES = ['./RecordPanel.tsx', './RecordTransport.tsx', './RecordTrackList.tsx', './RecordRigBar.tsx', './RecordPrintControl.tsx'];

beforeEach(() => {
  (globalThis as { window?: unknown }).window = { liveTransitionState };
});

afterEach(() => {
  useLiveCaptureStore.setState({ devices: INITIAL_LIVE.devices });
  useRecordTakeStore.setState(INITIAL_TAKE);
});

describe('RecordPanel', () => {
  it('composes the transport, the rig bar and the track list, in that order', () => {
    useLiveCaptureStore.setState({ devices: [DANTE] });
    const html = renderToString(createElement(RecordPanel));
    const order = ['id="record-transport-toggle"', 'id="record-rig-select"', 'id="record-track-list"'].map((s) => html.indexOf(s));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(html).toMatch(/^<section class="record-panel"/);
  });

  it('puts Print processed mix under the top bar, above the messages (ADR-0174)', () => {
    const html = renderToString(createElement(RecordPanel));
    const print = html.indexOf('id="record-print-toggle"');
    expect(print).toBeGreaterThan(html.indexOf('id="record-rig-select"'));
    expect(html.indexOf('id="record-track-list"')).toBeGreaterThan(print);
  });

  it('shows the last take and the default folder note between the bars and the list', () => {
    useRecordTakeStore.setState({
      usedDefaultDir: true,
      lastTake: { dir: '/m/take', files: { main: '/m/take/main/01-main.wav', measurement: null }, armed: [], playable: true, playbackSkipped: [] },
    });
    const html = renderToString(createElement(RecordPanel));
    const note = html.indexOf('id="record-default-dir-note"');
    const take = html.indexOf('id="record-take-play"');
    expect(note).toBeGreaterThan(html.indexOf('id="record-rig-select"'));
    expect(take).toBeGreaterThan(note);
    expect(html.indexOf('id="record-track-list"')).toBeGreaterThan(take);
  });

  // Decision E: the panel is mounted once and never unmounts on appMode, so
  // no effect cleanup may end a take, the monitor, or a track.
  it('no effect cleanup in the Record UI stops a take, the monitor, playback, or a track', () => {
    const cleanups = RECORD_UI_FILES.flatMap((file) => [...read(file).matchAll(/return \(\) => \{?([^}]*)\}?;/g)].map((m) => m[1]));
    // The meter subscription and the elapsed interval.
    expect(cleanups.length).toBeGreaterThanOrEqual(2);
    for (const body of cleanups) expect(body).not.toMatch(/\b(stop|stopRecordMonitor|suspendMonitor|disarm|stopPlayback)\(/);
  });
});
