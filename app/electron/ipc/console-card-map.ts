// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// One-shot read of what each recorder (card/USB) channel carries (#1942,
// ADR-0172). Reads exactly the node lines @sound-buddy/console's
// resolveCardChannelMap needs over `/node` — the only address it sends — then
// hands them to that pure resolver. Consent is asserted before any socket is
// opened (ADR-0006/ADR-0013); socket lifecycle is console-connection.ts's
// queryConsole (ADR-0061). Read-only by construction (ADR-0075): there is no
// write here, and console-read-only-gate.test.ts pins that.

import { loadConsoleModule } from '../console-loader';
import { assertConsoleNetworkConsent } from '../console-network-consent';
import type { AppSettings, ConsoleCardChannelDto } from './api';
import type { ConsoleDiscoveryDeps } from './console-discovery';
import { queryConsole, type ConsoleQueryOptions } from './console-connection';

const {
  CARD_CHANNEL_MAP_NODE_PATHS,
  CARD_CHANNEL_MAP_OPTIONAL_NODE_PATHS,
  parseNodeReplyLine,
  resolveCardChannelMap,
} = loadConsoleModule();

function readLine(deps: ConsoleDiscoveryDeps, ip: string, path: string, queryOptions?: ConsoleQueryOptions): Promise<string> {
  return queryConsole(deps, ip, '/node', (m) => parseNodeReplyLine(path, m), {
    ...queryOptions,
    requestArgs: [{ type: 's', value: path }],
  });
}

// Sequential, not parallel: the same console rate-limit rationale
// console-scene-capture.ts documents.
export async function readCardChannelMap(
  deps: ConsoleDiscoveryDeps,
  settings: Pick<AppSettings, 'consoleNetworkConsentGranted'>,
  ip: string,
  options?: { queryOptions?: ConsoleQueryOptions }
): Promise<ConsoleCardChannelDto[]> {
  assertConsoleNetworkConsent(settings);

  const lines: string[] = [];
  for (const path of CARD_CHANNEL_MAP_NODE_PATHS) {
    try {
      lines.push(await readLine(deps, ip, path, options?.queryOptions));
    } catch (err) {
      throw new Error(
        `Couldn't read the console's routing: the console at ${ip} did not answer "${path}" ` +
          `(${lines.length} of ${CARD_CHANNEL_MAP_NODE_PATHS.length} reads completed). ` +
          `Check the console is powered on and reachable on the network, then try Name from console again.`,
        { cause: err }
      );
    }
  }
  // User routing exists only from firmware 4; an older desk does not answer.
  // Leaving it out makes UIN/UOUT blocks resolve as 'assumed', not fail.
  for (const path of CARD_CHANNEL_MAP_OPTIONAL_NODE_PATHS) {
    try {
      lines.push(await readLine(deps, ip, path, options?.queryOptions));
    } catch (err) {
      deps.log(`console-card-map: ${path} unanswered by ${ip} (firmware before 4?); user routing unknown: ${String(err)}`);
    }
  }
  return resolveCardChannelMap(lines.join('\n'));
}
