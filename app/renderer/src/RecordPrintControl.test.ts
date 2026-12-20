// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, afterEach } from 'vitest';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import RecordPrintControl, { DRY_STEMS_NOTE, PRINT_TOGGLE_LABEL } from './RecordPrintControl';
import { useRecordPrintStore } from './stores/recordPrintStore';
import { useRecordTakeStore } from './stores/recordTakeStore';
import { DEFAULT_PRINT_SETUP } from './record-print';
import type { SessionMixDto } from '../../electron/ipc/api';

const INITIAL_PRINT = useRecordPrintStore.getInitialState();
const INITIAL_TAKE = useRecordTakeStore.getInitialState();
const KICK = { device: '4', deviceName: 'M32 Card', channels: '0', label: 'Kick' };
const LOADED: SessionMixDto = {
  version: 1,
  tracks: [{ trackId: 't1', gainDb: 0, pan: 0, mute: false, solo: false, destination: 'main', sends: [], inserts: [], directOut: null }],
  buses: [{ id: 'verb', name: 'Verb', kind: 'aux', gainDb: 0, mute: false, output: 'main', inserts: [], print: true }],
  main: { gainDb: 0, mute: false, output: [0, 1], inserts: [] },
};

afterEach(() => {
  useRecordPrintStore.setState(INITIAL_PRINT);
  useRecordTakeStore.setState(INITIAL_TAKE);
});

const render = () => renderToString(createElement(RecordPrintControl));
const tag = (html: string, id: string) => html.match(new RegExp(`<(?:input|select|button)[^>]*id="${id}"[^>]*>`))?.[0] ?? '';

describe('RecordPrintControl', () => {
  it('is an opt-in toggle, off by default, that says dry stems are always recorded', () => {
    const html = render();
    expect(html).toContain(PRINT_TOGGLE_LABEL);
    expect(tag(html, 'record-print-toggle')).not.toContain('checked');
    expect(html).toContain(DRY_STEMS_NOTE);
    expect(html).not.toContain('id="record-print-output"');
  });

  it('when on with the default mix: mix choice, Load, and Play out pairs (off by default)', () => {
    useRecordPrintStore.setState({ setup: { ...DEFAULT_PRINT_SETUP, enabled: true } });
    const html = render();
    expect(tag(html, 'record-print-toggle')).toContain('checked=""');
    expect(html).toContain('Default mix (every track to Main)');
    expect(html).toContain('id="record-print-load"');
    const out = html.slice(html.indexOf('id="record-print-output"'), html.indexOf('</select>', html.indexOf('id="record-print-output"')));
    expect(out.match(/<option/g)).toHaveLength(17);
    expect(out).toMatch(/<option value="" selected="">Off \(print only\)/);
    expect(out).toContain('Outputs 31–32');
    expect(html).toContain('Main is always printed.');
  });

  it('lists the loaded mix buses as print checkboxes', () => {
    useRecordPrintStore.setState({ setup: { ...DEFAULT_PRINT_SETUP, enabled: true, mix: LOADED, mixName: 'sunday.json', printBuses: ['verb'] } });
    const html = render();
    expect(html).toContain('sunday.json');
    expect(tag(html, 'record-print-bus-verb')).toContain('checked=""');
    expect(html).toContain('Verb');
  });

  it('while recording: setup locked except Play out, and the status line shows', () => {
    useRecordTakeStore.setState({ phase: 'recording', armed: [KICK] });
    useRecordPrintStore.setState({
      setup: { ...DEFAULT_PRINT_SETUP, enabled: true, playOutPair: 0 },
      status: { phase: 'recording', prints: ['main'], roundTripMs: 10.5, inputMs: 5, xruns: 0, warning: null },
    });
    const html = render();
    expect(tag(html, 'record-print-toggle')).toContain('disabled=""');
    expect(tag(html, 'record-print-load')).toContain('disabled=""');
    expect(tag(html, 'record-print-output')).not.toContain('disabled');
    expect(html).toContain('Printing Main · 10.5 ms round trip');
  });

  it('shows a load error', () => {
    useRecordPrintStore.setState({ setup: { ...DEFAULT_PRINT_SETUP, enabled: true }, error: 'Wrong tracks.' });
    expect(render()).toMatch(/role="alert"[^>]*>Wrong tracks\./);
  });
});
