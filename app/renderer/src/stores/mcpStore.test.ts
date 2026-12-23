// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { afterEach, describe, it, expect, vi } from 'vitest';
import type { McpApi, McpStatusDto } from '../../../electron/ipc/api';
import { createMcpStore, MCP_COPY_FAILED_ERROR, MCP_FAILED_ERROR, useMcpStore } from './mcpStore';
import { useSettingsStore } from './settingsStore';

const OFF: McpStatusDto = { running: false, url: 'http://127.0.0.1:7413/mcp', error: null };
const ON: McpStatusDto = { ...OFF, running: true };

function setup(over: Partial<McpApi> = {}) {
  const api = {
    getMcpStatus: vi.fn(async () => OFF),
    setMcpEnabled: vi.fn(async (enabled: boolean) => (enabled ? ON : OFF)),
    resetMcpToken: vi.fn(async () => ON),
    copyMcpConnection: vi.fn(async () => true),
    ...over,
  };
  return { api, store: createMcpStore(() => api) };
}

afterEach(() => {
  vi.restoreAllMocks();
  useSettingsStore.setState({ dialogOpen: false });
});

describe('mcpStore', () => {
  it('reads the status, and shows none when the bridge fails', async () => {
    const { store } = setup();
    await store.getState().refresh();
    expect(store.getState().status).toEqual(OFF);
    const broken = setup({ getMcpStatus: () => Promise.reject(new Error('no bridge')) });
    await broken.store.getState().refresh();
    expect(broken.store.getState().status).toBeNull();
  });

  it('turns on, makes a new key, and ignores a second click while busy', async () => {
    const { api, store } = setup();
    const first = store.getState().setEnabled(true);
    expect(store.getState().busy).toBe(true);
    await store.getState().setEnabled(false);
    await first;
    expect(api.setMcpEnabled).toHaveBeenCalledTimes(1);
    expect(api.setMcpEnabled).toHaveBeenCalledWith(true);
    expect(store.getState()).toMatchObject({ status: ON, busy: false });
    await store.getState().resetToken();
    expect(api.resetMcpToken).toHaveBeenCalledTimes(1);
  });

  it('says so when a change fails, and can be tried again', async () => {
    const { store } = setup({ setMcpEnabled: () => Promise.reject(new Error('ipc')) });
    await store.getState().setEnabled(true);
    expect(store.getState()).toMatchObject({ busy: false, problem: MCP_FAILED_ERROR });
  });

  it('marks what was copied, and explains a copy that did not happen', async () => {
    const { store } = setup();
    await store.getState().copy('json');
    expect(store.getState()).toMatchObject({ copied: 'json', problem: null });
    for (const copyMcpConnection of [async () => false, () => Promise.reject(new Error('ipc'))]) {
      const failed = setup({ copyMcpConnection });
      await failed.store.getState().copy('command');
      expect(failed.store.getState()).toMatchObject({ copied: null, problem: MCP_COPY_FAILED_ERROR });
    }
  });

  it('refreshes when Settings opens, not on other settings changes', () => {
    const refresh = vi.spyOn(useMcpStore.getState(), 'refresh').mockResolvedValue();
    useSettingsStore.setState({ dialogOpen: true });
    useSettingsStore.setState({ dialogOpen: true });
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});
