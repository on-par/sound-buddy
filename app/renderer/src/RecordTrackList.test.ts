// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, afterEach } from 'vitest';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import RecordTrackList from './RecordTrackList';
import { useLiveCaptureStore } from './stores/liveCaptureStore';
import { useRecordTakeStore } from './stores/recordTakeStore';
import { useConsoleStore } from './stores/consoleStore';
import { defaultTrackName, RECORD_INPUTS_IDLE_STATUS, recordSurfaceStatus } from './record-take';
import { flipStereoBlockedError, FLIP_LAST_INPUT_ERROR, type RecordTrack } from './record-tracks';
import {
  COLUMN_DEV,
  COLUMN_IN,
  COLUMN_MODE,
  COLUMN_NUMBER,
  COLUMN_PEAK,
  COLUMN_TRACK,
  STEREO_HINT,
} from './record-panel-view';
import { meterGradientStops, scaleTicks, SILENT_READOUT } from './record-meter';

const INITIAL_LIVE = useLiveCaptureStore.getInitialState();
const INITIAL_TAKE = useRecordTakeStore.getInitialState();
const INITIAL_CONSOLE = useConsoleStore.getInitialState();
const DANTE = { index: 2, name: 'Dante Virtual Soundcard', channels: 32, default_sr: 48000 };
const BOARD = { index: 0, name: 'Board USB', channels: 8, default_sr: 48000 };

function track(channels: string, label = defaultTrackName(channels), dev = DANTE): RecordTrack {
  return { device: String(dev.index), deviceName: dev.name, channels, label };
}

afterEach(() => {
  useLiveCaptureStore.setState({ devices: INITIAL_LIVE.devices });
  useRecordTakeStore.setState(INITIAL_TAKE);
  useConsoleStore.setState(INITIAL_CONSOLE);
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
  it('offers Name from console only with a connected console (#1942)', () => {
    useRecordTakeStore.setState({ armed: [track('0')] });
    expect(render()).not.toContain('record-name-from-console');

    useConsoleStore.setState({ selectedIp: '10.0.0.5', identityStatus: 'loaded' });
    expect(render()).toMatch(/<button[^>]*id="record-name-from-console"[^>]*>Name from console<\/button>/);
  });

  it('marks a console-named track routed or assumed, and not once it is renamed (#1942)', () => {
    useRecordTakeStore.setState({
      armed: [track('0', 'Kick'), track('1', 'Typed')],
      armedConsoleNamed: { '2|0': { label: 'Kick', resolution: 'assumed' }, '2|1': { label: 'Snare', resolution: 'routed' } },
    });
    const html = render();
    expect(row(html, '2|0')).toMatch(/class="record-track-console-mark assumed"[^>]*title="Named from the console, assumed/);
    expect(row(html, '2|1')).not.toContain('record-track-console-mark');
  });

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

  it('the sticky scale row: Track Header labels on the left, the dB ruler and PEAK on the right', () => {
    useRecordTakeStore.setState({ armed: [track('0')] });
    const html = render();
    const scale = html.slice(html.indexOf('class="record-track-scale"'), html.indexOf('id="record-track-list"'));
    for (const label of [COLUMN_NUMBER, COLUMN_TRACK, COLUMN_IN, COLUMN_DEV, COLUMN_MODE, COLUMN_PEAK]) expect(scale).toContain(`>${label}<`);
    for (const t of scaleTicks()) {
      expect(scale).toContain(`>${t.label}<`);
      expect(scale).toContain(`left:${t.percent}%`);
    }
    expect(scale).toMatch(/class="record-scale-dev"/);
  });

  it('pins the meter gradient stops to their dB from the shared helper', () => {
    const html = render();
    const stops = meterGradientStops();
    expect(html).toContain(`--record-meter-amber-at:${stops.amber}`);
    expect(html).toContain(`--record-meter-red-at:${stops.red}`);
  });

  it('marks one device as single and two devices as mixed (the badge then never hides)', () => {
    useRecordTakeStore.setState({ armed: [track('0'), track('1')] });
    expect(render()).toMatch(/class="record-tracks"[^>]*data-devices="single"/);
    useRecordTakeStore.setState({ armed: [track('0'), track('1', 'Kick', BOARD)] });
    expect(render()).toMatch(/class="record-tracks"[^>]*data-devices="mixed"/);
  });

  it('a row is a Track Header and a meter lane with the ruler gridlines, a PEAK readout and Remove', () => {
    useRecordTakeStore.setState({ armed: [track('0', 'Kick')] });
    const r = row(render(), '2|0');
    const header = r.slice(r.indexOf('class="record-track-header"'), r.indexOf('class="record-track-lane"'));
    const lane = r.slice(r.indexOf('class="record-track-lane"'));
    expect(header).toContain('class="record-track-accent"');
    expect(header).toContain('class="record-track-status"');
    expect(header).toContain('class="record-track-name"');
    expect(header).toMatch(/class="record-track-input"[^>]*>Ch 1</);
    expect(header).toContain('class="record-track-flip"');
    expect(lane).toContain('class="record-meterbox"');
    expect(lane.match(/class="record-gridline/g)).toHaveLength(scaleTicks().length);
    expect(lane.match(/class="record-track-meter"/g)).toHaveLength(1);
    expect(lane).toMatch(new RegExp(`class="record-track-peak"[^>]*data-readout="inf"[^>]*>${SILENT_READOUT}<`));
    expect(lane).toContain('record-track-remove');
  });

  it('the device is a short badge with the full name as tooltip, never a full device column', () => {
    useRecordTakeStore.setState({ armed: [track('0', 'Kick')] });
    const r = row(render(), '2|0');
    expect(r).toMatch(new RegExp(`class="record-track-device"[^>]*title="${DANTE.name}"[^>]*>Dante<`));
    expect(r).not.toContain(`>${DANTE.name}<`);
  });

  it('default Ch N names are flagged for the muted style; every name carries its tooltip', () => {
    useRecordTakeStore.setState({ armed: [track('0', 'Kick'), track('1')] });
    const html = render();
    expect(row(html, '2|0')).toMatch(/class="record-track-name"[^>]*data-default="false"[^>]*title="Kick"/);
    expect(row(html, '2|1')).toMatch(new RegExp(`class="record-track-name"[^>]*data-default="true"[^>]*title="${defaultTrackName('1')}"`));
  });

  it('a stereo row stacks two meter tracks, L over R', () => {
    useRecordTakeStore.setState({ armed: [track('8-9')] });
    const r = row(render(), '2|8-9');
    expect(r.match(/class="record-track-meter"/g)).toHaveLength(2);
    expect(r).toMatch(/data-leg="l"[\s\S]*data-leg="r"/);
  });

  it('a mono row and a stereo row: number, name, device, input, width, flip state', () => {
    useRecordTakeStore.setState({ armed: [track('4', 'Kick'), track('8-9')] });
    const html = render();
    const mono = row(html, '2|4');
    const stereo = row(html, '2|8-9');
    expect(mono).toContain('data-width="mono"');
    expect(mono).toMatch(/class="record-track-num"[^>]*>1</);
    expect(mono).toMatch(/class="record-track-name"[^>]*value="Kick"/);
    expect(mono).toContain(`title="${DANTE.name}"`);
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
    // The monitor keeps running under the take, so its status stays.
    expect(html).toContain(recordSurfaceStatus('monitoring', 1, false));
  });

  it('shows the monitor status with Hear on, counting inputs, and the Hear toggle pressed', () => {
    useRecordTakeStore.setState({ armed: [track('0'), track('2-3')], hear: true });
    const html = render();
    expect(html).toContain(recordSurfaceStatus('monitoring', 3, true));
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
