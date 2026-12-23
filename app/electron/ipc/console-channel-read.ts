// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// One-shot read of a single input channel, for the MCP get_channel tool
// (ADR-0175). Composes the live poll's own node paths and parsers
// (console-channel-state.ts, console-strip-detail.ts), so it sends only the
// `/node` reads they already send. Read-only by construction (ADR-0075).

import { loadConsoleModule } from '../console-loader';
import { assertConsoleNetworkConsent } from '../console-network-consent';
import type { AppSettings, ConsoleStripDetailDto } from './api';
import { channelNodePaths, readNodeLine, type ConsoleChannelState } from './console-channel-state';
import type { ConsoleQueryOptions } from './console-connection';
import type { ConsoleDiscoveryDeps } from './console-discovery';
import { applyDetailLines, applySendLines, emptyStripDetail, stripDetailPaths, stripSendPaths } from './console-strip-detail';

const { parseChannelStrips } = loadConsoleModule();

const READ_ATTEMPTS = 1; // queryConsole already retries each datagram

export async function readOneChannel(
  deps: ConsoleDiscoveryDeps,
  settings: Pick<AppSettings, 'consoleNetworkConsentGranted'>,
  ip: string,
  channel: number,
  options?: { queryOptions?: ConsoleQueryOptions; now?: () => number },
): Promise<{ state: ConsoleChannelState; detail: ConsoleStripDetailDto }> {
  assertConsoleNetworkConsent(settings);

  const read = (path: string) => readNodeLine(deps, ip, path, options?.queryOptions, READ_ATTEMPTS);
  const readOptional = (path: string) =>
    read(path).catch((err: unknown) => {
      deps.log(`console-channel-read: ${path} unanswered by ${ip}: ${String(err)}`);
      return null;
    });

  // Sequential, not parallel: the rate-limit rationale in console-channel-state.ts.
  const prefix = `/ch/${String(channel).padStart(2, '0')}/`;
  const lines: string[] = [];
  for (const path of channelNodePaths().filter((p) => p.startsWith(prefix))) lines.push(await read(path));
  const [strip] = parseChannelStrips(lines.join('\n'));
  const detailLines: Array<string | null> = [];
  for (const path of stripDetailPaths(channel)) detailLines.push(await readOptional(path));
  const sendLines: Array<string | null> = [];
  for (const path of stripSendPaths(channel)) sendLines.push(await readOptional(path));

  const readAt = (options?.now ?? Date.now)();
  return {
    state: {
      index: strip.index,
      name: strip.name,
      faderDb: strip.fader,
      on: strip.on,
      color: strip.color,
      icon: strip.icon,
      dynamics: strip.dynamics,
    },
    detail: applySendLines(applyDetailLines(emptyStripDetail(channel), detailLines, readAt), sendLines, readAt),
  };
}
