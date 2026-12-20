// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, afterEach } from 'vitest';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import RecordSourceSettings from './RecordSourceSettings';
import { useLiveCaptureStore } from './stores/liveCaptureStore';
import { useRecordTakeStore } from './stores/recordTakeStore';
import { channelOptions, RECORD_MAIN_ROW_TITLE } from './record-take';

const INITIAL_LIVE_CAPTURE_STATE = useLiveCaptureStore.getInitialState();
const INITIAL_RECORD_TAKE_STATE = useRecordTakeStore.getInitialState();

afterEach(() => {
  useLiveCaptureStore.setState({
    devices: INITIAL_LIVE_CAPTURE_STATE.devices,
    selectedDevice: INITIAL_LIVE_CAPTURE_STATE.selectedDevice,
    secondaryMeasurement: INITIAL_LIVE_CAPTURE_STATE.secondaryMeasurement,
  });
  useRecordTakeStore.setState(INITIAL_RECORD_TAKE_STATE);
});

function renderMarkup(): string {
  return renderToString(createElement(RecordSourceSettings));
}

const optionLabel = (inputs: number, token: string) => channelOptions(inputs).find((o) => o.value === token)?.label ?? '';
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

describe('RecordSourceSettings (#1648)', () => {
  it('renders one channel picker per source, Main and Measurement only', () => {
    useLiveCaptureStore.setState({
      devices: [
        { index: 3, name: 'X32 USB', channels: 4, default_sr: 48000 },
        { index: 5, name: 'UMIK-1', channels: 1, default_sr: 48000 },
      ],
      selectedDevice: '3',
      secondaryMeasurement: { status: 'active', deviceName: 'UMIK-1' },
    });
    useRecordTakeStore.setState({ mainChannels: '2-3' });

    const html = renderMarkup();

    expect(html.match(/<select/g)).toHaveLength(2);
    expect(html).toMatch(new RegExp(`${escape(RECORD_MAIN_ROW_TITLE)}[\\s\\S]*X32 USB`));
    expect(html).toMatch(/· UMIK-1<\/span>[\s\S]*?id="record-measurement-channels"/);
    // Main offers the device's mono inputs and odd/even pairs, the stereo choice selected.
    const main = html.slice(html.indexOf('id="record-main-channels"'), html.indexOf('id="record-measurement-channels"'));
    expect(main.match(/<option /g)).toHaveLength(channelOptions(4).length);
    expect(main).toContain(`<option value="2-3" selected="">${optionLabel(4, '2-3')}</option>`);
    expect(html).toMatch(new RegExp(`id="record-measurement-channels"[^>]*>[\\s\\S]*<option value="0" selected="">${escape(optionLabel(1, '0'))}</option></select>`));
    expect(html).not.toMatch(/disabled=""/);
  });

  it('labels channel options without dashes (stereo pairs join with +)', () => {
    useLiveCaptureStore.setState({
      devices: [{ index: 3, name: 'X32 USB', channels: 4, default_sr: 48000 }],
      selectedDevice: '3',
    });
    const html = renderMarkup();
    const labels = [...html.matchAll(/<option [^>]*>([^<]*)<\/option>/g)].map((m) => m[1]);
    expect(labels.length).toBeGreaterThan(0);
    for (const label of labels) expect(label).not.toMatch(/[-–—]/);
  });

  it('locks both pickers while a take is recording', () => {
    useRecordTakeStore.setState({ phase: 'recording' });
    const html = renderMarkup();
    expect(html).toMatch(/id="record-main-channels"[^>]*disabled=""/);
    expect(html).toMatch(/id="record-measurement-channels"[^>]*disabled=""/);
  });
});
