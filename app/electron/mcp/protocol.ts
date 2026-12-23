// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// The JSON-RPC half of the local MCP server (ADR-0175): one request in, one
// reply out, no sockets and no Electron. Stateless Streamable HTTP, the same
// shape Screen Buddy's MCP server uses. The tools themselves are injected.

export const MCP_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'] as const;

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
/** UnsupportedProtocolVersionError, from the 2026-07-28 MCP revision. Newer
 *  clients read `data.supported` and fall back to a version listed there. */
const UNSUPPORTED_PROTOCOL_VERSION = -32022;

const HTTP_OK = 200;
const HTTP_ACCEPTED = 202;
const HTTP_BAD_REQUEST = 400;

export interface McpTool {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: { readOnlyHint: true; openWorldHint: false };
}

export interface McpToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: true;
}

export interface McpToolset {
  tools: readonly McpTool[];
  /** Resolves for every known tool; a failure is an `isError` result. */
  call(name: string, args: Record<string, unknown>): Promise<McpToolResult>;
}

/** `body` is absent when the reply carries none (a notification's 202). */
export interface McpReply {
  status: number;
  body?: unknown;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorBody(id: unknown, code: number, message: string, data?: unknown): Record<string, unknown> {
  return { jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } };
}

export function isSupportedVersion(version: unknown): boolean {
  return (MCP_PROTOCOL_VERSIONS as readonly unknown[]).includes(version);
}

export function parseErrorReply(): McpReply {
  return { status: HTTP_BAD_REQUEST, body: errorBody(null, PARSE_ERROR, 'Parse error: send one JSON-RPC message as JSON.') };
}

export function unsupportedVersionReply(requested: string): McpReply {
  return {
    status: HTTP_BAD_REQUEST,
    body: errorBody(null, UNSUPPORTED_PROTOCOL_VERSION, 'Unsupported protocol version', {
      supported: MCP_PROTOCOL_VERSIONS,
      requested,
    }),
  };
}

export async function handleMcpMessage(message: unknown, toolset: McpToolset, appVersion: string): Promise<McpReply> {
  if (
    !isObject(message) ||
    message.jsonrpc !== '2.0' ||
    typeof message.method !== 'string' ||
    (message.id !== undefined && typeof message.id !== 'string' && !Number.isSafeInteger(message.id))
  ) {
    return { status: HTTP_BAD_REQUEST, body: errorBody(null, INVALID_REQUEST, 'Invalid request') };
  }
  const { id, method, params = {} } = message;
  // A notification never runs a tool.
  if (id === undefined) return { status: HTTP_ACCEPTED };

  const result = (value: unknown): McpReply => ({ status: HTTP_OK, body: { jsonrpc: '2.0', id, result: value } });
  const fail = (code: number, reason: string): McpReply => ({ status: HTTP_OK, body: errorBody(id, code, reason) });
  if (!isObject(params)) return fail(INVALID_PARAMS, 'Invalid parameters');

  switch (method) {
    case 'initialize': {
      const requested = params.protocolVersion;
      if (typeof requested !== 'string') return fail(INVALID_PARAMS, 'Missing protocol version');
      return result({
        protocolVersion: isSupportedVersion(requested) ? requested : MCP_PROTOCOL_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'sound-buddy', title: 'Sound Buddy', version: appVersion },
      });
    }
    case 'ping':
      return result({});
    case 'tools/list':
      return result({ tools: toolset.tools });
    case 'tools/call': {
      const { name, arguments: args = {} } = params;
      if (!isObject(args) || !toolset.tools.some((tool) => tool.name === name)) {
        return fail(INVALID_PARAMS, 'Unknown tool or invalid arguments. Call tools/list for the tools and their inputs.');
      }
      return result(await toolset.call(name as string, args));
    }
    default:
      return fail(METHOD_NOT_FOUND, 'Method not found');
  }
}
