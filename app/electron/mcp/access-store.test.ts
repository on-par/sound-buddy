// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { afterEach, beforeEach, describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createAccessStore, MCP_ACCESS_FILE, newMcpToken } from './access-store';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-mcp-')); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
const file = () => path.join(dir, MCP_ACCESS_FILE);

describe('MCP access store', () => {
  it('starts off with a fresh token each time nothing is saved', () => {
    const store = createAccessStore(fs, () => dir);
    const first = store.load();
    expect(first.enabled).toBe(false);
    expect(first.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(store.load().token).not.toBe(first.token);
  });

  it('keeps the choice and token across a restart, readable by the owner only', () => {
    fs.writeFileSync(file(), '{}', { mode: 0o644 });
    const access = { enabled: true, token: newMcpToken() };
    createAccessStore(fs, () => dir).save(access);
    expect(createAccessStore(fs, () => dir).load()).toEqual(access);
    expect(fs.statSync(file()).mode & 0o777).toBe(0o600);
  });

  it.each(['not json', 'null', '{"enabled":true}', '{"enabled":true,"token":"short"}'])('treats a damaged file (%s) as off', (text) => {
    fs.writeFileSync(file(), text);
    expect(createAccessStore(fs, () => dir).load().enabled).toBe(false);
  });

  it('only a literal true turns it on', () => {
    fs.writeFileSync(file(), JSON.stringify({ enabled: 'yes', token: newMcpToken() }));
    expect(createAccessStore(fs, () => dir).load().enabled).toBe(false);
  });
});
