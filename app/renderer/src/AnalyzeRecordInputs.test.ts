// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, afterEach } from 'vitest';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import AnalyzeRecordInputs from './AnalyzeRecordInputs';
import { useLiveCaptureStore } from './stores/liveCaptureStore';
import { useRecordTakeStore } from './stores/recordTakeStore';
import { useSettingsStore } from './stores/settingsStore';
import { ALL_FEATURE_FLAGS_OFF, resolveFeatureFlags } from '../../electron/feature-flags';
import { RECORD_INPUTS_IDLE_STATUS, defaultTrackName } from './record-take';

const INITIAL_LIVE_CAPTURE_STATE = useLiveCaptureStore.getInitialState();
const INITIAL_RECORD_TAKE_STATE = useRecordTakeStore.getInitialState();
const DEVICES = [
  { index: 3, name: 'X32 USB', channels: 4, default_sr: 48000 },
  { index: 5, name: 'UMIK-1', channels: 1, default_sr: 48000 },
];
const KICK = { device: '3', channels: '0', label: 'Kick' };
const TAKE = {
  dir: '/Music/Sound Buddy/sound-buddy-20261129-150000-000',
  files: { main: '/t/main/01-main.wav', measurement: null },
  armed: ['/t/inputs-1/01-kick.wav'],
  playable: true,
  playbackSkipped: [],
};

afterEach(() => {
  useLiveCaptureStore.setState({ devices: INITIAL_LIVE_CAPTURE_STATE.devices });
  useRecordTakeStore.setState(INITIAL_RECORD_TAKE_STATE);
  useSettingsStore.setState({ featureFlags: ALL_FEATURE_FLAGS_OFF });
});

// The record inputs are behind the SOUND_BUDDY_FEATURES `record` flag; render()
// turns it on unless a test passes recordFlag = false.
function render(live = true, recordFlag = true): string {
  useSettingsStore.setState({ featureFlags: recordFlag ? resolveFeatureFlags({ SOUND_BUDDY_FEATURES: 'record' }) : ALL_FEATURE_FLAGS_OFF });
  useLiveCaptureStore.setState({ devices: DEVICES });
  return renderToString(createElement(AnalyzeRecordInputs, { live }));
}

describe('AnalyzeRecordInputs (#1844)', () => {
  it('offers an Arm row (device + channel) and an idle hint, with no Session or timeline chrome', () => {
    const html = render();
    expect(html).toContain('id="analyze-arm-device"');
    expect(html).toMatch(/id="analyze-arm-channels"[\s\S]*Ch 1 \(mono\)/);
    expect(html).toContain('id="analyze-arm-add"');
    expect(html).toContain('id="analyze-arm-all"');
    expect(html).toContain(RECORD_INPUTS_IDLE_STATUS);
    expect(html).not.toMatch(/session-tab|session-timeline|timeline|ruler/i);
  });

  it('is not rendered in File mode with nothing armed and no take', () => {
    expect(render(false)).toBe('');
  });

  it('is not rendered with the record flag off (the default build) in Live with nothing armed', () => {
    expect(render(true, false)).toBe('');
  });

  it('stays up with the record flag off while inputs are armed, so they can be disarmed', () => {
    useRecordTakeStore.setState({ armed: [KICK] });
    const html = render(true, false);
    expect(html).toContain('data-armed-key="3|0"');
    expect(html).toMatch(/class="[^"]*analyze-armed-remove"/);
  });

  it('lists each track with its editable name, device + channel, a live meter, a Remove, and the Hear toggle', () => {
    useRecordTakeStore.setState({ armed: [KICK], hear: true });
    const html = render();
    expect(html).toMatch(new RegExp(`class="analyze-armed-name"[^>]*value="${KICK.label}"`));
    expect(html).toContain(`${defaultTrackName(KICK.channels)} · ${DEVICES[0].name}`);
    expect(html).toContain('data-armed-key="3|0"');
    expect(html).toMatch(/id="analyze-record-hear"[^>]*aria-pressed="true"/);
    expect(html).toContain('Monitoring 1 input · Hear on');
    expect(html).toMatch(new RegExp(`class="[^"]*analyze-armed-remove"[^>]*aria-label="[^"]*${KICK.label}"`));
  });

  it('locks arming while a take records, and says Analyze keeps listening', () => {
    useRecordTakeStore.setState({ armed: [KICK], phase: 'recording' });
    const html = render();
    expect(html).toMatch(/id="analyze-arm-add"[^>]*disabled=""/);
    expect(html).toMatch(/id="analyze-arm-all"[^>]*disabled=""/);
    expect(html).toMatch(/class="analyze-armed-name"[^>]*disabled=""/);
    expect(html).toMatch(/class="[^"]*analyze-armed-remove"[^>]*disabled=""/);
    expect(html).toContain('Recording — Analyze keeps listening');
  });

  it('offers Play and Stop for the finished take — one overall playback', () => {
    useRecordTakeStore.setState({ lastTake: TAKE });
    const html = render(false);
    expect(html).toMatch(/id="analyze-take-play"[^>]*>Play take</);
    expect(html).toMatch(/id="analyze-take-stop"[^>]*disabled=""/);
    expect(html).toContain('sound-buddy-20261129-150000-000');
  });

  it('reads Play from start while the take plays', () => {
    useRecordTakeStore.setState({ lastTake: TAKE, playback: 'playing' });
    const html = render();
    expect(html).toMatch(/id="analyze-take-play"[^>]*>Play from start</);
    expect(html).not.toMatch(/id="analyze-take-stop"[^>]*disabled=""/);
    expect(html).toContain('Playing the take');
  });

  it('shows monitor, record and playback errors', () => {
    useRecordTakeStore.setState({ monitorError: 'Mic denied', playbackError: 'Pro only', error: 'Main input wrote no audio', lastTake: TAKE });
    const html = render();
    expect(html).toContain('Mic denied');
    expect(html).toContain('Pro only');
    expect(html).toContain('Main input wrote no audio');
  });

  it('explains a take it cannot play', () => {
    useRecordTakeStore.setState({ lastTake: { ...TAKE, playable: false } });
    expect(render()).toContain('This take cannot be played back here');
  });

  it('has no Arm row without input devices', () => {
    useRecordTakeStore.setState({});
    useLiveCaptureStore.setState({ devices: [] });
    const html = renderToString(createElement(AnalyzeRecordInputs, { live: true }));
    expect(html).not.toContain('id="analyze-arm-device"');
  });
});
