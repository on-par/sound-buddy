// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, afterEach } from 'vitest';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import RecordRigBar from './RecordRigBar';
import { RIG_NO_TRACKS_NOTICE, useRecordTakeStore } from './stores/recordTakeStore';
import type { RecordRig } from '../../electron/ipc/api';

const INITIAL_TAKE = useRecordTakeStore.getInitialState();
const KICK = { device: '2', deviceName: 'Dante Virtual Soundcard', channels: '0', label: 'Kick' };

function rig(id: string, name: string): RecordRig {
  return { id, name, tracks: [{ deviceName: KICK.deviceName, channels: '0', label: 'Kick' }], hear: false, savedAt: '2026-12-01T00:00:00.000Z' };
}

afterEach(() => {
  useRecordTakeStore.setState(INITIAL_TAKE);
});

const render = () => renderToString(createElement(RecordRigBar));
const button = (html: string, id: string) => html.match(new RegExp(`<button[^>]*id="${id}"[^>]*>`))?.[0] ?? '';

describe('RecordRigBar', () => {
  it('no rigs: the picker is disabled and so are Recall and Delete; Save waits for a track', () => {
    const html = render();
    expect(html).toMatch(/<div class="select-wrap[^"]*"><select[^>]*id="record-rig-select"[^>]*disabled=""/);
    expect(button(html, 'record-rig-recall')).toContain('disabled=""');
    expect(button(html, 'record-rig-delete')).toContain('disabled=""');
    expect(button(html, 'record-rig-save')).toContain('disabled=""');
    expect(button(html, 'record-rig-save')).toContain(`title="${RIG_NO_TRACKS_NOTICE}"`);
  });

  it('with tracks, Save is enabled', () => {
    useRecordTakeStore.setState({ armed: [KICK] });
    expect(button(render(), 'record-rig-save')).not.toContain('disabled');
  });

  it('rigs present: lists each rig, selects the active one, Recall and Delete enabled', () => {
    useRecordTakeStore.setState({ armed: [KICK], rigs: [rig('a', 'Sunday'), rig('b', 'Youth')], rigId: 'b' });
    const html = render();
    const select = html.slice(html.indexOf('id="record-rig-select"'), html.indexOf('</select>'));
    expect(select.match(/<option/g)).toHaveLength(2);
    expect(select).toMatch(/<option value="b" selected="">Youth</);
    expect(select).not.toContain('disabled');
    expect(button(html, 'record-rig-recall')).not.toContain('disabled');
    expect(button(html, 'record-rig-delete')).not.toContain('disabled');
  });

  it('every rig action is disabled while a take runs', () => {
    useRecordTakeStore.setState({ armed: [KICK], rigs: [rig('a', 'Sunday')], phase: 'recording' });
    const html = render();
    expect(html).toMatch(/id="record-rig-select"[^>]*disabled=""/);
    for (const id of ['record-rig-save', 'record-rig-recall', 'record-rig-delete']) expect(button(html, id)).toContain('disabled=""');
  });
});
