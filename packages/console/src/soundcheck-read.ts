// /node paths and reply-line parsers the Virtual Soundcheck mute guard and
// preconditions need (ADR-0176 §6, §9). Reads only. Contract stub.
//
// Parsers return null for a line that is missing, belongs to another path or
// does not parse; the caller refuses the step in that case.

import { OscError } from './index.js'

/** `/ch/NN/insert`, e.g. "/ch/05/insert OFF POST FX5R". Read only, never written. */
export interface ChannelInsertState {
  channel: number
  on: boolean
  position: 'PRE' | 'POST'
  /** Raw selection token, e.g. "OFF" or "FX5R". */
  selection: string
}

/** `/ch/NN/grp` or `/fxrtn/NN/grp`, e.g. "/ch/01/grp %00000001 %000000". */
export interface GroupMembership {
  kind: 'ch' | 'fxrtn'
  index: number
  /** 1-based DCAs the strip belongs to. The mask bit order is [DESK]. */
  dcas: number[]
  /** 1-based mute groups the strip belongs to. The mask bit order is [DESK]. */
  muteGroups: number[]
}

/** `/config/mute`: the 1-based mute groups that are active now. */
export interface MuteGroupsState {
  active: number[]
}

/** `/dca/N`, e.g. "/dca/1 OFF   0.0". OFF means the DCA is muted. */
export interface DcaState {
  dca: number
  on: boolean
  /** dB, or -Infinity when the source token is "-oo". */
  fader: number
}

/** `/fx/N/source`, e.g. "/fx/1/source MIX13 MIX13". Only slots 1..4 have one. */
export interface FxSourceState {
  slot: number
  /** Raw source tokens, left then right. */
  sources: string[]
  /** 1-based mix buses named by the tokens, without repeats. */
  buses: number[]
}

function notBuilt(name: string): never {
  throw new OscError(`${name} is a contract stub. Build soundcheck-read.ts before calling it.`)
}

export function buildChannelInsertPath(_channel: number): string {
  return notBuilt('buildChannelInsertPath')
}

export function buildChannelGroupPath(_channel: number): string {
  return notBuilt('buildChannelGroupPath')
}

export function buildFxReturnGroupPath(_fxReturn: number): string {
  return notBuilt('buildFxReturnGroupPath')
}

export function buildMuteGroupsPath(): string {
  return notBuilt('buildMuteGroupsPath')
}

export function buildDcaPath(_dca: number): string {
  return notBuilt('buildDcaPath')
}

export function buildFxSourcePath(_slot: number): string {
  return notBuilt('buildFxSourcePath')
}

export function parseChannelInsertLine(_line: string): ChannelInsertState | null {
  return notBuilt('parseChannelInsertLine')
}

export function parseGroupLine(_line: string): GroupMembership | null {
  return notBuilt('parseGroupLine')
}

export function parseMuteGroupsLine(_line: string): MuteGroupsState | null {
  return notBuilt('parseMuteGroupsLine')
}

export function parseDcaLine(_line: string): DcaState | null {
  return notBuilt('parseDcaLine')
}

export function parseFxSourceLine(_line: string): FxSourceState | null {
  return notBuilt('parseFxSourceLine')
}
