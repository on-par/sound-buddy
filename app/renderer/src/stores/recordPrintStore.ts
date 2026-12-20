// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// The Record tab's "Print processed mix" (ADR-0174): the take's print setup
// (off by default) and the running print's status from record-print-event.
// recordTakeStore asks printForTake() for the start-record-take `print`
// option; nothing else in the take changes. A play-out change while printing
// is hot-swapped through set-record-print-mix. Factory with injected deps,
// like recordTakeStore. Pure rules: ../record-print.ts.

import { create } from 'zustand';
import type { StoreApi, UseBoundStore } from 'zustand';
import type { LivePrintEvent, LoadRecordPrintMixResult, OperationResult } from '../../../electron/ipc/api';
import type { SessionMix } from '@sound-buddy/shared';
import {
  DEFAULT_PRINT_SETUP,
  IDLE_PRINT_STATUS,
  buildPrintMix,
  resolvePrint,
  type PrintResolution,
  type PrintSetup,
  type PrintStatus,
} from '../record-print';
import type { RecordTrack } from '../record-tracks';
import { getSoundBuddy } from '../useElectron';

export const PRINT_LOAD_FAILED_ERROR = 'Could not open that mix. Pick the mix.json again, or use the default mix.';

export interface RecordPrintDeps {
  loadRecordPrintMix(trackCount: number): Promise<LoadRecordPrintMixResult | null>;
  setRecordPrintMix(mix: SessionMix): Promise<OperationResult>;
  onRecordPrintEvent(cb: (e: LivePrintEvent) => void): void;
}

export interface RecordPrintState {
  setup: PrintSetup;
  status: PrintStatus;
  error: string | null;
  setEnabled(on: boolean): void;
  setPlayOutPair(first: number | null): Promise<void>;
  loadMix(trackCount: number): Promise<void>;
  useDefaultMix(): void;
  toggleBus(id: string): void;
  /** The start-record-take `print` option for these tracks (null = off). */
  printForTake(tracks: readonly RecordTrack[]): PrintResolution | null;
  onEvent(e: LivePrintEvent): void;
  bindIpcEvents(): void;
}

const fileName = (p: string) => p.split('/').pop() || p;

export function createRecordPrintStore(deps: RecordPrintDeps): UseBoundStore<StoreApi<RecordPrintState>> {
  // Track count of the take that is printing, for hot-swapped mixes.
  let liveTrackCount = 0;
  return create<RecordPrintState>()((set, get) => ({
    setup: DEFAULT_PRINT_SETUP,
    status: IDLE_PRINT_STATUS,
    error: null,

    setEnabled(on) {
      set({ setup: { ...get().setup, enabled: on }, error: null });
    },

    async setPlayOutPair(first) {
      const setup = { ...get().setup, playOutPair: first };
      set({ setup });
      if (get().status.phase !== 'recording') return;
      const result = await deps.setRecordPrintMix(buildPrintMix(setup, liveTrackCount));
      if (!result.success) set({ status: { ...get().status, warning: result.error ?? null } });
    },

    async loadMix(trackCount) {
      let result: LoadRecordPrintMixResult | null;
      try {
        result = await deps.loadRecordPrintMix(trackCount);
      } catch {
        set({ error: PRINT_LOAD_FAILED_ERROR });
        return;
      }
      if (!result) return;
      if (!result.success) {
        set({ error: result.error });
        return;
      }
      const printBuses = result.mix.buses.filter((b) => b.print).map((b) => b.id);
      set({ setup: { ...get().setup, mix: result.mix, mixName: fileName(result.path), printBuses }, error: null });
    },

    useDefaultMix() {
      set({ setup: { ...get().setup, mix: null, mixName: null, printBuses: [] }, error: null });
    },

    toggleBus(id) {
      const { printBuses } = get().setup;
      const next = printBuses.includes(id) ? printBuses.filter((b) => b !== id) : [...printBuses, id];
      set({ setup: { ...get().setup, printBuses: next } });
    },

    printForTake(tracks) {
      const r = resolvePrint(get().setup, tracks);
      if (r?.ok) liveTrackCount = tracks.length;
      return r;
    },

    onEvent(e) {
      const status = get().status;
      switch (e.type) {
        case 'started':
          set({
            status: {
              phase: 'recording', prints: e.prints.map((p) => p.id), roundTripMs: e.latency.roundTripMs ?? null,
              inputMs: e.latency.inputMs, xruns: 0, warning: null,
            },
          });
          return;
        case 'xrun':
          set({ status: { ...status, xruns: e.overloads + e.renderErrors + (e.droppedFrames > 0 ? 1 : 0) } });
          return;
        case 'warning':
        case 'error':
          set({ status: { ...status, warning: e.message } });
          return;
        case 'mix-applied':
          set({ status: { ...status, warning: null } });
          return;
        case 'stopped':
          set({ status: IDLE_PRINT_STATUS });
          return;
        default:
          // Meters are per-cycle levels; the track list meters come from the record monitor.
          return;
      }
    },

    bindIpcEvents() {
      deps.onRecordPrintEvent((e) => get().onEvent(e));
    },
  }));
}

/* c8 ignore start -- production wiring onto window.soundBuddy; the store is
   covered through createRecordPrintStore with injected deps. */
export const useRecordPrintStore = createRecordPrintStore({
  loadRecordPrintMix: (n) => getSoundBuddy().loadRecordPrintMix(n),
  setRecordPrintMix: (mix) => getSoundBuddy().setRecordPrintMix(mix),
  onRecordPrintEvent: (cb) => getSoundBuddy().onRecordPrintEvent(cb),
});
/* c8 ignore stop */
