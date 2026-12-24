// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Executable form of ADR-0175's "MCP can only read" rule. Adding a control
// tool means changing this gate in the same PR, on purpose.

import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const FILES = ['./protocol.ts', './server.ts', './tools.ts', './access-store.ts', '../ipc/mcp.ts', '../ipc/console-channel-read.ts'];
const source = (file: string) => fs.readFileSync(fileURLToPath(new URL(file, import.meta.url)), 'utf8');

describe('the MCP server cannot write to a console', () => {
  it.each(FILES)('%s imports no console write module and encodes no OSC of its own', (file) => {
    expect(source(file)).not.toMatch(/console-eq-write|encodeEqWriteMessage|encodeOscMessage|queryConsole\(|createSocket|dgram/);
  });

  it('the server never listens beyond this Mac', () => {
    expect(source('./server.ts')).toContain("MCP_HOST = '127.0.0.1'");
    expect(source('./server.ts')).not.toContain('0.0.0.0');
  });
});
