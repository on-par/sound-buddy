// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Track/strip names from the console's card channel map (#1942, ADR-0169).
// Pure: the map comes from the read-console-card-map IPC, which resolves the
// console's routing in @sound-buddy/console. A recorder device channel N
// (0-based) is card channel N+1. Hand-typed labels are never overwritten by
// the automatic fill; only blank labels and labels this module wrote before
// (StripConfig.labelFrom) are refreshed.

import type { ConsoleCardChannelDto } from '../../electron/ipc/api';
import type { StripConfig } from './live-capture-panel';

export type ConsoleNameResolution = ConsoleCardChannelDto['resolution'];

export interface ConsoleTrackName {
  label: string;
  resolution: ConsoleNameResolution;
}

export interface ConsoleNameFill extends ConsoleTrackName {
  index: number;
}

// The recorder card a console exposes over USB: X-USB / X-LIVE / DN32 cards
// show up as "X32", "M32", "X-USB", "X-LIVE" or "DN32-LIVE" devices. Any other
// interface is not the console's card, so its channels are not auto-named.
const CONSOLE_CARD_DEVICE_RE = /\b(X32|M32R?|X-USB|X-LIVE|DN32)/i;

export function isConsoleCardDevice(deviceName: string): boolean {
  return CONSOLE_CARD_DEVICE_RE.test(deviceName);
}

function entryAt(map: readonly ConsoleCardChannelDto[], channel: number): ConsoleCardChannelDto | undefined {
  return map.find((e) => e.cardChannel === channel + 1);
}

/** The console's name for one (mono) or two (stereo) 0-based device channels. */
export function consoleNameForChannels(
  map: readonly ConsoleCardChannelDto[] | null,
  channels: readonly number[],
): ConsoleTrackName | null {
  if (!map || channels.length === 0) return null;
  const entries = channels.map((c) => entryAt(map, c));
  if (entries.some((e) => e === undefined || e.kind === 'off')) return null;
  const [left, right] = entries as ConsoleCardChannelDto[];
  const resolution: ConsoleNameResolution = entries.some((e) => e?.resolution === 'assumed') ? 'assumed' : 'routed';
  if (!right) return { label: left.label, resolution };
  // A Main L/R pair is one stereo signal: one label, not "Main L / Main R".
  if (left.kind === 'main-l' && right.kind === 'main-r') return { label: 'Main L/R', resolution };
  return { label: left.label === right.label ? left.label : `${left.label} / ${right.label}`, resolution };
}

export function consoleNameForStrip(
  map: readonly ConsoleCardChannelDto[] | null,
  strip: Pick<StripConfig, 'kind' | 'a' | 'b'>,
): ConsoleTrackName | null {
  return consoleNameForChannels(map, strip.kind === 'stereo' ? [strip.a, strip.b] : [strip.a]);
}

/** The labels to write. `onlyBlank` is the automatic fill: it touches blank
 *  labels and labels it wrote itself, never a hand-typed one. */
export function consoleNameFills(
  strips: readonly StripConfig[],
  map: readonly ConsoleCardChannelDto[] | null,
  opts: { onlyBlank: boolean },
): ConsoleNameFill[] {
  const fills: ConsoleNameFill[] = [];
  strips.forEach((strip, index) => {
    const name = consoleNameForStrip(map, strip);
    if (!name) return;
    const current = strip.label ?? '';
    const ours = strip.labelFrom !== undefined;
    if (opts.onlyBlank && current.trim() !== '' && !ours) return;
    if (ours && current === name.label && strip.labelFrom === `console-${name.resolution}`) return;
    fills.push({ index, ...name });
  });
  return fills;
}

export function consoleNameMarkTitle(resolution: ConsoleNameResolution): string {
  return resolution === 'routed'
    ? "Named from the console's routing"
    : "Named from the console, assumed: its routing couldn't be read, so card channel N is taken as strip N";
}

/** An armed Record input's label (also its stem file name) with the console name. */
export function armedLabelWithConsoleName(deviceLabel: string, name: ConsoleTrackName | null): string {
  return name ? `${name.label} (${deviceLabel})` : deviceLabel;
}

// ---- when to offer / read the map ------------------------------------------

export interface ConsoleConnectionLike {
  selectedIp: string | null;
  identityStatus: 'idle' | 'loading' | 'loaded' | 'error';
}

export interface CardMapLike {
  ip: string | null;
  status: 'idle' | 'loading' | 'ready' | 'error';
  error: string | null;
}

// A console counts as connected once its identity answered — that read is
// already consent-gated (ADR-0006/ADR-0013), so naming never asks again.
function connectedIp(conn: ConsoleConnectionLike): string | null {
  return conn.selectedIp && conn.identityStatus === 'loaded' ? conn.selectedIp : null;
}

/** The toolbar's Name from console state; null = no console connected. */
export function consoleNamingView(
  conn: ConsoleConnectionLike,
  map: CardMapLike,
): { status: CardMapLike['status']; error: string | null } | null {
  const ip = connectedIp(conn);
  if (!ip) return null;
  return map.ip === ip ? { status: map.status, error: map.error } : { status: 'idle', error: null };
}

/** The console IP whose map should be read now (once per console), or null. */
export function cardMapToLoad(conn: ConsoleConnectionLike, map: CardMapLike): string | null {
  const ip = connectedIp(conn);
  return ip && map.ip !== ip ? ip : null;
}

export interface NameFromConsoleDeps {
  selectedIp(): string | null;
  load(ip: string): Promise<void>;
  channels(): readonly ConsoleCardChannelDto[] | null;
  apply(map: readonly ConsoleCardChannelDto[], opts: { onlyBlank: boolean }): number;
}

/** The explicit Name from console action: re-read the routing (it may have
 *  changed since connecting), then name every strip it can. Returns how many
 *  labels were written. A failed read leaves labels alone; the store holds
 *  the error the toolbar shows. */
export async function nameFromConsole(deps: NameFromConsoleDeps): Promise<number> {
  const ip = deps.selectedIp();
  if (!ip) return 0;
  await deps.load(ip);
  const map = deps.channels();
  return map ? deps.apply(map, { onlyBlank: false }) : 0;
}

/** The console's name for a device + channel token ("2" mono, "30-31"
 *  stereo, 0-based) — only on the console's own recorder card. */
export function consoleNameForDevice(
  map: readonly ConsoleCardChannelDto[] | null,
  deviceName: string,
  channels: string,
): ConsoleTrackName | null {
  if (!isConsoleCardDevice(deviceName)) return null;
  return consoleNameForChannels(map, channels.split('-').map(Number));
}
