// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect } from 'vitest';
import {
  consoleWriteView,
  connectedConsoleIp,
  NEEDS_CONSENT_COPY,
  NEEDS_CONNECTION_COPY,
  PICK_CHANNEL_COPY,
  BUSY_COPY,
  RELATIVE_APPLY_NOTE,
  APPLY_BUTTON_COPY,
  APPLYING_BUTTON_COPY,
  UNDO_BUTTON_COPY,
  UNDOING_BUTTON_COPY,
  CONSOLE_CHANNEL_COUNT,
  type ConsoleWriteViewInput,
} from './console-write-view';

const IP = '192.168.1.50';
const base: ConsoleWriteViewInput = {
  writeEnabled: true,
  consentGranted: true,
  connectedIp: IP,
  suggestionMode: 'absolute',
  channel: 3,
  channelNames: [{ index: 3, name: 'Lead Vox' }],
  status: 'idle',
  undoTarget: null,
  message: null,
  error: null,
};

describe('connectedConsoleIp', () => {
  it('is the selected console only while its live state is being watched', () => {
    expect(connectedConsoleIp({ selectedIp: IP, liveStateStatus: 'watching' })).toBe(IP);
    expect(connectedConsoleIp({ selectedIp: IP, liveStateStatus: 'starting' })).toBeNull();
    expect(connectedConsoleIp({ selectedIp: null, liveStateStatus: 'watching' })).toBeNull();
  });
});

describe('consoleWriteView', () => {
  it('is hidden while the Labs opt-in is off, whatever else is true', () => {
    expect(consoleWriteView({ ...base, writeEnabled: false, undoTarget: { ip: IP, channel: 3 } }).visible).toBe(false);
  });

  it('offers an enabled Apply on an absolute result with consent, a connection and a channel', () => {
    const v = consoleWriteView(base);
    expect(v).toMatchObject({ visible: true, showApply: true, applyDisabledReason: null, applyLabel: APPLY_BUTTON_COPY, showUndo: false, relativeNote: null });
    expect(v.channelOptions).toHaveLength(CONSOLE_CHANNEL_COUNT + 1);
    expect(v.channelOptions[CONSOLE_CHANNEL_COUNT]).toEqual({ value: '32', label: 'Ch 32' });
    expect(v.channelOptions[0]).toEqual({ value: '', label: 'Console channel…' });
    expect(v.channelOptions[1]).toEqual({ value: '1', label: 'Ch 1' });
    expect(v.channelOptions[3]).toEqual({ value: '3', label: 'Ch 3 · Lead Vox' });
    expect(v.selectedChannel).toBe('3');
  });

  it('gives the first blocking reason, most fundamental first', () => {
    expect(consoleWriteView({ ...base, consentGranted: false, connectedIp: null }).applyDisabledReason).toBe(NEEDS_CONSENT_COPY);
    expect(consoleWriteView({ ...base, connectedIp: null, channel: null }).applyDisabledReason).toBe(NEEDS_CONNECTION_COPY);
    expect(consoleWriteView({ ...base, channel: null }).applyDisabledReason).toBe(PICK_CHANNEL_COPY);
    expect(consoleWriteView({ ...base, status: 'undoing' }).applyDisabledReason).toBe(BUSY_COPY);
    expect(consoleWriteView({ ...base, channel: null }).selectedChannel).toBe('');
  });

  it('shows no Apply on a relative result, with a note on how to get a full one', () => {
    const v = consoleWriteView({ ...base, suggestionMode: 'relative' });
    expect(v).toMatchObject({ visible: true, showApply: false, relativeNote: RELATIVE_APPLY_NOTE });
    expect(consoleWriteView({ ...base, suggestionMode: null })).toMatchObject({ visible: false, relativeNote: null });
  });

  it('shows Undo once main holds a snapshot, even after the result is gone', () => {
    const v = consoleWriteView({ ...base, suggestionMode: null, undoTarget: { ip: IP, channel: 3 } });
    expect(v).toMatchObject({ visible: true, showApply: false, showUndo: true, undoDisabledReason: null, undoLabel: UNDO_BUTTON_COPY });
    expect(consoleWriteView({ ...base, undoTarget: { ip: IP, channel: 3 }, consentGranted: false }).undoDisabledReason).toBe(NEEDS_CONSENT_COPY);
  });

  it('labels the busy button and blocks the other', () => {
    const applying = consoleWriteView({ ...base, status: 'applying', undoTarget: { ip: IP, channel: 3 } });
    expect(applying).toMatchObject({ applyLabel: APPLYING_BUTTON_COPY, undoDisabledReason: BUSY_COPY });
    const undoing = consoleWriteView({ ...base, status: 'undoing', undoTarget: { ip: IP, channel: 3 } });
    expect(undoing).toMatchObject({ undoLabel: UNDOING_BUTTON_COPY, applyDisabledReason: BUSY_COPY });
  });

  it('passes main’s message and error through', () => {
    expect(consoleWriteView({ ...base, message: 'Applied', error: 'Muted' })).toMatchObject({ message: 'Applied', error: 'Muted' });
  });
});
