// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// The cheap live read behind a Virtual Soundcheck tick (ADR-0176 §6, §9, §11):
// one focused channel in 37 `/node` queries instead of the 2103-path scene
// walk. Every value is fresh. A line that is missing or does not parse fails
// the whole read, so no caller ever sees a default or a held value.

import { loadBundledCjs } from '../bundled-cjs-loader';
import { assertConsoleNetworkConsent } from '../console-network-consent';
import type { AppSettings } from './api';
import type { ConsoleDiscoveryDeps } from './console-discovery';
import type { ConsoleQueryOptions } from './console-connection';
import { readNodeLine } from './console-channel-state';

type SoundcheckReadModule = typeof import('@sound-buddy/console/dist-cjs/soundcheck-read');
export type SoundcheckChannelRead = ReturnType<SoundcheckReadModule['parseSoundcheckChannel']>;
export type SoundcheckFxSlot = ReturnType<SoundcheckReadModule['parseSoundcheckFxSlots']>[number];

// The path lists and whole-read parsers are not in the package barrel, so this
// loads their own file from the same bundled directory.
const {
  SOUNDCHECK_STATIC_NODE_PATHS,
  buildFxParPath,
  parseSoundcheckChannel,
  parseSoundcheckFxSlots,
  soundcheckChannelNodePaths,
  soundcheckFxParSlots,
} = loadBundledCjs<SoundcheckReadModule>('console', 'soundcheck-read.js');

// queryConsole already resends an unanswered datagram; a second round would
// only make a dead console slower to report.
const READ_ATTEMPTS = 1;

/** createSocket is required: without it every query would open its own socket
 *  (ADR-0176 §13). Pass the session's shared socket. */
export type SoundcheckReadDeps = ConsoleDiscoveryDeps &
  Required<Pick<ConsoleDiscoveryDeps, 'createSocket'>> & {
    /** Takes the one line that says why a read failed. */
    logWarn: (message: string) => void;
  };

export interface SoundcheckReadOptions {
  queryOptions?: ConsoleQueryOptions;
}

export interface SoundcheckStaticRead {
  fxSlots: SoundcheckFxSlot[];
}

/** A read that did not complete. The message names the `/node` path at fault. */
export class SoundcheckReadError extends Error {
  constructor(message: string, options: { cause: unknown }) {
    super(message, options);
    this.name = 'SoundcheckReadError';
  }
}

// Sequential, not parallel: the console rate-limit rationale console-scene-capture.ts documents.
async function readInto(
  lines: Map<string, string>,
  paths: readonly string[],
  deps: SoundcheckReadDeps,
  ip: string,
  options: SoundcheckReadOptions | undefined
): Promise<void> {
  for (const path of paths) {
    try {
      lines.set(path, await readNodeLine(deps, ip, path, options?.queryOptions, READ_ATTEMPTS));
    } catch (err) {
      deps.logWarn(`console-soundcheck-read: read of ${path} failed for ${ip}: ${String(err)}`);
      throw new SoundcheckReadError(
        `The console at ${ip} did not answer "${path}". Check it is powered on and reachable on the network, then try again.`,
        { cause: err }
      );
    }
  }
}

function parseLines<T>(deps: SoundcheckReadDeps, ip: string, parse: () => T): T {
  try {
    return parse();
  } catch (err) {
    // The parser's message names the path and never quotes the line.
    deps.logWarn(`console-soundcheck-read: unreadable reply from ${ip}: ${String(err)}`);
    /* c8 ignore next -- the parsers only throw OscError; String(err) is for the type of a caught value. */
    throw new SoundcheckReadError(err instanceof Error ? err.message : String(err), { cause: err });
  }
}

/** Reads the focused channel, its sends, and everything that can mute it. */
export async function readSoundcheckChannel(
  deps: SoundcheckReadDeps,
  settings: Pick<AppSettings, 'consoleNetworkConsentGranted'>,
  ip: string,
  channel: number,
  options?: SoundcheckReadOptions
): Promise<SoundcheckChannelRead> {
  assertConsoleNetworkConsent(settings);

  const lines = new Map<string, string>();
  await readInto(lines, soundcheckChannelNodePaths(channel), deps, ip, options);
  return parseLines(deps, ip, () => parseSoundcheckChannel(channel, lines));
}

/**
 * Reads the FX slots: type and source of each, plus the parameters of the slots
 * `focus` feeds or has inserted. Once per session, and again when the focused
 * channel changes and its FX parameters are needed.
 */
export async function readSoundcheckStatic(
  deps: SoundcheckReadDeps,
  settings: Pick<AppSettings, 'consoleNetworkConsentGranted'>,
  ip: string,
  focus?: Pick<SoundcheckChannelRead, 'sends' | 'insert'>,
  options?: SoundcheckReadOptions
): Promise<SoundcheckStaticRead> {
  assertConsoleNetworkConsent(settings);

  const lines = new Map<string, string>();
  await readInto(lines, SOUNDCHECK_STATIC_NODE_PATHS, deps, ip, options);
  const fxSlots = parseLines(deps, ip, () => parseSoundcheckFxSlots(lines, []));
  const parSlots = focus ? soundcheckFxParSlots(focus, fxSlots) : [];
  if (parSlots.length === 0) return { fxSlots };

  await readInto(lines, parSlots.map(buildFxParPath), deps, ip, options);
  return { fxSlots: parseLines(deps, ip, () => parseSoundcheckFxSlots(lines, parSlots)) };
}
