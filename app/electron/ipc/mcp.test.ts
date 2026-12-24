// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const electronState = vi.hoisted(() => ({
  userData: '',
  clipboard: '',
  handles: new Map<string, (...args: unknown[]) => unknown>(),
}));
vi.mock('electron', () => ({
  app: { getPath: () => electronState.userData, on: () => undefined },
  clipboard: { writeText: (text: string) => { electronState.clipboard = text; } },
  ipcMain: { handle: (channel: string, fn: (...args: unknown[]) => unknown) => electronState.handles.set(channel, fn) },
}));

import { saveAnalysisSummary } from '../storage';
import { updateSettings } from '../settings';
import { CONSENT_NEEDED_ERROR } from '../mcp/tools';
import { mcpUrl } from '../mcp/server';
import type { McpAccess } from '../mcp/access-store';
import type { AnalysisSummary } from './api';
import {
  connectionText, createMcpService, defaultMcpDeps, isLocalConsoleIp, PORT_IN_USE_ERROR, registerMcpHandlers, SAVE_FAILED_ERROR, START_FAILED_ERROR, type McpIpcDeps,
} from './mcp';

function setup(saved: McpAccess = { enabled: false, token: 'saved-token' }) {
  const stop = vi.fn(async () => undefined);
  const deps = {
    handle: vi.fn(),
    store: { load: vi.fn(() => saved), save: vi.fn() },
    start: vi.fn(async () => ({ url: mcpUrl(), stop })),
    toolset: { tools: [], call: vi.fn() },
    appVersion: () => '1.0.0',
    copy: vi.fn(),
    log: vi.fn(),
  };
  return { deps, stop, service: createMcpService(deps as unknown as McpIpcDeps) };
}
const OFF = { running: false, url: mcpUrl(), error: null };
const ON = { ...OFF, running: true };

describe('createMcpService', () => {
  it('stays off at launch unless the user left it on', async () => {
    const off = setup();
    expect(await off.service.resume()).toEqual(OFF);
    expect(off.deps.start).not.toHaveBeenCalled();
    const on = setup({ enabled: true, token: 'saved-token' });
    expect(await on.service.resume()).toEqual(ON);
    expect(on.deps.start).toHaveBeenCalledWith(expect.objectContaining({ token: 'saved-token' }));
  });

  it('turns on and off, saving each choice', async () => {
    const { deps, stop, service } = setup();
    expect(await service.setEnabled(true)).toEqual(ON);
    expect(deps.store.save).toHaveBeenLastCalledWith({ enabled: true, token: 'saved-token' });
    expect(await service.setEnabled(false)).toEqual(OFF);
    expect(deps.store.save).toHaveBeenLastCalledWith({ enabled: false, token: 'saved-token' });
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('starts one server for two quick clicks', async () => {
    const { deps, service } = setup();
    await Promise.all([service.setEnabled(true), service.setEnabled(true)]);
    expect(deps.start).toHaveBeenCalledTimes(1);
  });

  it('says why it could not start, and clears that on the next change', async () => {
    const { deps, service } = setup();
    deps.start.mockRejectedValueOnce(Object.assign(new Error('taken'), { code: 'EADDRINUSE' }));
    expect(await service.setEnabled(true)).toEqual({ ...OFF, error: PORT_IN_USE_ERROR });
    deps.start.mockRejectedValueOnce(new Error('other'));
    expect((await service.setEnabled(true)).error).toBe(START_FAILED_ERROR);
    expect(await service.setEnabled(true)).toEqual(ON);
  });

  it('does not start when the choice cannot be saved, and still stops', async () => {
    const { deps, stop, service } = setup();
    deps.store.save.mockImplementationOnce(() => { throw new Error('disk full'); });
    expect(await service.setEnabled(true)).toEqual({ ...OFF, error: SAVE_FAILED_ERROR });
    expect(deps.start).not.toHaveBeenCalled();
    await service.setEnabled(true);
    deps.store.save.mockImplementationOnce(() => { throw new Error('disk full'); });
    expect(await service.setEnabled(false)).toEqual({ ...OFF, error: SAVE_FAILED_ERROR });
    expect(stop).toHaveBeenCalled();
  });

  it('a new token restarts a running server with it, and leaves a stopped one stopped', async () => {
    const { deps, stop, service } = setup();
    expect(await service.resetToken()).toEqual(OFF);
    expect(deps.start).not.toHaveBeenCalled();
    await service.setEnabled(true);
    const before = deps.start.mock.calls[0] as unknown as [{ token: string }];
    expect(await service.resetToken()).toEqual(ON);
    const after = deps.start.mock.calls[1] as unknown as [{ token: string }];
    expect(stop).toHaveBeenCalledTimes(1);
    expect(after[0].token).not.toBe(before[0].token);
    deps.store.save.mockImplementationOnce(() => { throw new Error('disk full'); });
    expect(await service.resetToken()).toEqual({ ...ON, error: SAVE_FAILED_ERROR });
  });

  it('copies the connection only while running', async () => {
    const { deps, service } = setup();
    expect(service.copy('command')).toBe(false);
    expect(deps.copy).not.toHaveBeenCalled();
    await service.setEnabled(true);
    expect(service.copy('command')).toBe(true);
    expect(deps.copy).toHaveBeenCalledWith(connectionText('command', mcpUrl(), 'saved-token'));
  });
});

describe('connectionText', () => {
  it('is a Claude Code command or an mcpServers block', () => {
    expect(connectionText('command', mcpUrl(), 'T')).toBe(
      'claude mcp add --transport http --scope user sound-buddy http://127.0.0.1:7413/mcp --header "Authorization: Bearer T"'
    );
    expect(JSON.parse(connectionText('json', mcpUrl(), 'T'))).toEqual({
      mcpServers: { 'sound-buddy': { type: 'http', url: mcpUrl(), headers: { Authorization: 'Bearer T' } } },
    });
  });
});

describe('isLocalConsoleIp', () => {
  it.each(['10.0.0.5', '172.16.0.1', '172.31.9.9', '192.168.1.50'])('allows %s', (ip) => expect(isLocalConsoleIp(ip)).toBe(true));
  it.each(['8.8.8.8', '172.32.0.1', '127.0.0.1', '255.255.255.255', 'console.local', '', undefined, 5])('refuses %s', (ip) => expect(isLocalConsoleIp(ip)).toBe(false));
});

describe('registerMcpHandlers with the real dependencies', () => {
  beforeEach(() => { electronState.userData = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-mcp-ipc-')); });
  afterEach(() => fs.rmSync(electronState.userData, { recursive: true, force: true }));

  it('reads a saved score, needs consent for the console, and copies without returning the token', async () => {
    const storageDir = path.join(electronState.userData, 'recordings');
    updateSettings({ storageDir, consoleNetworkConsentGranted: false });
    const summary: AnalysisSummary = { date: '2026-12-20T16:00:00.000Z', sourceFilename: 'sunday.wav', gradeLetter: 'B', score: 84, recordingType: 'full-mix', topFixes: [] };
    await saveAnalysisSummary(path.join(storageDir, 'history'), summary);

    const real = defaultMcpDeps();
    const start = vi.fn(async () => ({ url: mcpUrl(), stop: async () => undefined }));
    registerMcpHandlers({ ...real, start });
    const invoke = (channel: string, ...args: unknown[]) => electronState.handles.get(channel)?.({}, ...args);

    expect(await invoke('get-mcp-status')).toEqual(OFF);
    expect(await invoke('set-mcp-enabled', 'yes')).toEqual(OFF);
    expect(await invoke('set-mcp-enabled', true)).toEqual(ON);
    expect(await invoke('copy-mcp-connection', 'command')).toBe(true);
    expect(electronState.clipboard).toMatch(/^claude mcp add .*Bearer [A-Za-z0-9_-]{43}"$/);
    expect(await invoke('copy-mcp-connection', 'anything')).toBe(true);
    expect(JSON.parse(electronState.clipboard)).toHaveProperty('mcpServers');
    expect(await invoke('reset-mcp-token')).toEqual(ON);

    expect(JSON.parse((await real.toolset.call('get_latest_score', {})).content[0].text)).toMatchObject({ score: 84, gradeLetter: 'B' });
    for (const [name, args] of [['find_consoles', {}], ['list_channels', { ip: '192.168.1.50' }], ['get_channel', { channel: 1 }]] as const) {
      expect(await real.toolset.call(name, args)).toMatchObject({ isError: true, content: [{ text: CONSENT_NEEDED_ERROR }] });
    }
  });
});
