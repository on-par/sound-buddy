// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// The Session mixer panel's delegated-event vocabulary (ADR-0173). Every
// control carries `data-action` (+ `data-track` / `data-bus` / `data-kind`);
// one root handler turns the event into a MixerAction here and applies it
// with the pure session-mixer-state edits, so the whole panel's behaviour is
// unit-tested without a DOM. Store-level commands (`data-command`) dispatch
// through runMixerCommand.

import type { MixBusDto, SessionMixDto } from '../../electron/ipc/api';
import {
  addBus,
  addSend,
  dbFromFader,
  removeBus,
  removeSend,
  updateBus,
  updateMain,
  updateSend,
  updateTrack,
  valueToChannels,
} from './session-mixer-state';
import { addInsert, moveInsert, parseInsertOwner, removeInsert, toggleInsertBypass } from './session-mixer-inserts';

const PAN_SCALE = 100; // the pan slider runs -100…100

export interface MixerActionData {
  action?: string;
  track?: string;
  bus?: string;
  kind?: string;
  // Insert controls (#1951): the chain's owner ("track:<id>", "bus:<id>",
  // "main"), the slot index, and for insert-add the picked plugin.
  owner?: string;
  index?: string;
  component?: string;
  name?: string;
}

export type MixerAction =
  | { kind: 'track-gain' | 'track-pan'; trackId: string; value: number }
  | { kind: 'track-mute' | 'track-solo'; trackId: string }
  | { kind: 'track-dest'; trackId: string; busId: string }
  | { kind: 'track-direct'; trackId: string; channels: number[] | null }
  | { kind: 'send-add'; trackId: string; busId: string }
  | { kind: 'send-level'; trackId: string; busId: string; value: number }
  | { kind: 'send-timing' | 'send-remove'; trackId: string; busId: string }
  | { kind: 'bus-add'; busKind: MixBusDto['kind'] }
  | { kind: 'bus-remove' | 'bus-mute' | 'bus-print'; busId: string }
  | { kind: 'bus-name'; busId: string; name: string }
  | { kind: 'bus-gain'; busId: string; value: number }
  | { kind: 'bus-output'; busId: string; value: string }
  | { kind: 'main-gain'; value: number }
  | { kind: 'main-mute' }
  | { kind: 'main-output'; channels: number[] | null }
  | { kind: 'insert-add'; owner: string; componentId: string; name: string }
  | { kind: 'insert-bypass' | 'insert-remove' | 'insert-up' | 'insert-down'; owner: string; index: number };

function num(value: string): number | null {
  if (value.trim() === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function trackAction(action: string, trackId: string, value: string): MixerAction | null {
  const n = num(value);
  switch (action) {
    case 'track-gain':
      return n === null ? null : { kind: 'track-gain', trackId, value: dbFromFader(n) };
    case 'track-pan':
      return n === null ? null : { kind: 'track-pan', trackId, value: n / PAN_SCALE };
    case 'track-mute':
    case 'track-solo':
      return { kind: action, trackId };
    case 'track-dest':
      return { kind: 'track-dest', trackId, busId: value };
    case 'track-direct':
      return { kind: 'track-direct', trackId, channels: valueToChannels(value) };
    case 'send-add':
      return value ? { kind: 'send-add', trackId, busId: value } : null;
    default:
      return null;
  }
}

function sendAction(action: string, trackId: string, busId: string, value: string): MixerAction | null {
  if (action === 'send-level') {
    const n = num(value);
    return n === null ? null : { kind: 'send-level', trackId, busId, value: dbFromFader(n) };
  }
  if (action === 'send-timing' || action === 'send-remove') return { kind: action, trackId, busId };
  return null;
}

function busAction(action: string, busId: string, value: string): MixerAction | null {
  switch (action) {
    case 'bus-remove':
    case 'bus-mute':
    case 'bus-print':
      return { kind: action, busId };
    case 'bus-name':
      return { kind: 'bus-name', busId, name: value };
    case 'bus-gain': {
      const n = num(value);
      return n === null ? null : { kind: 'bus-gain', busId, value: dbFromFader(n) };
    }
    case 'bus-output':
      return { kind: 'bus-output', busId, value };
    default:
      return null;
  }
}

function insertAction(action: string, data: MixerActionData): MixerAction | null {
  const owner = data.owner;
  if (!owner || !parseInsertOwner(owner)) return null;
  if (action === 'insert-add') {
    return data.component ? { kind: 'insert-add', owner, componentId: data.component, name: data.name ?? '' } : null;
  }
  const index = num(data.index ?? '');
  if (index === null || !Number.isInteger(index)) return null;
  switch (action) {
    case 'insert-bypass':
    case 'insert-remove':
    case 'insert-up':
    case 'insert-down':
      return { kind: action, owner, index };
    default:
      return null;
  }
}

export function parseMixerAction(data: MixerActionData, value: string): MixerAction | null {
  const { action, track, bus } = data;
  if (!action) return null;
  if (action.startsWith('insert-')) return insertAction(action, data);
  if (action === 'bus-add') {
    return data.kind === 'group' || data.kind === 'aux' ? { kind: 'bus-add', busKind: data.kind } : null;
  }
  if (action === 'main-gain') {
    const n = num(value);
    return n === null ? null : { kind: 'main-gain', value: dbFromFader(n) };
  }
  if (action === 'main-mute') return { kind: 'main-mute' };
  if (action === 'main-output') return { kind: 'main-output', channels: valueToChannels(value) };
  if (action.startsWith('send-') && action !== 'send-add') {
    return track && bus ? sendAction(action, track, bus, value) : null;
  }
  if (action.startsWith('track-') || action === 'send-add') return track ? trackAction(action, track, value) : null;
  if (action.startsWith('bus-')) return bus ? busAction(action, bus, value) : null;
  return null;
}

function toggleTrack(mix: SessionMixDto, trackId: string, field: 'mute' | 'solo'): SessionMixDto {
  const strip = mix.tracks.find((s) => s.trackId === trackId);
  return strip ? updateTrack(mix, trackId, { [field]: !strip[field] }) : mix;
}

function toggleBus(mix: SessionMixDto, busId: string, field: 'mute' | 'print'): SessionMixDto {
  const bus = mix.buses.find((b) => b.id === busId);
  return bus ? updateBus(mix, busId, { [field]: !bus[field] }) : mix;
}

function toggleTiming(mix: SessionMixDto, trackId: string, busId: string): SessionMixDto {
  const send = mix.tracks.find((s) => s.trackId === trackId)?.sends.find((x) => x.busId === busId);
  return send ? updateSend(mix, trackId, busId, { timing: send.timing === 'pre' ? 'post' : 'pre' }) : mix;
}

function busOutput(mix: SessionMixDto, busId: string, value: string): SessionMixDto {
  if (value === 'main') return updateBus(mix, busId, { output: 'main' });
  const channels = valueToChannels(value);
  return channels ? updateBus(mix, busId, { output: channels }) : mix;
}

export function applyMixerAction(mix: SessionMixDto, a: MixerAction): SessionMixDto {
  switch (a.kind) {
    case 'track-gain': return updateTrack(mix, a.trackId, { gainDb: a.value });
    case 'track-pan': return updateTrack(mix, a.trackId, { pan: a.value });
    case 'track-mute': return toggleTrack(mix, a.trackId, 'mute');
    case 'track-solo': return toggleTrack(mix, a.trackId, 'solo');
    case 'track-dest': return updateTrack(mix, a.trackId, { destination: a.busId });
    case 'track-direct': return updateTrack(mix, a.trackId, { directOut: a.channels });
    case 'send-add': return addSend(mix, a.trackId, a.busId);
    case 'send-level': return updateSend(mix, a.trackId, a.busId, { levelDb: a.value });
    case 'send-timing': return toggleTiming(mix, a.trackId, a.busId);
    case 'send-remove': return removeSend(mix, a.trackId, a.busId);
    case 'bus-add': return addBus(mix, a.busKind);
    case 'bus-remove': return removeBus(mix, a.busId);
    case 'bus-mute': return toggleBus(mix, a.busId, 'mute');
    case 'bus-print': return toggleBus(mix, a.busId, 'print');
    case 'bus-name': return updateBus(mix, a.busId, { name: a.name });
    case 'bus-gain': return updateBus(mix, a.busId, { gainDb: a.value });
    case 'bus-output': return busOutput(mix, a.busId, a.value);
    case 'main-gain': return updateMain(mix, { gainDb: a.value });
    case 'main-mute': return updateMain(mix, { mute: !mix.main.mute });
    case 'main-output': return a.channels ? updateMain(mix, { output: a.channels }) : mix;
    case 'insert-add': return addInsert(mix, a.owner, { componentId: a.componentId, name: a.name });
    case 'insert-bypass': return toggleInsertBypass(mix, a.owner, a.index);
    case 'insert-remove': return removeInsert(mix, a.owner, a.index);
    case 'insert-up': return moveInsert(mix, a.owner, a.index, -1);
    case 'insert-down': return moveInsert(mix, a.owner, a.index, 1);
  }
}

export interface MixerCommandTarget {
  enable(): Promise<void>;
  disable(): Promise<void>;
  bounce(): Promise<void>;
  cancelBounce(): Promise<void>;
  revealBounce(): Promise<void>;
  toggleCollapsed?(): void;
  // The add-insert picker (#1951): one open at a time, for one owner.
  openInsertPicker?(owner: string): void;
  closeInsertPicker?(): void;
  setInsertQuery?(query: string): void;
  retryPlugins?(): Promise<void>;
}

export function runMixerCommand(command: string, target: MixerCommandTarget, data: MixerActionData = {}, value = ''): boolean {
  if (command === 'insert-picker-open') {
    if (!data.owner || !parseInsertOwner(data.owner)) return false;
    target.openInsertPicker?.(data.owner);
    return true;
  }
  const run: Record<string, () => Promise<void>> = {
    enable: () => target.enable(),
    disable: () => target.disable(),
    bounce: () => target.bounce(),
    'cancel-bounce': () => target.cancelBounce(),
    'reveal-bounce': () => target.revealBounce(),
    'toggle-collapse': async () => target.toggleCollapsed?.(),
    'insert-picker-close': async () => target.closeInsertPicker?.(),
    'insert-search': async () => target.setInsertQuery?.(value),
    'insert-plugins-retry': async () => { await target.retryPlugins?.(); },
  };
  const fn = run[command];
  if (!fn) return false;
  void fn();
  return true;
}

export interface MixerDispatchTarget extends MixerCommandTarget {
  edit(fn: (mix: SessionMixDto) => SessionMixDto): void;
}

/** One control's event: its data-* attributes and current value. Returns
 *  whether anything was dispatched. */
export function dispatchMixerEvent(
  data: MixerActionData & { command?: string },
  value: string,
  target: MixerDispatchTarget,
): boolean {
  if (data.command) return runMixerCommand(data.command, target, data, value);
  const action = parseMixerAction(data, value);
  if (!action) return false;
  target.edit((mix) => applyMixerAction(mix, action));
  if (action.kind === 'insert-add') target.closeInsertPicker?.();
  return true;
}
