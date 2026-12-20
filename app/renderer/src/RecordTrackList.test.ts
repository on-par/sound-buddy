// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, afterEach } from 'vitest';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import RecordTrackList from './RecordTrackList';
import { useLiveCaptureStore } from './stores/liveCaptureStore';
import { useRecordTakeStore } from './stores/recordTakeStore';
import { defaultTrackName, RECORD_INPUTS_IDLE_STATUS, recordSurfaceStatus } from './record-take';
import { flipStereoBlockedError, FLIP_LAST_INPUT_ERROR, type RecordTrack } from './record-tracks';
import { STEREO_HINT } from './record-panel-view';

const INITIAL_LIVE = useLiveCaptureStore.getInitialState();
const INITIAL_TAKE = useRecordTakeStore.getInitialState();
const DANTE = { index: 2, name: 'Dante Virtual Soundcard', channels: 32, default_sr: 48000 };
const BOARD = { index: 0, name: 'Board USB', channels: 8, default_sr: 48000 };

function track(channels: string, label = defaultTrackName(channels), dev = DANTE): RecordTrack {
  return { device: String(dev.index), deviceName: dev.name, channels, label };
}

afterEach(() => {
  useLiveCaptureStore.setState({ devices: INITIAL_LIVE.devices });
  useRecordTakeStore.setState(INITIAL_TAKE);
});

function render(devices = [BOARD, DANTE]): string {
  useLiveCaptureStore.setState({ devices });
  return renderToString(createElement(RecordTrackList));
}

const rows = (html: string) => html.match(/<li[^>]*class="record-track-row"[^>]*>/g) ?? [];
function row(html: string, key: string): string {
  const start = html.indexOf(`data-key="${key}"`);
  return start < 0 ? '' : html.slice(start, html.indexOf('</li>', start));
}
const flip = (r: string, width: 'mono' | 'stereo') => r.match(new RegExp(`<button[^>]*data-width="${width}"[^>]*>`))?.[0] ?? '';

describe('RecordTrackList', () => {
  it('idle and empty: the list with an empty state, the add bar, and no rows', () => {
    const html = render();
    expect(html).toContain('id="record-track-list"');
    expect(rows(html)).toHaveLength(0);
    expect(html).toContain(RECORD_INPUTS_IDLE_STATUS);
    expect(html).toMatch(/id="record-add-track"/);
    expect(html).toMatch(/id="record-add-all"/);
    expect(html).toMatch(/id="record-hear"[^>]*aria-pressed="false"/);
    expect(html).not.toContain('id="record-notice"');
  });

  it('the add pickers use the dark select pattern and offer the free mono inputs of the device', () => {
    useRecordTakeStore.setState({ armed: [track('0', 'Kick', BOARD)] });
    const html = render();
    expect(html).toMatch(/<div class="select-wrap[^"]*"><select[^>]*id="record-add-device"/);
    expect(html).toMatch(/<div class="select-wrap[^"]*"><select[^>]*id="record-add-input"/);
    const input = html.slice(html.indexOf('id="record-add-input"'), html.indexOf('</select>', html.indexOf('id="record-add-input"')));
    expect(input.match(/<option/g)).toHaveLength(BOARD.channels - 1);
    expect(html).toContain('class="select-caret"');
  });

  it('a 32 input device with every input added: 32 rows and both adds disabled', () => {
    useRecordTakeStore.setState({ armed: Array.from({ length: DANTE.channels }, (_, i) => track(String(i))) });
    const html = render([DANTE]);
    expect(rows(html)).toHaveLength(DANTE.channels);
    expect(html).toMatch(/id="record-add-track"[^>]*disabled=""/);
    expect(html).toMatch(/id="record-add-all"[^>]*disabled=""/);
    const input = html.slice(html.indexOf('id="record-add-input"'), html.indexOf('</select>', html.indexOf('id="record-add-input"')));
    expect(input).toMatch(/<option value=""/);
  });

  it('a mono row and a stereo row: number, name, device, input, width, flip state', () => {
    useRecordTakeStore.setState({ armed: [track('4', 'Kick'), track('8-9')] });
    const html = render();
    const mono = row(html, '2|4');
    const stereo = row(html, '2|8-9');
    expect(mono).toContain('data-width="mono"');
    expect(mono).toMatch(/class="record-track-num"[^>]*>1</);
    expect(mono).toMatch(/class="record-track-name"[^>]*value="Kick"/);
    expect(mono).toContain(DANTE.name);
    expect(mono).toContain(`>${defaultTrackName('4')}<`);
    expect(flip(mono, 'mono')).toContain('aria-pressed="true"');
    expect(flip(mono, 'stereo')).toContain('aria-pressed="false"');
    expect(flip(mono, 'stereo')).toContain(`title="${STEREO_HINT}"`);
    expect(flip(mono, 'stereo')).not.toContain('disabled');
    expect(stereo).toMatch(/^data-key="2\|8-9" data-width="stereo"/);
    expect(stereo).toMatch(/class="record-track-num"[^>]*>2</);
    expect(flip(stereo, 'stereo')).toContain('aria-pressed="true"');
    expect(flip(stereo, 'mono')).not.toContain('disabled');
  });

  it('a blocked flip is disabled with the reason as title: last input, and the left side of a stereo track', () => {
    useRecordTakeStore.setState({ armed: [track('31'), track('2'), track('3-4')] });
    const html = render();
    expect(flip(row(html, '2|31'), 'stereo')).toMatch(new RegExp(`disabled=""[^>]*title="${FLIP_LAST_INPUT_ERROR}"|title="${FLIP_LAST_INPUT_ERROR}"[^>]*disabled=""`));
    const blocked = flip(row(html, '2|2'), 'stereo');
    expect(blocked).toContain('disabled=""');
    expect(blocked).toContain(`title="${flipStereoBlockedError('3-4')}"`);
  });

  it('each row has an armed status indicator (not a record toggle), a meter, and Remove', () => {
    useRecordTakeStore.setState({ armed: [track('0', 'Kick')] });
    const r = row(render(), '2|0');
    expect(r).toMatch(/class="record-track-status"[^>]*data-status="armed"/);
    expect(r).not.toMatch(/class="record-track-status"[^>]*aria-pressed/);
    expect(r).toContain('class="record-track-meter-fill"');
    expect(r).toMatch(/class="[^"]*record-track-remove"[^>]*aria-label="[^"]*Kick"/);
  });

  it('a running take locks every edit, keeps Hear, and marks rows recording', () => {
    useRecordTakeStore.setState({ armed: [track('0', 'Kick')], phase: 'recording' });
    const html = render();
    const r = row(html, '2|0');
    expect(r).toMatch(/class="record-track-status"[^>]*data-status="recording"/);
    expect(r).toMatch(/class="record-track-name"[^>]*disabled=""/);
    expect(flip(r, 'mono')).toContain('disabled=""');
    expect(flip(r, 'stereo')).toContain('disabled=""');
    expect(r).toMatch(/class="[^"]*record-track-remove"[^>]*disabled=""/);
    expect(html).toMatch(/id="record-add-track"[^>]*disabled=""/);
    expect(html).toMatch(/id="record-add-all"[^>]*disabled=""/);
    expect(html).toMatch(/id="record-add-device"[^>]*disabled=""/);
    expect(html).not.toMatch(/id="record-hear"[^>]*disabled=""/);
    expect(html).not.toContain('id="record-tracks-status"');
  });

  it('shows the monitor status with Hear on, and the Hear toggle pressed', () => {
    useRecordTakeStore.setState({ armed: [track('0'), track('1')], hear: true });
    const html = render();
    expect(html).toContain(recordSurfaceStatus('monitoring', 2, true));
    expect(html).toMatch(/id="record-hear"[^>]*aria-pressed="true"/);
  });

  it('shows the store notice with a dismiss control, and the monitor error as an alert', () => {
    useRecordTakeStore.setState({ armed: [track('0')], notice: 'Recalled 1 of 2 tracks.', monitorError: 'Mic denied' });
    const html = render();
    expect(html).toMatch(/id="record-notice"[^>]*>[\s\S]*Recalled 1 of 2 tracks\./);
    expect(html).toMatch(/class="record-notice-dismiss"/);
    expect(html).toMatch(/role="alert"[^>]*>Mic denied</);
  });

  it('has no add pickers without input devices', () => {
    const html = render([]);
    expect(html).not.toContain('id="record-add-device"');
    expect(html).toContain('id="record-track-list"');
  });
});
