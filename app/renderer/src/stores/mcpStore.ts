// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Renderer view of the local MCP server (ADR-0175). The bearer token stays in
// main: this store only sees whether the server runs and asks main to copy the
// connection details.

import { create } from 'zustand';
import type { StoreApi, UseBoundStore } from 'zustand';
import { getSoundBuddy } from '../useElectron';
import type { McpApi, McpCopyKind, McpStatusDto } from '../../../electron/ipc/api';
import { useSettingsStore } from './settingsStore';

export const MCP_FAILED_ERROR = "Couldn't change AI access. Restart Sound Buddy, then try again.";
export const MCP_COPY_FAILED_ERROR = "Couldn't copy the connection. Check that AI access is on, then try again.";

export interface McpState {
  status: McpStatusDto | null;
  busy: boolean;
  copied: McpCopyKind | null;
  problem: string | null;
  refresh(): Promise<void>;
  setEnabled(enabled: boolean): Promise<void>;
  resetToken(): Promise<void>;
  copy(kind: McpCopyKind): Promise<void>;
}

export function createMcpStore(getApi: () => McpApi): UseBoundStore<StoreApi<McpState>> {
  return create<McpState>()((set, get) => {
    async function change(work: () => Promise<McpStatusDto>): Promise<void> {
      if (get().busy) return;
      set({ busy: true, copied: null, problem: null });
      try {
        set({ status: await work() });
      } catch {
        set({ problem: MCP_FAILED_ERROR });
      } finally {
        set({ busy: false });
      }
    }
    return {
      status: null,
      busy: false,
      copied: null,
      problem: null,
      async refresh() {
        try {
          set({ status: await getApi().getMcpStatus(), copied: null, problem: null });
        } catch {
          set({ status: null });
        }
      },
      setEnabled: (enabled) => change(() => getApi().setMcpEnabled(enabled)),
      resetToken: () => change(() => getApi().resetMcpToken()),
      async copy(kind) {
        const ok = await getApi().copyMcpConnection(kind).catch(() => false);
        set(ok ? { copied: kind, problem: null } : { copied: null, problem: MCP_COPY_FAILED_ERROR });
      },
    };
  });
}

export const useMcpStore = createMcpStore(getSoundBuddy);

// Read the status each time Settings opens, so it is never stale on screen.
useSettingsStore.subscribe((next, prev) => {
  if (next.dialogOpen && !prev.dialogOpen) void useMcpStore.getState().refresh();
});
