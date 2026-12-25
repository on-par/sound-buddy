// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Lets main-process code listen to the console watch that console.ts already
// runs for the renderer (Virtual Soundcheck, ADR-0176). One way only: it carries
// what was read, and exposes no socket and no IPC handler. Channel values here
// can be held from an earlier walk (ADR-0175), so they never stand in for the
// fresh read a console change needs (console-soundcheck-read.ts).

import { logWarn } from '../logger';
import type { ConsoleChannelState } from './console-channel-state';
import { INITIAL_CONSOLE_LINK_STATE, type ConsoleLinkState } from './console-link';

export interface ConsoleLiveTapMeters {
  readonly inputs: readonly number[];
  readonly gateGainReduction: readonly number[];
  readonly dynamicsGainReduction: readonly number[];
}

/** `ip` is null when no watch is running, or when its link is not known yet. */
export interface ConsoleLiveTapLink {
  type: 'link';
  ip: string | null;
  link: Readonly<ConsoleLinkState>;
}

export type ConsoleLiveTapEvent =
  | { type: 'channels'; ip: string; channels: readonly ConsoleChannelState[]; readAt: number }
  | { type: 'meters'; ip: string; meters: ConsoleLiveTapMeters }
  | ConsoleLiveTapLink;

export type ConsoleLiveTapListener = (event: ConsoleLiveTapEvent) => void;

const registrations = new Set<{ listener: ConsoleLiveTapListener }>();
let latestLink: ConsoleLiveTapLink = { type: 'link', ip: null, link: INITIAL_CONSOLE_LINK_STATE };

/** Returns a function that removes this registration. */
export function addConsoleLiveTapListener(listener: ConsoleLiveTapListener): () => void {
  const registration = { listener };
  registrations.add(registration);
  return () => {
    registrations.delete(registration);
  };
}

/** The last link event. Link events fire only on a change, so a listener added
 *  while a watch runs starts from this. */
export function latestConsoleLiveTapLink(): ConsoleLiveTapLink {
  return latestLink;
}

export function publishConsoleLiveTap(event: ConsoleLiveTapEvent): void {
  if (event.type === 'link') latestLink = event;
  for (const { listener } of [...registrations]) {
    try {
      listener(event);
    } catch (err) {
      // A broken listener must not stop the watch or the renderer pushes.
      logWarn(`console-live-tap: a listener failed on a ${event.type} event for ${event.ip ?? 'no console'}: ${String(err)}`);
    }
  }
}
