// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Whether MCP is on, and its bearer token (ADR-0175). Kept in its own
// owner-only file, not settings.json, so the token never reaches the renderer
// with the rest of the settings. The token survives a restart: an AI app that
// was set up once keeps working until the user makes a new token.

import { randomBytes } from 'crypto';
import * as path from 'path';

export const MCP_ACCESS_FILE = 'mcp-access.json';
const TOKEN_BYTES = 32;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/; // 32 bytes, base64url
const OWNER_ONLY_MODE = 0o600;

export interface McpAccess {
  enabled: boolean;
  token: string;
}

export interface AccessFileSystem {
  readFileSync(file: string, encoding: 'utf8'): string;
  writeFileSync(file: string, data: string, opts: { mode: number }): void;
  chmodSync(file: string, mode: number): void;
}

export function newMcpToken(): string {
  return randomBytes(TOKEN_BYTES).toString('base64url');
}

export function createAccessStore(fs: AccessFileSystem, dir: () => string) {
  const file = () => path.join(dir(), MCP_ACCESS_FILE);
  return {
    /** Off with a fresh token when the file is missing or damaged. */
    load(): McpAccess {
      try {
        const saved = JSON.parse(fs.readFileSync(file(), 'utf8')) as Partial<McpAccess> | null;
        if (typeof saved?.token === 'string' && TOKEN_PATTERN.test(saved.token)) {
          return { enabled: saved.enabled === true, token: saved.token };
        }
      } catch {
        // Missing on first use, or unreadable: both start again as off.
      }
      return { enabled: false, token: newMcpToken() };
    },
    save(access: McpAccess): void {
      fs.writeFileSync(file(), JSON.stringify(access), { mode: OWNER_ONLY_MODE });
      fs.chmodSync(file(), OWNER_ONLY_MODE); // `mode` applies only to a new file
    },
  };
}

export type McpAccessStore = ReturnType<typeof createAccessStore>;
