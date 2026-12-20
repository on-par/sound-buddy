// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Pure view model for the vocal EQ coach's "Apply to console" row (#1940,
// ADR-0171). Decides what the engineer sees and why a button is disabled;
// main re-checks every one of these conditions before writing anything.

import type { VocalEqUndoRequest } from '../../../electron/ipc/api';
import type { VocalEqConsoleState } from '../stores/vocalEqConsoleStore';

export const CONSOLE_CHANNEL_COUNT = 32;
export const APPLY_BUTTON_COPY = 'Apply to console';
export const APPLYING_BUTTON_COPY = 'Applying…';
export const UNDO_BUTTON_COPY = 'Undo on console';
export const UNDOING_BUTTON_COPY = 'Undoing…';
export const CHANNEL_PLACEHOLDER_COPY = 'Console channel…';
export const NEEDS_CONSENT_COPY = 'Allow console access first: connect to the console in the Mixer tab and accept the access prompt.';
export const NEEDS_CONNECTION_COPY = 'Connect to the console in the Mixer tab first.';
export const PICK_CHANNEL_COPY = 'Pick the console channel this vocal is on.';
export const BUSY_COPY = 'Wait for the current console change to finish.';
export const RELATIVE_APPLY_NOTE =
  'Apply to console needs a full-EQ result. Connect the console so the coach can read this channel\'s EQ, or untick "Capture is after the channel EQ" if it is not, then Learn again.';

export interface ConsoleWriteViewInput {
  /** Settings ▸ Labs ▸ Vocal EQ coach: apply to console. */
  writeEnabled: boolean;
  consentGranted: boolean;
  connectedIp: string | null;
  /** The coach result's mode, or null when there is no result. */
  suggestionMode: 'absolute' | 'relative' | null;
  channel: number | null;
  channelNames: readonly { index: number; name: string }[];
  status: VocalEqConsoleState['status'];
  undoTarget: VocalEqUndoRequest | null;
  message: string | null;
  error: string | null;
}

export interface ConsoleWriteView {
  visible: boolean;
  channelOptions: { value: string; label: string }[];
  selectedChannel: string;
  showApply: boolean;
  applyLabel: string;
  applyDisabledReason: string | null;
  showUndo: boolean;
  undoLabel: string;
  undoDisabledReason: string | null;
  relativeNote: string | null;
  message: string | null;
  error: string | null;
}

/** The console Apply targets: the selected one, and only while it is being watched. */
export function connectedConsoleIp(s: { selectedIp: string | null; liveStateStatus: string }): string | null {
  return s.selectedIp !== null && s.liveStateStatus === 'watching' ? s.selectedIp : null;
}

export function consoleWriteView(input: ConsoleWriteViewInput): ConsoleWriteView {
  const busy = input.status !== 'idle';
  const showApply = input.suggestionMode === 'absolute';
  const showUndo = input.undoTarget !== null;
  const relativeNote = input.suggestionMode === 'relative' ? RELATIVE_APPLY_NOTE : null;

  let applyDisabledReason: string | null = null;
  if (!input.consentGranted) applyDisabledReason = NEEDS_CONSENT_COPY;
  else if (input.connectedIp === null) applyDisabledReason = NEEDS_CONNECTION_COPY;
  else if (input.channel === null) applyDisabledReason = PICK_CHANNEL_COPY;
  else if (busy) applyDisabledReason = BUSY_COPY;

  let undoDisabledReason: string | null = null;
  if (!input.consentGranted) undoDisabledReason = NEEDS_CONSENT_COPY;
  else if (busy) undoDisabledReason = BUSY_COPY;

  const names = new Map(input.channelNames.map((c) => [c.index, c.name]));
  const channelOptions = [
    { value: '', label: CHANNEL_PLACEHOLDER_COPY },
    ...Array.from({ length: CONSOLE_CHANNEL_COUNT }, (_, i) => {
      const n = i + 1;
      const name = names.get(n);
      return { value: String(n), label: name ? `Ch ${n} · ${name}` : `Ch ${n}` };
    }),
  ];

  return {
    visible: input.writeEnabled && (showApply || showUndo || relativeNote !== null),
    channelOptions,
    selectedChannel: input.channel === null ? '' : String(input.channel),
    showApply,
    applyLabel: input.status === 'applying' ? APPLYING_BUTTON_COPY : APPLY_BUTTON_COPY,
    applyDisabledReason,
    showUndo,
    undoLabel: input.status === 'undoing' ? UNDOING_BUTTON_COPY : UNDO_BUTTON_COPY,
    undoDisabledReason,
    relativeNote,
    message: input.message,
    error: input.error,
  };
}
