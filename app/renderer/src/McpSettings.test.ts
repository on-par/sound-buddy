// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { afterEach, describe, it, expect, vi } from 'vitest';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import type { AppSettings } from '../../electron/ipc/api';
import McpSettings, { allowConsoleAccess, MCP_COPY_HELP, MCP_DISCLOSURE, MCP_INTRO } from './McpSettings';
import { useMcpStore, type McpState } from './stores/mcpStore';
import { useSettingsStore } from './stores/settingsStore';

const ON = { running: true, url: 'http://127.0.0.1:7413/mcp', error: null };
const OFF = { ...ON, running: false };

function render(state: Partial<McpState>, consoleAllowed = false): string {
  useMcpStore.setState({ status: null, busy: false, copied: null, problem: null, ...state });
  useSettingsStore.setState({ settings: { consoleNetworkConsentGranted: consoleAllowed } as AppSettings });
  return renderToString(createElement(McpSettings)).replaceAll('&#x27;', "'");
}
afterEach(() => {
  useMcpStore.setState({ status: null, busy: false, copied: null, problem: null });
  useSettingsStore.setState({ settings: null });
});

describe('McpSettings', () => {
  it('discloses what an AI app can read before it is turned on', () => {
    const html = render({ status: OFF });
    expect(html).toContain(MCP_INTRO);
    expect(html).toContain(MCP_DISCLOSURE);
    expect(MCP_DISCLOSURE).toMatch(/may send them to its AI provider/);
    expect(html).not.toContain('checked=""');
    expect(html).not.toContain('id="mcp-copy-command"');
  });

  it('while on, shows the address, both copy buttons and the key warning', () => {
    const html = render({ status: ON });
    expect(html).toContain('checked=""');
    expect(html).toContain('http://127.0.0.1:7413/mcp');
    expect(html).toContain('Copy Claude Code command');
    expect(html).toContain('Copy JSON for other apps');
    expect(html).toContain(MCP_COPY_HELP);
  });

  it('confirms the copy that was made', () => {
    expect(render({ status: ON, copied: 'command' })).toMatch(/id="mcp-copy-command">Copied</);
    expect(render({ status: ON, copied: 'json' })).toMatch(/id="mcp-copy-json">Copied</);
  });

  it('offers console access only while it is missing', () => {
    expect(render({ status: ON })).toContain('id="mcp-allow-console"');
    expect(render({ status: ON }, true)).not.toContain('id="mcp-allow-console"');
  });

  it('shows a start error, and a failed change ahead of it', () => {
    expect(render({ status: { ...OFF, error: 'Port 7413 is in use.' } })).toContain('Port 7413 is in use.');
    expect(render({ status: { ...OFF, error: 'Port 7413 is in use.' }, problem: 'Try again.' })).toContain('Try again.');
  });

  it('locks the switch while a change runs', () => {
    expect(render({ status: OFF, busy: true })).toMatch(/id="mcp-toggle"[^>]*disabled=""/);
  });
});

describe('allowConsoleAccess', () => {
  it('closes Settings before the consent dialog opens (it opens underneath), then returns to Settings', async () => {
    const steps: string[] = [];
    const answer = vi.fn(async () => {
      steps.push('consent');
      return false;
    });
    await allowConsoleAccess({ closeSettings: () => steps.push('close'), requestConsent: answer, openSettings: () => steps.push('open') });
    expect(steps).toEqual(['close', 'consent', 'open']);
  });
});
