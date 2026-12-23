// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, vi } from 'vitest';
import { handleMcpMessage, MCP_PROTOCOL_VERSIONS, parseErrorReply, unsupportedVersionReply, type McpToolset } from './protocol';

function toolset(): McpToolset & { call: ReturnType<typeof vi.fn> } {
  return {
    tools: [{ name: 'peek', title: 'Peek', description: 'Looks.', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true, openWorldHint: false } }],
    call: vi.fn(async () => ({ content: [{ type: 'text' as const, text: '{"ok":true}' }] })),
  };
}
const send = (message: unknown, tools = toolset()) => handleMcpMessage(message, tools, '1.2.3');
const request = (method: string, params?: unknown) => ({ jsonrpc: '2.0', id: 7, method, ...(params === undefined ? {} : { params }) });

describe('handleMcpMessage', () => {
  it.each([null, [], 'x', { id: 1, method: 'ping' }, { jsonrpc: '2.0', id: 1 }, { jsonrpc: '2.0', id: 1.5, method: 'ping' }, { jsonrpc: '2.0', id: null, method: 'ping' }])(
    'refuses %j as an invalid request',
    async (message) => {
      expect(await send(message)).toMatchObject({ status: 400, body: { id: null, error: { code: -32600 } } });
    }
  );

  it.each(MCP_PROTOCOL_VERSIONS)('initialize agrees on a supported version (%s)', async (protocolVersion) => {
    expect(await send(request('initialize', { protocolVersion }))).toEqual({
      status: 200,
      body: { jsonrpc: '2.0', id: 7, result: { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'sound-buddy', title: 'Sound Buddy', version: '1.2.3' } } },
    });
  });

  it('initialize offers its newest version to a client asking for another, and needs a version', async () => {
    expect(await send(request('initialize', { protocolVersion: '2099-01-01' }))).toMatchObject({ body: { result: { protocolVersion: MCP_PROTOCOL_VERSIONS[0] } } });
    expect(await send(request('initialize'))).toMatchObject({ body: { error: { code: -32602 } } });
  });

  it('answers ping and lists the tools', async () => {
    expect(await send(request('ping'))).toMatchObject({ status: 200, body: { result: {} } });
    expect(await send(request('tools/list'))).toMatchObject({ body: { result: { tools: [{ name: 'peek' }] } } });
  });

  it('calls a known tool with its arguments', async () => {
    const tools = toolset();
    expect(await send(request('tools/call', { name: 'peek', arguments: { a: 1 } }), tools)).toMatchObject({ body: { result: { content: [{ text: '{"ok":true}' }] } } });
    expect(tools.call).toHaveBeenCalledWith('peek', { a: 1 });
  });

  it.each([{ name: 'poke' }, { name: 'peek', arguments: [] }, {}])('refuses the call %j without running a tool', async (params) => {
    const tools = toolset();
    expect(await send(request('tools/call', params), tools)).toMatchObject({ body: { error: { code: -32602 } } });
    expect(tools.call).not.toHaveBeenCalled();
  });

  it('accepts a notification with no body and never runs a tool for one', async () => {
    const tools = toolset();
    expect(await send({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'peek' } }, tools)).toEqual({ status: 202 });
    expect(tools.call).not.toHaveBeenCalled();
  });

  it('refuses an unknown method and parameters that are not an object', async () => {
    expect(await send(request('resources/list'))).toMatchObject({ body: { id: 7, error: { code: -32601 } } });
    expect(await send(request('ping', [1]))).toMatchObject({ body: { error: { code: -32602 } } });
  });
});

describe('transport-level replies', () => {
  it('names the supported versions so a newer client can fall back', () => {
    expect(unsupportedVersionReply('2026-07-28')).toMatchObject({ status: 400, body: { error: { code: -32022, data: { supported: MCP_PROTOCOL_VERSIONS, requested: '2026-07-28' } } } });
  });
  it('reports unparseable JSON as a parse error', () => {
    expect(parseErrorReply()).toMatchObject({ status: 400, body: { error: { code: -32700 } } });
  });
});
