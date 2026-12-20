// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Pure Audio Unit insert edits for the Session mixer (#1951, ADR-0168 /
// ADR-0171). An insert chain belongs to a track strip, a bus or Main; the
// panel names that owner with one string ("track:<id>", "bus:<id>", "main")
// so a control's data-owner attribute is enough to address it. Every edit
// returns a new mix (or the same object when nothing changed). Also groups
// the native helper's plugin list for the add-insert picker.

import type { MixInsertDto, MixPluginDto, SessionMixDto } from '../../electron/ipc/api';

export const MAIN_OWNER = 'main';
const TRACK_PREFIX = 'track:';
const BUS_PREFIX = 'bus:';
const APPLE = 'Apple';
const APPLE_CODE = 'appl';
const OTHER_MANUFACTURER = 'Other';
// Same shape the shared model validates: three 4-char FourCCs. Fixed-width
// quantifiers only, so the match is linear on any input.
const AU_COMPONENT_ID = /^[^:\s]{4}:[^:\s]{4}:[^:\s]{4}$/;

export type InsertOwner = { kind: 'track'; id: string } | { kind: 'bus'; id: string } | { kind: 'main' };

export const trackOwner = (trackId: string): string => `${TRACK_PREFIX}${trackId}`;
export const busOwner = (busId: string): string => `${BUS_PREFIX}${busId}`;

export function parseInsertOwner(raw: string | undefined): InsertOwner | null {
  if (!raw) return null;
  if (raw === MAIN_OWNER) return { kind: 'main' };
  if (raw.startsWith(TRACK_PREFIX) && raw.length > TRACK_PREFIX.length) return { kind: 'track', id: raw.slice(TRACK_PREFIX.length) };
  if (raw.startsWith(BUS_PREFIX) && raw.length > BUS_PREFIX.length) return { kind: 'bus', id: raw.slice(BUS_PREFIX.length) };
  return null;
}

export function insertsOf(mix: SessionMixDto, owner: string): MixInsertDto[] {
  const o = parseInsertOwner(owner);
  if (!o) return [];
  if (o.kind === 'main') return mix.main.inserts;
  if (o.kind === 'track') return mix.tracks.find((s) => s.trackId === o.id)?.inserts ?? [];
  return mix.buses.find((b) => b.id === o.id)?.inserts ?? [];
}

/** Replace one owner's chain; the same mix back when the owner is unknown. */
function withInserts(mix: SessionMixDto, owner: string, fn: (inserts: MixInsertDto[]) => MixInsertDto[] | null): SessionMixDto {
  const o = parseInsertOwner(owner);
  if (!o) return mix;
  if (o.kind === 'main') {
    const next = fn(mix.main.inserts);
    return next ? { ...mix, main: { ...mix.main, inserts: next } } : mix;
  }
  if (o.kind === 'track') {
    const strip = mix.tracks.find((s) => s.trackId === o.id);
    const next = strip ? fn(strip.inserts) : null;
    return next ? { ...mix, tracks: mix.tracks.map((s) => (s === strip ? { ...s, inserts: next } : s)) } : mix;
  }
  const bus = mix.buses.find((b) => b.id === o.id);
  const next = bus ? fn(bus.inserts) : null;
  return next ? { ...mix, buses: mix.buses.map((b) => (b === bus ? { ...b, inserts: next } : b)) } : mix;
}

export function addInsert(mix: SessionMixDto, owner: string, plugin: Pick<MixPluginDto, 'componentId' | 'name'>): SessionMixDto {
  if (!AU_COMPONENT_ID.test(plugin.componentId)) return mix;
  const insert: MixInsertDto = { kind: 'au', componentId: plugin.componentId, name: plugin.name.trim() || plugin.componentId, bypass: false };
  return withInserts(mix, owner, (list) => [...list, insert]);
}

const inRange = (list: readonly unknown[], index: number): boolean => Number.isInteger(index) && index >= 0 && index < list.length;

export function toggleInsertBypass(mix: SessionMixDto, owner: string, index: number): SessionMixDto {
  return withInserts(mix, owner, (list) => (inRange(list, index) ? list.map((ins, i) => (i === index ? { ...ins, bypass: !ins.bypass } : ins)) : null));
}

/** Move one slot earlier (-1) or later (+1) in the signal chain. */
export function moveInsert(mix: SessionMixDto, owner: string, index: number, dir: -1 | 1): SessionMixDto {
  return withInserts(mix, owner, (list) => {
    const to = index + dir;
    if (!inRange(list, index) || !inRange(list, to)) return null;
    const next = [...list];
    [next[index], next[to]] = [next[to], next[index]];
    return next;
  });
}

export function removeInsert(mix: SessionMixDto, owner: string, index: number): SessionMixDto {
  return withInserts(mix, owner, (list) => (inRange(list, index) ? list.filter((_, i) => i !== index) : null));
}

/** Any insert anywhere (bypassed ones too: the native engine still loads them). */
export function mixHasInserts(mix: SessionMixDto | null): boolean {
  if (!mix) return false;
  return mix.main.inserts.length > 0 || mix.buses.some((b) => b.inserts.length > 0) || mix.tracks.some((s) => s.inserts.length > 0);
}

export interface PluginGroup {
  manufacturer: string;
  plugins: MixPluginDto[];
}

function isApple(p: MixPluginDto): boolean {
  return p.manufacturer === APPLE || p.componentId.endsWith(`:${APPLE_CODE}`);
}

/** The picker's list: filtered by name or manufacturer, grouped by
 *  manufacturer with Apple's built-ins first, then A–Z, plugins A–Z. */
export function groupPlugins(plugins: readonly MixPluginDto[], query: string): PluginGroup[] {
  const q = query.trim().toLowerCase();
  const matches = q
    ? plugins.filter((p) => p.name.toLowerCase().includes(q) || p.manufacturer.toLowerCase().includes(q))
    : plugins;
  const groups = new Map<string, { apple: boolean; plugins: MixPluginDto[] }>();
  for (const p of matches) {
    const key = p.manufacturer.trim() || OTHER_MANUFACTURER;
    const g = groups.get(key) ?? { apple: false, plugins: [] };
    g.apple = g.apple || isApple(p);
    g.plugins.push(p);
    groups.set(key, g);
  }
  return [...groups.entries()]
    .sort(([a, ga], [b, gb]) => Number(gb.apple) - Number(ga.apple) || a.localeCompare(b))
    .map(([manufacturer, g]) => ({ manufacturer, plugins: [...g.plugins].sort((x, y) => x.name.localeCompare(y.name)) }));
}
