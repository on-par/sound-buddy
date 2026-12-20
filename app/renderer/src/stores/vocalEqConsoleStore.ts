// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Vocal EQ coach "Apply to console" / "Undo on console" (#1940, ADR-0171).
// Explicit buttons only: nothing here runs on a timer or on a new Learn
// result. Main owns every safety decision (consent + Labs gate, payload
// validation, mute refusal, caps, the undo snapshot); this store only sends
// the request, shows main's answer, and remembers which console + channel
// Undo targets. Deps are injected so the store is testable without Electron.

import { create } from 'zustand';
import type { StoreApi, UseBoundStore } from 'zustand';
import type { VocalEqSuggestion } from '@sound-buddy/audio-engine/dist/vocal-eq/index.js';
import type {
  VocalEqApplyRequest,
  VocalEqConsoleWriteResult,
  VocalEqUndoRequest,
} from '../../../electron/ipc/api';
import { getSoundBuddy } from '../useElectron';

export const APPLY_FAILED_COPY =
  'Sound Buddy could not reach its console connection. Restart Sound Buddy, reconnect to the console, then try again.';

export interface VocalEqConsoleDeps {
  apply(request: VocalEqApplyRequest): Promise<VocalEqConsoleWriteResult>;
  undo(request: VocalEqUndoRequest): Promise<VocalEqConsoleWriteResult>;
}

export interface VocalEqConsoleState {
  /** 1-based console input channel the engineer picked; null until they pick. */
  channel: number | null;
  status: 'idle' | 'applying' | 'undoing';
  /** Where Undo goes: the console + channel main holds a snapshot for. */
  undoTarget: VocalEqUndoRequest | null;
  message: string | null;
  error: string | null;
  setChannel(channel: number | null): void;
  apply(ip: string, suggestion: VocalEqSuggestion): Promise<void>;
  undo(): Promise<void>;
}

export type VocalEqConsoleStore = UseBoundStore<StoreApi<VocalEqConsoleState>>;

/** Only the numbers main needs: the HPF and each bell band's freq/gain/Q. */
export function applyRequestFor(ip: string, channel: number, suggestion: VocalEqSuggestion): VocalEqApplyRequest {
  return {
    ip,
    channel,
    hpf: { freqHz: suggestion.hpf.freqHz, slope: suggestion.hpf.slope },
    bands: suggestion.bands.map((b) => ({ type: 'peq' as const, freqHz: b.freqHz, gainDb: b.gainDb, q: b.q })),
  };
}

function appliedCopy(channel: number, mismatches: readonly string[]): string {
  if (mismatches.length === 0) return `Applied to channel ${channel}. Undo on console puts back what it had.`;
  return `Applied to channel ${channel}, but the console reports different values for: ${mismatches.join('; ')}. Check the channel, or press Undo on console.`;
}

function undoneCopy(channel: number, mismatches: readonly string[]): string {
  if (mismatches.length === 0) return `Channel ${channel} is back to the EQ it had before.`;
  return `Undo was sent to channel ${channel}, but the console reports different values for: ${mismatches.join('; ')}. Press Undo on console again.`;
}

export function createVocalEqConsoleStore(deps: VocalEqConsoleDeps): VocalEqConsoleStore {
  return create<VocalEqConsoleState>()((set, get) => ({
    channel: null,
    status: 'idle',
    undoTarget: null,
    message: null,
    error: null,

    setChannel: (channel) => set({ channel, error: null }),

    apply: async (ip, suggestion) => {
      const { channel, status } = get();
      if (channel === null || status !== 'idle') return;
      set({ status: 'applying', message: null, error: null });
      try {
        const result = await deps.apply(applyRequestFor(ip, channel, suggestion));
        const undoTarget = result.undoAvailable ? { ip, channel } : get().undoTarget;
        if (result.success) set({ undoTarget, message: appliedCopy(channel, result.mismatches) });
        else set({ undoTarget, error: result.error });
      } catch {
        set({ error: APPLY_FAILED_COPY });
      } finally {
        set({ status: 'idle' });
      }
    },

    undo: async () => {
      const { undoTarget, status } = get();
      if (undoTarget === null || status !== 'idle') return;
      set({ status: 'undoing', message: null, error: null });
      try {
        const result = await deps.undo(undoTarget);
        const next = result.undoAvailable ? undoTarget : null;
        if (result.success) set({ undoTarget: next, message: undoneCopy(undoTarget.channel, result.mismatches) });
        else set({ undoTarget: next, error: result.error });
      } catch {
        set({ error: APPLY_FAILED_COPY });
      } finally {
        set({ status: 'idle' });
      }
    },
  }));
}

export const useVocalEqConsoleStore = createVocalEqConsoleStore({
  apply: (request) => getSoundBuddy().applyVocalEqToConsole(request),
  undo: (request) => getSoundBuddy().undoVocalEqOnConsole(request),
});
