// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { afterEach, describe, it, expect, vi } from 'vitest';
import { request } from 'http';
import { MAX_BODY_BYTES, mcpUrl, startMcpServer, type RunningMcpServer } from './server';
import type { McpToolset } from './protocol';

const TOKEN = 'fake-mcp-token-for-tests';
const PING = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
let running: RunningMcpServer | null = null;
const log = vi.fn();

async function start(toolset: McpToolset = { tools: [], call: vi.fn() }): Promise<URL> {
  running = await startMcpServer({ port: 0, token: TOKEN, toolset, appVersion: '1.0.0', log });
  return new URL(running.url);
}

// http.request, not fetch: fetch will not send a chosen Host or Origin.
function send(url: URL, over: { method?: string; path?: string; headers?: Record<string, string>; body?: string } = {}) {
  return new Promise<{ status: number; headers: Record<string, unknown>; body: string }>((resolve, reject) => {
    const headers = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json', ...over.headers };
    const req = request({ host: url.hostname, port: url.port, path: over.path ?? url.pathname, method: over.method ?? 'POST', headers }, (res) => {
      let body = '';
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end(over.body ?? PING);
  });
}

afterEach(async () => {
  await running?.stop();
  running = null;
  log.mockReset();
});

describe('startMcpServer', () => {
  it('listens on this Mac only and answers an authorized request', async () => {
    const url = await start();
    expect(url.hostname).toBe('127.0.0.1');
    const reply = await send(url);
    expect(reply.status).toBe(200);
    expect(reply.headers['cache-control']).toBe('no-store');
    expect(JSON.parse(reply.body)).toEqual({ jsonrpc: '2.0', id: 1, result: {} });
  });

  it.each([
    ['a missing token', { headers: { Authorization: '' } }, 401],
    ['a wrong token', { headers: { Authorization: 'Bearer nope' } }, 401],
    ['a wrong token of the same length', { headers: { Authorization: `Bearer ${'x'.repeat(TOKEN.length)}` } }, 401],
    ['a rebound host name', { headers: { Host: 'evil.example:7413' } }, 403],
    ['a web page origin', { headers: { Origin: 'https://evil.example' } }, 403],
    ['another path', { path: '/' }, 404],
    ['a GET', { method: 'GET' }, 405],
    ['a non-JSON body type', { headers: { 'Content-Type': 'text/plain' } }, 415],
  ])('refuses %s with no body', async (_label, over, status) => {
    const toolset = { tools: [], call: vi.fn() };
    const reply = await send(await start(toolset), over);
    expect(reply).toMatchObject({ status, body: '' });
    expect(toolset.call).not.toHaveBeenCalled();
  });

  it('refuses a body over the size cap, broken JSON, and an unknown protocol version', async () => {
    const url = await start();
    expect((await send(url, { body: ' '.repeat(MAX_BODY_BYTES + 1) })).status).toBe(413);
    expect((await send(url, { body: '{' })).status).toBe(400);
    const reply = await send(url, { headers: { 'MCP-Protocol-Version': '2026-07-28' } });
    expect(reply.status).toBe(400);
    expect(JSON.parse(reply.body).error.code).toBe(-32022);
  });

  it('accepts its own origin and a supported version header, and sends no body for a notification', async () => {
    const url = await start();
    const reply = await send(url, {
      headers: { Origin: url.origin, 'MCP-Protocol-Version': '2025-11-25' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    expect(reply).toMatchObject({ status: 202, body: '' });
  });

  it('drops the connection and logs when a tool call throws', async () => {
    const tool = { name: 'peek', title: '', description: '', inputSchema: {}, annotations: { readOnlyHint: true, openWorldHint: false } } as const;
    const url = await start({ tools: [tool], call: () => Promise.reject(new Error('boom')) });
    await expect(send(url, { body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'peek' } }) })).rejects.toThrow();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('boom'));
  });

  it('rejects when the port is taken, and frees it on stop', async () => {
    const url = await start();
    const again = () => startMcpServer({ port: Number(url.port), token: TOKEN, toolset: { tools: [], call: vi.fn() }, appVersion: '1', log });
    await expect(again()).rejects.toMatchObject({ code: 'EADDRINUSE' });
    await running?.stop();
    running = await again();
    expect(running.url).toBe(mcpUrl(Number(url.port)));
  });
});
