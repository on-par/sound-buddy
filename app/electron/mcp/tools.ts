// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// The tools the local MCP server offers (ADR-0175). Every one is a read: saved
// report-card scores, and the console reads the app already makes. There is no
// tool that changes the console, and mcp-read-only-gate.test.ts pins that no
// file here can reach a console write path. A control tool is a later, separate
// decision with its own ADR.

import type { AnalysisSummary, ConsoleChannelStateDto, ConsoleStripDetailDto, AppSettings } from '../ipc/api';
import type { ConsoleIdentity } from '../ipc/console-discovery';
import { hasConsoleNetworkConsent } from '../console-network-consent';
import type { McpTool, McpToolResult, McpToolset } from './protocol';

export const DEFAULT_SCORE_LIMIT = 10;
export const MAX_SCORE_LIMIT = 50;
export const CONSOLE_CHANNEL_MAX = 32;

export const CONSENT_NEEDED_ERROR =
  'Sound Buddy is not allowed to read the console yet. In Sound Buddy, open Settings > General > AI access (MCP) and choose Allow console access.';
export const NO_CONSOLE_ERROR =
  'No X32 or M32 answered on this network. Check the console is on and on the same network as this Mac, or pass its address as "ip".';
export const NO_SCORES_ERROR = 'No scores saved yet. Analyze a recording in Sound Buddy first.';
export const BAD_IP_ERROR = '"ip" must be a private network address such as 192.168.1.50.';

export interface McpToolDeps {
  getSettings(): Pick<AppSettings, 'consoleNetworkConsentGranted'>;
  listScores(limit: number): Promise<AnalysisSummary[]>;
  findConsoles(): Promise<ConsoleIdentity[]>;
  isLocalConsoleIp(ip: unknown): ip is string;
  readChannels(ip: string): Promise<ConsoleChannelStateDto[]>;
  readChannel(ip: string, channel: number): Promise<{ state: ConsoleChannelStateDto; detail: ConsoleStripDetailDto }>;
  log(message: string): void;
}

/** An error whose message is written for the person using the AI app. */
class ToolError extends Error {}

const READ_ONLY = { readOnlyHint: true, openWorldHint: false } as const;
const IP_INPUT = {
  type: 'string',
  description: 'Console address, for example 192.168.1.50. Leave out to use the only console on the network.',
};

function tool(name: string, title: string, description: string, properties: Record<string, unknown> = {}, required: string[] = []): McpTool {
  return {
    name,
    title,
    description,
    inputSchema: { type: 'object', properties, required, additionalProperties: false },
    annotations: READ_ONLY,
  };
}

export const MCP_TOOLS: readonly McpTool[] = [
  tool(
    'get_latest_score',
    'Latest score',
    'The most recent Sound Buddy report card: letter grade, score out of 100, recording type and the top fixes.',
  ),
  tool('list_scores', 'Score history', 'Recent Sound Buddy report cards, newest first. Use it to compare services over time.', {
    limit: { type: 'integer', minimum: 1, maximum: MAX_SCORE_LIMIT, description: `How many to return. Default ${DEFAULT_SCORE_LIMIT}.` },
  }),
  tool('find_consoles', 'Find consoles', 'Looks for Behringer X32 and Midas M32 consoles on the local network. Takes about four seconds.'),
  tool('list_channels', 'Console channels', 'Name, fader level in dB, on/off state and compressor settings of all 32 input channels, read live from the console.', {
    ip: IP_INPUT,
  }),
  tool(
    'get_channel',
    'One console channel',
    'Everything Sound Buddy can read about one input channel: name, fader, mute, trim, low cut, gate, compressor, EQ bands and bus sends.',
    { channel: { type: 'integer', minimum: 1, maximum: CONSOLE_CHANNEL_MAX, description: 'Input channel number.' }, ip: IP_INPUT },
    ['channel'],
  ),
];

/** JSON has no infinity: the console's "-oo" (fader fully down) would become
 *  null, which reads as "unknown". */
export function toToolJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => (v === -Infinity ? '-inf' : v));
}

function integerIn(value: unknown, min: number, max: number, name: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new ToolError(`"${name}" must be a whole number from ${min} to ${max}.`);
  }
  return value;
}

function channelView(c: ConsoleChannelStateDto) {
  return { channel: c.index, name: c.name, on: c.on, faderDb: c.faderDb, compressor: c.dynamics };
}

export function createMcpToolset(deps: McpToolDeps): McpToolset {
  // The console answers one walk at a time (console-channel-state.ts): an AI
  // app that calls several tools at once must not send parallel bursts.
  let consoleQueue: Promise<unknown> = Promise.resolve();
  let lastIp: string | null = null;

  function onConsole<T>(read: () => Promise<T>): Promise<T> {
    const next = consoleQueue.then(() => {
      // Re-read when the turn comes, so revoking access stops queued reads.
      if (!hasConsoleNetworkConsent(deps.getSettings())) throw new ToolError(CONSENT_NEEDED_ERROR);
      return read();
    });
    consoleQueue = next.catch(() => undefined);
    return next;
  }

  async function consoleIp(requested: unknown): Promise<string> {
    if (requested !== undefined) {
      if (!deps.isLocalConsoleIp(requested)) throw new ToolError(BAD_IP_ERROR);
      return requested;
    }
    if (lastIp !== null) return lastIp;
    const found = await deps.findConsoles();
    if (found.length === 0) throw new ToolError(NO_CONSOLE_ERROR);
    if (found.length > 1) {
      throw new ToolError(`More than one console answered: ${found.map((c) => `${c.model} at ${c.ip}`).join(', ')}. Pass one as "ip".`);
    }
    return found[0].ip;
  }

  function withConsole<T>(requested: unknown, read: (ip: string) => Promise<T>): Promise<T> {
    return onConsole(async () => {
      const ip = await consoleIp(requested);
      try {
        const value = await read(ip);
        lastIp = ip;
        return value;
      } catch (err) {
        lastIp = null; // the console may have moved: look again next time
        throw err;
      }
    });
  }

  async function run(name: string, args: Record<string, unknown>): Promise<unknown> {
    switch (name) {
      case 'get_latest_score': {
        const [latest] = await deps.listScores(1);
        if (!latest) throw new ToolError(NO_SCORES_ERROR);
        return latest;
      }
      case 'list_scores':
        return { scores: await deps.listScores(integerIn(args.limit ?? DEFAULT_SCORE_LIMIT, 1, MAX_SCORE_LIMIT, 'limit')) };
      case 'find_consoles':
        return { consoles: await onConsole(() => deps.findConsoles()) };
      case 'list_channels':
        return withConsole(args.ip, async (ip) => ({ ip, channels: (await deps.readChannels(ip)).map(channelView) }));
      case 'get_channel': {
        const channel = integerIn(args.channel, 1, CONSOLE_CHANNEL_MAX, 'channel');
        return withConsole(args.ip, async (ip) => {
          const { state, detail } = await deps.readChannel(ip, channel);
          return {
            ip,
            ...channelView(state),
            // null = the console did not answer that read.
            preamp: detail.preamp?.value ?? null,
            gate: detail.gate?.value ?? null,
            eq: detail.eq?.value ?? null,
            busSends: detail.sends?.value ?? null,
          };
        });
      }
      default:
        throw new ToolError(`Unknown tool "${name}".`);
    }
  }

  return {
    tools: MCP_TOOLS,
    async call(name, args) {
      try {
        return { content: [{ type: 'text', text: toToolJson(await run(name, args)) }] };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!(err instanceof ToolError)) deps.log(`mcp: ${name} failed: ${message}`);
        return { content: [{ type: 'text', text: message }], isError: true };
      }
    },
  };
}
