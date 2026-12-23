// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// MCP access IPC (ADR-0175): turn the local MCP server on or off, and copy what
// an AI app needs to connect. The token goes from main straight to the
// clipboard; it is never sent to the renderer.

import { app, clipboard, ipcMain } from 'electron';
import * as fs from 'fs';
import { BlockList } from 'net';
import * as path from 'path';
import { resolveAppVersion } from '../app-version';
import { log, logWarn } from '../logger';
import { getSettings } from '../settings';
import { listAnalysisSummaries } from '../storage';
import { createAccessStore, newMcpToken, type McpAccess, type McpAccessStore } from '../mcp/access-store';
import { MCP_PORT, mcpUrl, startMcpServer, type McpServerOptions, type RunningMcpServer } from '../mcp/server';
import { createMcpToolset } from '../mcp/tools';
import type { McpToolset } from '../mcp/protocol';
import type { McpCopyKind, McpStatusDto } from './api';
import { isValidConsoleIp } from './console';
import { readOneChannel } from './console-channel-read';
import { readChannelStates } from './console-channel-state';
import { discoverConsoles } from './console-discovery';
import { APP_ROOT, defaultRecordDir } from './shared';

export const PORT_IN_USE_ERROR = `Port ${MCP_PORT} is in use. Quit any other copy of Sound Buddy, then turn AI access on again.`;
export const START_FAILED_ERROR = "Couldn't turn AI access on. Restart Sound Buddy, then try again.";
export const SAVE_FAILED_ERROR =
  "Couldn't save the AI access setting. Check that Sound Buddy can write to its Application Support folder, then try again.";

const PRIVATE_NETWORKS = new BlockList();
PRIVATE_NETWORKS.addSubnet('10.0.0.0', 8);
PRIVATE_NETWORKS.addSubnet('172.16.0.0', 12);
PRIVATE_NETWORKS.addSubnet('192.168.0.0', 16);

/** An AI app supplies this address, so only a private one is ever contacted. */
export function isLocalConsoleIp(ip: unknown): ip is string {
  return isValidConsoleIp(ip) && PRIVATE_NETWORKS.check(ip);
}

export function connectionText(kind: McpCopyKind, url: string, token: string): string {
  if (kind === 'command') {
    return `claude mcp add --transport http --scope user sound-buddy ${url} --header "Authorization: Bearer ${token}"`;
  }
  const server = { type: 'http', url, headers: { Authorization: `Bearer ${token}` } };
  return JSON.stringify({ mcpServers: { 'sound-buddy': server } }, null, 2);
}

export interface McpIpcDeps {
  handle(channel: string, fn: (event: unknown, ...args: unknown[]) => unknown): void;
  store: McpAccessStore;
  start(opts: McpServerOptions): Promise<RunningMcpServer>;
  toolset: McpToolset;
  appVersion(): string;
  copy(text: string): void;
  log(message: string): void;
}

export function createMcpService(deps: McpIpcDeps) {
  let access: McpAccess | null = null;
  let server: RunningMcpServer | null = null;
  let error: string | null = null;
  // One change at a time, so a fast double click can't start two servers.
  let queue: Promise<unknown> = Promise.resolve();

  const current = (): McpAccess => (access ??= deps.store.load());
  const status = (): McpStatusDto => ({ running: server !== null, url: server?.url ?? mcpUrl(), error });

  async function stop(): Promise<void> {
    const running = server;
    server = null;
    await running?.stop();
  }

  async function start(): Promise<void> {
    if (server) return;
    try {
      server = await deps.start({ token: current().token, toolset: deps.toolset, appVersion: deps.appVersion(), log: deps.log });
    } catch (err) {
      deps.log(`mcp: start failed: ${String(err)}`);
      error = (err as { code?: string }).code === 'EADDRINUSE' ? PORT_IN_USE_ERROR : START_FAILED_ERROR;
    }
  }

  function save(next: McpAccess): boolean {
    try {
      deps.store.save(next);
      access = next;
      return true;
    } catch (err) {
      deps.log(`mcp: save failed: ${String(err)}`);
      error = SAVE_FAILED_ERROR;
      return false;
    }
  }

  function change(work: () => Promise<void>): Promise<McpStatusDto> {
    const next = queue.then(async () => {
      error = null;
      await work();
      return status();
    });
    queue = next;
    return next;
  }

  return {
    status,
    /** At launch: start again only if the user left it on. */
    resume: () => change(async () => { if (current().enabled) await start(); }),
    setEnabled: (enabled: boolean) =>
      change(async () => {
        // Turning off always stops the server, even if saving fails.
        if (!enabled) await stop();
        if (save({ ...current(), enabled }) && enabled) await start();
      }),
    /** A new token cuts off every AI app that has the old one. */
    resetToken: () =>
      change(async () => {
        const wasRunning = server !== null;
        if (!save({ ...current(), token: newMcpToken() })) return;
        await stop();
        if (wasRunning) await start();
      }),
    copy(kind: McpCopyKind): boolean {
      if (!server) return false;
      deps.copy(connectionText(kind, server.url, current().token));
      return true;
    },
  };
}

export function defaultMcpDeps(): McpIpcDeps {
  const console = { log };
  return {
    handle: (channel, fn) => ipcMain.handle(channel, fn),
    store: createAccessStore(fs, () => app.getPath('userData')),
    start: startMcpServer,
    toolset: createMcpToolset({
      getSettings,
      listScores: (limit) => listAnalysisSummaries(path.join(defaultRecordDir(), 'history'), limit),
      findConsoles: () => discoverConsoles(console, getSettings()),
      isLocalConsoleIp,
      readChannels: (ip) => readChannelStates(console, getSettings(), ip),
      readChannel: (ip, channel) => readOneChannel(console, getSettings(), ip, channel),
      log: logWarn,
    }),
    appVersion: () => resolveAppVersion(APP_ROOT),
    copy: (text) => clipboard.writeText(text),
    log: logWarn,
  };
}

export function registerMcpHandlers(deps: McpIpcDeps = defaultMcpDeps()): void {
  const service = createMcpService(deps);
  deps.handle('get-mcp-status', () => service.status());
  deps.handle('set-mcp-enabled', (_event, enabled) => service.setEnabled(enabled === true));
  deps.handle('reset-mcp-token', () => service.resetToken());
  deps.handle('copy-mcp-connection', (_event, kind) => service.copy(kind === 'command' ? 'command' : 'json'));
  void service.resume();
}
