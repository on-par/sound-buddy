// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// The connected console's card channel map (#1942, ADR-0172): what each
// recorder (card/USB) channel carries, read once per console over the
// read-only read-console-card-map IPC. Track/strip naming reads it through
// console-card-names.ts. Factory with an injected API, like consoleStore.ts.

import { create } from 'zustand';
import { getSoundBuddy } from '../useElectron';
import type { ConsoleApi, ConsoleCardChannelDto } from '../../../electron/ipc/api';

export type ConsoleCardMapApi = Pick<ConsoleApi, 'readConsoleCardMap'>;

export const CARD_MAP_FAILED_MESSAGE =
  "Couldn't read the console's routing. Check the console is powered on and reachable on the network, then try Name from console again.";

export interface ConsoleCardMapState {
  ip: string | null;
  status: 'idle' | 'loading' | 'ready' | 'error';
  channels: ConsoleCardChannelDto[] | null;
  error: string | null;
  load(ip: string): Promise<void>;
  clear(): void;
}

export function createConsoleCardMapStore(getApi: () => ConsoleCardMapApi) {
  return create<ConsoleCardMapState>()((set, get) => ({
    ip: null,
    status: 'idle',
    channels: null,
    error: null,

    async load(ip) {
      if (get().ip === ip && get().status === 'loading') return;
      set({ ip, status: 'loading', error: null });
      let result: Awaited<ReturnType<ConsoleCardMapApi['readConsoleCardMap']>>;
      try {
        result = await getApi().readConsoleCardMap(ip);
      } catch {
        result = { success: false, error: CARD_MAP_FAILED_MESSAGE };
      }
      // The console changed (or was cleared) while this read ran.
      if (get().ip !== ip) return;
      if (result.success) set({ status: 'ready', channels: result.channels, error: null });
      else set({ status: 'error', channels: null, error: result.error });
    },

    clear() {
      set({ ip: null, status: 'idle', channels: null, error: null });
    },
  }));
}

export const useConsoleCardMapStore = createConsoleCardMapStore(getSoundBuddy);
