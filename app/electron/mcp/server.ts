// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// The HTTP half of the local MCP server (ADR-0175). It listens on 127.0.0.1
// only and answers nothing without the bearer token. The Host and Origin checks
// stop a web page in the user's browser from reaching it (DNS rebinding).

import { timingSafeEqual } from 'crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http';
import { handleMcpMessage, isSupportedVersion, parseErrorReply, unsupportedVersionReply, type McpReply, type McpToolset } from './protocol';

export const MCP_HOST = '127.0.0.1';
/** Screen Buddy uses 7412 and Booth Buddy 7414, so all three can run at once. */
export const MCP_PORT = 7413;
export const MCP_PATH = '/mcp';
export const MAX_BODY_BYTES = 128 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;
const HEADERS_TIMEOUT_MS = 5_000;
const MAX_CONNECTIONS = 16;

export interface McpServerOptions {
  port?: number;
  token: string;
  toolset: McpToolset;
  appVersion: string;
  log(message: string): void;
}

export interface RunningMcpServer {
  url: string;
  stop(): Promise<void>;
}

export function mcpUrl(port: number = MCP_PORT): string {
  return `http://${MCP_HOST}:${port}${MCP_PATH}`;
}

function sameSecret(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The refusal for a request that must not be read, or null to read it. */
export function refusalFor(
  req: Pick<IncomingMessage, 'headers' | 'method' | 'url'>,
  token: string,
  port: number,
): { status: number; headers?: Record<string, string> } | null {
  const { headers } = req;
  const host = `${MCP_HOST}:${port}`;
  if (headers.host !== host || (headers.origin !== undefined && headers.origin !== `http://${host}`)) return { status: 403 };
  if (req.url !== MCP_PATH) return { status: 404 };
  if (!sameSecret(headers.authorization ?? '', `Bearer ${token}`)) return { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } };
  if (req.method !== 'POST') return { status: 405, headers: { Allow: 'POST' } };
  if (headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') return { status: 415 };
  return null;
}

function send(res: ServerResponse, reply: McpReply): void {
  if (reply.body === undefined) {
    res.writeHead(reply.status).end();
    return;
  }
  res.writeHead(reply.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(reply.body));
}

/** The request body, or null once it passes MAX_BODY_BYTES. */
async function readBody(req: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function answer(req: IncomingMessage, opts: McpServerOptions): Promise<McpReply> {
  const version = req.headers['mcp-protocol-version'];
  if (version !== undefined && !isSupportedVersion(version)) return unsupportedVersionReply(String(version));
  const body = await readBody(req);
  if (body === null) return { status: 413 };
  let message: unknown;
  try {
    message = JSON.parse(body);
  } catch {
    return parseErrorReply();
  }
  return handleMcpMessage(message, opts.toolset, opts.appVersion);
}

export function startMcpServer(opts: McpServerOptions): Promise<RunningMcpServer> {
  let port = opts.port ?? MCP_PORT;
  const server: Server = createServer({ requestTimeout: REQUEST_TIMEOUT_MS, headersTimeout: HEADERS_TIMEOUT_MS }, (req, res) => {
    const refusal = refusalFor(req, opts.token, port);
    if (refusal) {
      res.writeHead(refusal.status, { ...refusal.headers, Connection: 'close' }).end();
      return;
    }
    answer(req, opts).then(
      (reply) => send(res, reply),
      (err: unknown) => {
        opts.log(`mcp: request failed: ${String(err)}`);
        res.destroy();
      },
    );
  });
  server.maxConnections = MAX_CONNECTIONS;

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, MCP_HOST, () => {
      server.off('error', reject);
      server.on('error', (err) => opts.log(`mcp: server error: ${String(err)}`));
      port = (server.address() as { port: number }).port;
      resolve({
        url: mcpUrl(port),
        stop: () =>
          new Promise<void>((done) => {
            server.close(() => done());
            server.closeAllConnections();
          }),
      });
    });
  });
}
