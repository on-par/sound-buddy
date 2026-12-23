// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Settings > General > AI access (MCP), ADR-0175. Off until the user turns it
// on. The copy here is the disclosure: what the AI app can read, and that the
// AI app may send it to its provider.

import type { JSX } from 'react';
import { useStoreShallow } from './stores/useStoreShallow';
import { useSettingsStore } from './stores/settingsStore';
import { useMcpStore } from './stores/mcpStore';
import { useConsoleNetworkConsentStore } from './stores/consoleNetworkConsentStore';

export const MCP_INTRO =
  'Let an AI app on this Mac, such as Claude Code, read your report card scores and your X32 or M32 channel settings. It can only read, and cannot change the console.';
export const MCP_DISCLOSURE =
  'When you ask the AI app about a service or a channel, it receives scores, top fixes, recording names, channel names, levels and processing settings, and may send them to its AI provider. Audio is never sent.';
export const MCP_COPY_HELP = 'The copied text contains a private key. Paste it only into your own AI app.';
export const MCP_CONSOLE_NEEDED = 'To answer questions about channels, Sound Buddy also needs permission to read the console on your network.';

export interface ConsoleAccessSteps {
  closeSettings(): void;
  requestConsent(): Promise<boolean>;
  openSettings(): void;
}

/** The consent dialog opens underneath Settings, so Settings steps aside for it. */
export async function allowConsoleAccess(steps: ConsoleAccessSteps): Promise<void> {
  steps.closeSettings();
  await steps.requestConsent();
  steps.openSettings();
}

/* c8 ignore start -- click dispatch, no jsdom */
function onAllowConsole(): void {
  const settings = useSettingsStore.getState();
  void allowConsoleAccess({
    closeSettings: () => settings.closeDialog(),
    requestConsent: () => useConsoleNetworkConsentStore.getState().requestConsent(),
    openSettings: () => settings.openDialog('general'),
  });
}
/* c8 ignore stop */

export default function McpSettings(): JSX.Element {
  const { status, busy, copied, problem } = useStoreShallow(useMcpStore, (s) => ({
    status: s.status,
    busy: s.busy,
    copied: s.copied,
    problem: s.problem,
  }));
  const { consoleAllowed } = useStoreShallow(useSettingsStore, (s) => ({ consoleAllowed: s.settings?.consoleNetworkConsentGranted === true }));
  const running = status?.running === true;
  const message = problem ?? status?.error ?? null;

  return (
    <section className="settings-group" id="mcp-settings">
      <h3 className="settings-group-title">AI access (MCP)</h3>
      <p className="ai-dialog-note" id="mcp-intro">{MCP_INTRO}</p>
      <p className="ai-dialog-note" id="mcp-disclosure">{MCP_DISCLOSURE}</p>
      <label className="ai-enable-row">
        <span className="settings-row-label">Allow AI apps to read</span>
        <input
          type="checkbox"
          id="mcp-toggle"
          checked={running}
          disabled={busy}
          readOnly
          /* c8 ignore next -- click dispatch, no jsdom */
          onClick={() => void useMcpStore.getState().setEnabled(!running)}
        />
      </label>
      {message !== null && (
        <p className="ai-dialog-note mx-assist-warn" id="mcp-problem" role="status">{message}</p>
      )}
      {running && (
        <>
          <p className="ai-dialog-note" id="mcp-url">Running at {status.url}</p>
          <div className="mx-assist-control">
            <button
              type="button"
              className="btn btn-secondary sm"
              id="mcp-copy-command"
              /* c8 ignore next -- click dispatch, no jsdom */
              onClick={() => void useMcpStore.getState().copy('command')}
            >
              {copied === 'command' ? 'Copied' : 'Copy Claude Code command'}
            </button>
            <button
              type="button"
              className="btn btn-secondary sm"
              id="mcp-copy-json"
              /* c8 ignore next -- click dispatch, no jsdom */
              onClick={() => void useMcpStore.getState().copy('json')}
            >
              {copied === 'json' ? 'Copied' : 'Copy JSON for other apps'}
            </button>
            <button
              type="button"
              className="btn btn-ghost sm"
              id="mcp-reset"
              disabled={busy}
              title="Disconnects every AI app until you copy the new connection into it"
              /* c8 ignore next -- click dispatch, no jsdom */
              onClick={() => void useMcpStore.getState().resetToken()}
            >
              Make a new key
            </button>
          </div>
          <p className="ai-dialog-note">{MCP_COPY_HELP}</p>
          {!consoleAllowed && (
            <>
              <p className="ai-dialog-note" id="mcp-console-needed">{MCP_CONSOLE_NEEDED}</p>
              <div className="mx-assist-control">
                <button type="button" className="btn btn-secondary sm" id="mcp-allow-console" onClick={onAllowConsole}>
                  Allow console access
                </button>
              </div>
            </>
          )}
        </>
      )}
    </section>
  );
}
