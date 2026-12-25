// /node paths and reply-line parsers the Virtual Soundcheck mute guard and
// preconditions need (ADR-0176 §6, §9). Reads only: nothing here builds a
// datagram, and the paths are arguments of `/node`.
//
// Line parsers return null for a line that belongs to another path or does not
// parse. parseSoundcheckChannel and parseSoundcheckFxSlots turn a missing or
// unreadable line into an OscError that names the path, never into a default.

import { OscError } from './index.js'
import { parseChannelStrips, parseFaderToken } from './channel-strip.js'
import type { ChannelStrip } from './channel-strip.js'
import { isActiveSend, parseChannelSendLine } from './channel-sends.js'
import type { ChannelSend } from './channel-sends.js'
import { parseConsoleSurfaces } from './console-surfaces.js'

const CHANNEL_COUNT = 32
const BUS_COUNT = 16
const DCA_COUNT = 8
const MUTE_GROUP_COUNT = 6
const FX_SLOT_COUNT = 8
const FX_SOURCE_SLOT_COUNT = 4 // slots 5..8 are insert-only and have no source line
const FX_RETURN_COUNT = 8
const FX_PAR_TOKEN_COUNT = 64
const PATH_INDEX_WIDTH = 2 // /ch/01, /fxrtn/01, /ch/01/mix/01
const SOURCE_OFF = 0 // /ch/NN/config source slot 0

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

/** `/fx/N`, e.g. "/fx/1 VRM". */
export interface FxTypeState {
  slot: number
  /** Raw type token, e.g. "VRM". */
  type: string
}

/** `/fx/N/par`: the slot's 64 raw parameter tokens. */
export interface FxParState {
  slot: number
  par: string[]
}

export interface SoundcheckFxSlot extends FxTypeState {
  /** 1-based mix buses that feed the slot. Empty for slots 5..8. */
  buses: number[]
  /** Raw source tokens. Empty for slots 5..8. */
  sources: string[]
  /** null when `/fx/N/par` was not requested for this slot. */
  par: string[] | null
}

/** Why no signal passes. `groups` are the 1-based mute groups or DCAs at fault. */
export type EffectiveMute =
  | { muted: false }
  | { muted: true; reason: 'strip-off' | 'fader-down' | 'source-off' | 'source-unreadable' }
  | { muted: true; reason: 'mute-group' | 'dca-off' | 'dca-down' | 'dca-unreadable'; groups: number[] }

/** One focused channel, every value from the same fresh read. */
export interface SoundcheckChannelRead {
  strip: ChannelStrip
  insert: ChannelInsertState
  group: GroupMembership
  /** Sends to buses 1..16, in order. */
  sends: ChannelSend[]
  muteGroups: MuteGroupsState
  /** DCAs 1..8, in order. */
  dcas: DcaState[]
  mute: EffectiveMute
  /** The console's own line per path, for tokens ChannelStrip does not carry. */
  lines: ReadonlyMap<string, string>
}

function range(count: number): number[] {
  return Array.from({ length: count }, (_, i) => i + 1)
}

function inRange(index: number, count: number): boolean {
  return Number.isInteger(index) && index >= 1 && index <= count
}

function pad(index: number): string {
  return String(index).padStart(PATH_INDEX_WIDTH, '0')
}

function checkIndex(what: string, index: number, count: number): number {
  if (!inRange(index, count)) throw new OscError(`${what} must be a whole number from 1 to ${count}: got ${index}`)
  return index
}

export function buildChannelInsertPath(channel: number): string {
  return `/ch/${pad(checkIndex('channel', channel, CHANNEL_COUNT))}/insert`
}

export function buildChannelGroupPath(channel: number): string {
  return `/ch/${pad(checkIndex('channel', channel, CHANNEL_COUNT))}/grp`
}

export function buildFxReturnGroupPath(fxReturn: number): string {
  return `/fxrtn/${pad(checkIndex('FX return', fxReturn, FX_RETURN_COUNT))}/grp`
}

export function buildMuteGroupsPath(): string {
  return '/config/mute'
}

export function buildDcaPath(dca: number): string {
  return `/dca/${checkIndex('DCA', dca, DCA_COUNT)}`
}

export function buildFxTypePath(slot: number): string {
  return `/fx/${checkIndex('FX slot', slot, FX_SLOT_COUNT)}`
}

export function buildFxSourcePath(slot: number): string {
  return `/fx/${checkIndex('FX slot with a source', slot, FX_SOURCE_SLOT_COUNT)}/source`
}

export function buildFxParPath(slot: number): string {
  return `${buildFxTypePath(slot)}/par`
}

const SWITCH = '(?:ON|OFF)'
const NUMBER = '[+-]?\\d+(?:\\.\\d+)?'
const LEVEL = `(?:-oo|${NUMBER})`
const FREQUENCY = '(?:\\d+(?:\\.\\d+)?|\\d+k\\d*)' // 328.1, 1k09
const TOKEN = '\\S+'

// parseChannelStrips and parseChannelSendLine accept a line that is cut short
// or carries a damaged token, and leave a default in its place. This demands
// every field the desk sends. `.` stops at a newline, so one reply cannot
// carry a second line.
function lineShape(...fields: string[]): RegExp {
  return new RegExp(`^/\\S+[ \\t]+${fields.join('[ \\t]+')}(?:[ \\t].*)?$`)
}

const EQ_BAND_SHAPE = lineShape(TOKEN, FREQUENCY, NUMBER, NUMBER)

// The nodes parseChannelStrips reads, in the field order of the capture.
const STRIP_NODE_SHAPES: ReadonlyArray<readonly [node: string, shape: RegExp]> = [
  ['config', lineShape('"[^"\\n]*"', TOKEN, TOKEN, TOKEN)],
  ['mix', lineShape(SWITCH, LEVEL, SWITCH, NUMBER, SWITCH, LEVEL)],
  ['preamp', lineShape(NUMBER, SWITCH, SWITCH, '\\d+', '\\d+')],
  ['gate', lineShape(SWITCH, TOKEN, NUMBER, NUMBER, NUMBER, NUMBER, NUMBER, TOKEN)],
  // on, mode, det, env, thr, ratio, knee, mgain, attack, hold, release, pos, keysrc, mix, auto
  ['dyn', lineShape(SWITCH, TOKEN, TOKEN, TOKEN, NUMBER, NUMBER, NUMBER, NUMBER, ...Array<string>(7).fill(TOKEN))],
  ['eq', lineShape(SWITCH)],
  ['eq/1', EQ_BAND_SHAPE],
  ['eq/2', EQ_BAND_SHAPE],
  ['eq/3', EQ_BAND_SHAPE],
  ['eq/4', EQ_BAND_SHAPE],
]

// An odd bus carries the pan, tap and pan-follow of its pair.
const ODD_SEND_SHAPE = lineShape(SWITCH, LEVEL, NUMBER, TOKEN, TOKEN)
const EVEN_SEND_SHAPE = lineShape(SWITCH, LEVEL)

function stripNodePath(channel: number, node: string): string {
  return `/ch/${pad(channel)}/${node}`
}

function stripNodePaths(channel: number): string[] {
  return STRIP_NODE_SHAPES.map(([node]) => stripNodePath(channel, node))
}

function sendNodePath(channel: number, bus: number): string {
  return `/ch/${pad(channel)}/mix/${pad(bus)}`
}

/** Every node one tick reads for the focused channel: 37 `/node` queries. */
export function soundcheckChannelNodePaths(channel: number): string[] {
  checkIndex('channel', channel, CHANNEL_COUNT)
  return [
    ...stripNodePaths(channel),
    buildChannelInsertPath(channel),
    buildChannelGroupPath(channel),
    ...range(BUS_COUNT).map((bus) => sendNodePath(channel, bus)),
    buildMuteGroupsPath(),
    ...range(DCA_COUNT).map(buildDcaPath),
  ]
}

/** Read once per session. `/fx/N/par` is extra: see soundcheckFxParSlots. */
export const SOUNDCHECK_STATIC_NODE_PATHS: readonly string[] = Object.freeze([
  ...range(FX_SLOT_COUNT).map(buildFxTypePath),
  ...range(FX_SOURCE_SLOT_COUNT).map(buildFxSourcePath),
])

const INSERT_RE = /^\/ch\/(\d{2})\/insert\s+(ON|OFF)\s+(PRE|POST)\s+(\S+)$/
const GROUP_RE = /^\/(ch|fxrtn)\/(\d{2})\/grp\s+%([01]{8})\s+%([01]{6})$/
const MUTE_GROUPS_RE = /^\/config\/mute((?:\s+(?:ON|OFF)){6})$/
const DCA_RE = /^\/dca\/(\d)\s+(ON|OFF)\s+(-oo|[+-]?\d+(?:\.\d+)?)$/
const FX_SOURCE_RE = /^\/fx\/(\d)\/source\s+(\S+)\s+(\S+)$/
const MIX_BUS_TOKEN_RE = /^MIX(\d{1,2})$/
const FX_INSERT_TOKEN_RE = /^FX(\d)[LR]?$/

export function parseChannelInsertLine(line: string): ChannelInsertState | null {
  const m = line.trim().match(INSERT_RE)
  if (!m) return null
  const channel = Number(m[1])
  if (!inRange(channel, CHANNEL_COUNT)) return null
  return { channel, on: m[2] === 'ON', position: m[3] as ChannelInsertState['position'], selection: m[4] }
}

// The last digit is group 1. The capture agrees: the drum channels read
// %00001100, which is DCA 3 "Band" and DCA 4 "Drums". [DESK] until ADR-0176 §17.
function maskToGroups(mask: string): number[] {
  return range(mask.length).filter((group) => mask[mask.length - group] === '1')
}

export function parseGroupLine(line: string): GroupMembership | null {
  const m = line.trim().match(GROUP_RE)
  if (!m) return null
  const kind = m[1] as GroupMembership['kind']
  const index = Number(m[2])
  if (!inRange(index, kind === 'ch' ? CHANNEL_COUNT : FX_RETURN_COUNT)) return null
  return { kind, index, dcas: maskToGroups(m[3]), muteGroups: maskToGroups(m[4]) }
}

export function parseMuteGroupsLine(line: string): MuteGroupsState | null {
  const m = line.trim().match(MUTE_GROUPS_RE)
  if (!m) return null
  const states = m[1].trim().split(/\s+/)
  return { active: range(MUTE_GROUP_COUNT).filter((group) => states[group - 1] === 'ON') }
}

export function parseDcaLine(line: string): DcaState | null {
  const m = line.trim().match(DCA_RE)
  if (!m) return null
  const dca = Number(m[1])
  if (!inRange(dca, DCA_COUNT)) return null
  return { dca, on: m[2] === 'ON', fader: parseFaderToken(m[3]) }
}

export function parseFxSourceLine(line: string): FxSourceState | null {
  const m = line.trim().match(FX_SOURCE_RE)
  if (!m) return null
  const slot = Number(m[1])
  if (!inRange(slot, FX_SOURCE_SLOT_COUNT)) return null
  const sources = [m[2], m[3]]
  const buses = sources
    .map((token) => Number(token.match(MIX_BUS_TOKEN_RE)?.[1]))
    .filter((bus) => inRange(bus, BUS_COUNT))
  return { slot, sources, buses: [...new Set(buses)] }
}

export function parseFxTypeLine(line: string): FxTypeState | null {
  const slot = parseConsoleSurfaces(line).fx[0]
  if (!slot || slot.type === '' || !inRange(slot.index, FX_SLOT_COUNT)) return null
  return { slot: slot.index, type: slot.type }
}

export function parseFxParLine(line: string): FxParState | null {
  const slot = parseConsoleSurfaces(line).fx[0]
  if (!slot || slot.par.length !== FX_PAR_TOKEN_COUNT || !inRange(slot.index, FX_SLOT_COUNT)) return null
  return { slot: slot.index, par: slot.par }
}

/**
 * Whether anything on the desk silences this strip (ADR-0176 §9). The first
 * reason found wins. Pass 'none' as the source of an FX return, which has none.
 */
export function effectiveMute(
  strip: { on: boolean; fader: number },
  grp: GroupMembership,
  muteGroups: MuteGroupsState,
  dcas: readonly DcaState[],
  source: number | null | 'none',
): EffectiveMute {
  if (!strip.on) return { muted: true, reason: 'strip-off' }
  if (strip.fader === -Infinity) return { muted: true, reason: 'fader-down' }
  if (source === SOURCE_OFF) return { muted: true, reason: 'source-off' }
  if (source === null) return { muted: true, reason: 'source-unreadable' }

  const activeGroups = grp.muteGroups.filter((group) => muteGroups.active.includes(group))
  if (activeGroups.length > 0) return { muted: true, reason: 'mute-group', groups: activeGroups }

  const unread = grp.dcas.filter((n) => !dcas.some((d) => d.dca === n))
  if (unread.length > 0) return { muted: true, reason: 'dca-unreadable', groups: unread }
  const members = dcas.filter((d) => grp.dcas.includes(d.dca))
  const off = members.filter((d) => !d.on)
  if (off.length > 0) return { muted: true, reason: 'dca-off', groups: off.map((d) => d.dca) }
  const down = members.filter((d) => d.fader === -Infinity)
  if (down.length > 0) return { muted: true, reason: 'dca-down', groups: down.map((d) => d.dca) }
  return { muted: false }
}

/** Parses the line read for `path`, or throws an error that names the path. */
function requireLine<T>(lines: ReadonlyMap<string, string>, path: string, parse: (line: string) => T | null): T {
  const line = lines.get(path)
  if (line === undefined) throw new OscError(`"${path}" is missing from this console read. Read the console again.`)
  const parsed = line.trim().split(/\s/, 1)[0] === path ? parse(line) : null
  if (parsed === null) {
    throw new OscError(`"${path}" came back from the console in a form Sound Buddy does not read. Read the console again.`)
  }
  return parsed
}

/** Builds the focused channel from the lines of soundcheckChannelNodePaths(channel). */
export function parseSoundcheckChannel(channel: number, lines: ReadonlyMap<string, string>): SoundcheckChannelRead {
  checkIndex('channel', channel, CHANNEL_COUNT)
  const stripLines = STRIP_NODE_SHAPES.map(([node, shape]) =>
    requireLine(lines, stripNodePath(channel, node), (line) => (shape.test(line.trim()) ? line : null)),
  )
  const [strip] = parseChannelStrips(stripLines.join('\n'))

  const insert = requireLine(lines, buildChannelInsertPath(channel), parseChannelInsertLine)
  const group = requireLine(lines, buildChannelGroupPath(channel), parseGroupLine)
  const sends = range(BUS_COUNT).map((bus) => {
    const shape = bus % 2 === 1 ? ODD_SEND_SHAPE : EVEN_SEND_SHAPE
    return requireLine(lines, sendNodePath(channel, bus), (line) => (shape.test(line.trim()) ? parseChannelSendLine(line) : null))
  })
  const muteGroups = requireLine(lines, buildMuteGroupsPath(), parseMuteGroupsLine)
  const dcas = range(DCA_COUNT).map((dca) => requireLine(lines, buildDcaPath(dca), parseDcaLine))
  const mute = effectiveMute(strip, group, muteGroups, dcas, strip.source)
  return { strip, insert, group, sends, muteGroups, dcas, mute, lines: new Map(lines) }
}

/** Builds the eight FX slots. `parSlots` names the slots whose `/fx/N/par` was read. */
export function parseSoundcheckFxSlots(
  lines: ReadonlyMap<string, string>,
  parSlots: readonly number[],
): SoundcheckFxSlot[] {
  return range(FX_SLOT_COUNT).map((slot) => {
    const { type } = requireLine(lines, buildFxTypePath(slot), parseFxTypeLine)
    const source =
      slot <= FX_SOURCE_SLOT_COUNT ? requireLine(lines, buildFxSourcePath(slot), parseFxSourceLine) : null
    const par = parSlots.includes(slot) ? requireLine(lines, buildFxParPath(slot), parseFxParLine).par : null
    return { slot, type, sources: source?.sources ?? [], buses: source?.buses ?? [], par }
  })
}

/** The FX slots a channel feeds through an active send or has switched in as an insert. */
export function soundcheckFxParSlots(
  channel: Pick<SoundcheckChannelRead, 'sends' | 'insert'>,
  slots: ReadonlyArray<Pick<SoundcheckFxSlot, 'slot' | 'buses'>>,
): number[] {
  const fedBuses = channel.sends.filter(isActiveSend).map((send) => send.bus)
  const inserted = channel.insert.on ? Number(channel.insert.selection.match(FX_INSERT_TOKEN_RE)?.[1]) : null
  return slots.filter((s) => s.slot === inserted || s.buses.some((bus) => fedBuses.includes(bus))).map((s) => s.slot)
}
