// Virtual Soundcheck write surface (ADR-0176 §2 to §5): the only encoder for
// this tier.
//
// The input is a typed union in engineering units, so no caller can supply an
// OSC address. Each message then passes, in order, this file's own allowlist
// (exact address, exactly one argument, type and range), the read-only guard's
// deny prefixes, and only then the wire encoder. EQ and high-pass kinds are
// built by the unchanged buildChannelEqWrite (ADR-0171).

import { OscError, assertReadOnlyOscMessage } from './index.js'
import type { OscArg, OscMessage } from './index.js'
import { encodeOscBytes } from './osc-encode.js'
import { buildChannelEqWrite } from './eq-write.js'
import type { ChannelEqWriteBand, ChannelEqWriteHpf } from './eq-write.js'
import { RATIO_TOKENS, SOUNDCHECK_GRIDS, isInGridRange } from './soundcheck-scaling.js'
import type { SoundcheckGridName, SoundcheckRatioToken } from './soundcheck-scaling.js'

export { RATIO_TOKENS }
export type { SoundcheckRatioToken }

export type SoundcheckEqBand = 1 | 2 | 3 | 4

export interface SoundcheckGateSettings {
  on: boolean
  thresholdDb: number
  rangeDb: number
  attackMs: number
  holdMs: number
  releaseMs: number
}

/** No knee: ADR-0176 §4 keeps it unreachable until an amendment gives it a clamp. */
export interface SoundcheckCompressorSettings {
  on: boolean
  thresholdDb: number
  ratio: SoundcheckRatioToken
  makeupDb: number
  attackMs: number
  holdMs: number
  releaseMs: number
}

/**
 * One write, in engineering units. Channels are 1..32, buses 1..16 and FX
 * returns 1..8. In `set`, an absent parameter is one the step does not change
 * and is never sent (ADR-0176 §2). FX slot parameters have no member: they
 * have no clamp or type table yet (§4).
 */
export type SoundcheckWrite =
  | { kind: 'eq-band'; channel: number; band: SoundcheckEqBand; set: Partial<ChannelEqWriteBand> }
  | { kind: 'eq-on'; channel: number; on: boolean }
  | { kind: 'hpf'; channel: number; set: Partial<ChannelEqWriteHpf> }
  | { kind: 'gate'; channel: number; set: Partial<SoundcheckGateSettings> }
  | { kind: 'compressor'; channel: number; set: Partial<SoundcheckCompressorSettings> }
  | { kind: 'fader'; channel: number; levelDb: number }
  | { kind: 'fx-send'; channel: number; bus: number; levelDb: number }
  | { kind: 'fx-return'; fxReturn: number; levelDb: number }

export type SoundcheckWriteKind = SoundcheckWrite['kind']

/**
 * The launch set (ADR-0176 §4). A code constant on purpose: no setting, flag
 * or IPC payload can widen it. A kind joins in the PR that carries its desk run.
 */
export const SOUNDCHECK_REACHABLE_KINDS: readonly SoundcheckWriteKind[] = Object.freeze<SoundcheckWriteKind[]>([
  'eq-band',
  'eq-on',
  'hpf',
])

// ── Allowlist (ADR-0176 §3) ──────────────────────────────────────────────────

const CHANNEL_COUNT = 32
const BUS_COUNT = 16
const FX_RETURN_COUNT = 8
const EQ_BAND_COUNT = 4
const INDEX_PAD = 2
const SWITCH_MAX = 1
const EQ_TYPE_MAX = 5
const HPF_SLOPE_MAX = 2
const RATIO_INDEX_MAX = 11 // RATIO_TOKENS.length - 1; that module may load after this one

type ArgRule =
  | { type: 'f' }
  /** A level float. 0 is the console's -oo, which this tier never writes. */
  | { type: 'f'; aboveZero: true }
  | { type: 'i'; max: number }

interface AddressRule {
  kind: SoundcheckWriteKind
  arg: ArgRule
}

const FLOAT: ArgRule = { type: 'f' }
const LEVEL: ArgRule = { type: 'f', aboveZero: true }
const SWITCH: ArgRule = { type: 'i', max: SWITCH_MAX }

/** `/ch/NN/` leaves without an index of their own. No knee (§4), no mode, no mix/on (§5). */
const CHANNEL_LEAVES: ReadonlyMap<string, AddressRule> = new Map<string, AddressRule>([
  ['eq/on', { kind: 'eq-on', arg: SWITCH }],
  ['preamp/hpon', { kind: 'hpf', arg: SWITCH }],
  ['preamp/hpf', { kind: 'hpf', arg: FLOAT }],
  ['preamp/hpslope', { kind: 'hpf', arg: { type: 'i', max: HPF_SLOPE_MAX } }],
  ['gate/on', { kind: 'gate', arg: SWITCH }],
  ...['thr', 'range', 'attack', 'hold', 'release'].map((p): [string, AddressRule] => [`gate/${p}`, { kind: 'gate', arg: FLOAT }]),
  ['dyn/on', { kind: 'compressor', arg: SWITCH }],
  ['dyn/ratio', { kind: 'compressor', arg: { type: 'i', max: RATIO_INDEX_MAX } }],
  ...['thr', 'mgain', 'attack', 'hold', 'release'].map((p): [string, AddressRule] => [`dyn/${p}`, { kind: 'compressor', arg: FLOAT }]),
  ['mix/fader', { kind: 'fader', arg: LEVEL }],
])

const EQ_BAND_ARGS: ReadonlyMap<string, ArgRule> = new Map<string, ArgRule>([
  ['type', { type: 'i', max: EQ_TYPE_MAX }],
  ['f', FLOAT],
  ['g', FLOAT],
  ['q', FLOAT],
])

const CHANNEL_RE = /^\/ch\/(\d{2})\/(.+)$/
const EQ_BAND_LEAF_RE = /^eq\/([1-4])\/(type|f|g|q)$/
const SEND_LEAF_RE = /^mix\/(\d{2})\/level$/
const FX_RETURN_RE = /^\/fxrtn\/(\d{2})\/mix\/fader$/

const isIndex = (n: number, count: number): boolean => Number.isInteger(n) && n >= 1 && n <= count

function ruleFor(address: string): AddressRule | null {
  const fxReturn = FX_RETURN_RE.exec(address)
  if (fxReturn) return isIndex(Number(fxReturn[1]), FX_RETURN_COUNT) ? { kind: 'fx-return', arg: LEVEL } : null
  const channel = CHANNEL_RE.exec(address)
  if (!channel || !isIndex(Number(channel[1]), CHANNEL_COUNT)) return null
  const leaf = channel[2]
  const band = EQ_BAND_LEAF_RE.exec(leaf)
  if (band) return { kind: 'eq-band', arg: EQ_BAND_ARGS.get(band[2])! }
  const send = SEND_LEAF_RE.exec(leaf)
  if (send) return isIndex(Number(send[1]), BUS_COUNT) ? { kind: 'fx-send', arg: LEVEL } : null
  return CHANNEL_LEAVES.get(leaf) ?? null
}

function argFits(rule: ArgRule, arg: OscArg): boolean {
  if (rule.type === 'i') return arg.type === 'i' && Number.isInteger(arg.value) && arg.value >= 0 && arg.value <= rule.max
  if (arg.type !== 'f') return false
  // Checked as the float32 that goes on the wire.
  const sent = Math.fround(arg.value)
  return sent <= 1 && ('aboveZero' in rule ? sent > 0 : sent >= 0)
}

/**
 * The §3 ceiling: throws OscError unless `message` has an allowlisted address
 * and exactly one argument of the right type and range. Returns its kind.
 */
export function assertWithinSoundcheckCeiling(message: OscMessage): SoundcheckWriteKind {
  const rule = ruleFor(message.address)
  if (rule === null) {
    throw new OscError(`Refused "${message.address}": it is outside the Virtual Soundcheck allowlist (ADR-0176 §3). Nothing was sent to the console.`)
  }
  if (message.args.length !== 1) {
    throw new OscError(`"${message.address}" must carry exactly one argument, got ${message.args.length}. Nothing was sent to the console.`)
  }
  if (!argFits(rule.arg, message.args[0])) {
    const { type, value } = message.args[0]
    const wanted = rule.arg.type === 'i' ? `an integer from 0 to ${rule.arg.max}` : 'a float from 0 to 1, above 0 for a level'
    throw new OscError(`"${message.address}" needs ${wanted}, got type '${type}' value ${String(value)}. Nothing was sent to the console.`)
  }
  assertReadOnlyOscMessage({ address: message.address, args: [] })
  return rule.kind
}

/** Throws OscError unless `message` is an allowlisted, reachable soundcheck write. */
export function assertSoundcheckWriteMessage(message: OscMessage): void {
  const kind = assertWithinSoundcheckCeiling(message)
  if (!SOUNDCHECK_REACHABLE_KINDS.includes(kind)) {
    throw new OscError(`Refused "${message.address}": "${kind}" writes wait for their desk run (ADR-0176 §4). Nothing was sent to the console.`)
  }
}

/** The only encoder for this tier. */
export function encodeSoundcheckWriteMessage(message: OscMessage): Uint8Array {
  assertSoundcheckWriteMessage(message)
  return encodeOscBytes(message)
}

// ── Building ─────────────────────────────────────────────────────────────────

const float = (value: number): OscArg => ({ type: 'f', value })
const int = (value: number): OscArg => ({ type: 'i', value })
const onOff = (on: boolean): OscArg => int(on ? 1 : 0)

function checkIndex(what: string, index: number, count: number): number {
  if (!isIndex(index, count)) throw new OscError(`${what} must be a whole number from 1 to ${count}, got ${index}. Nothing was sent to the console.`)
  return index
}

const pad = (index: number): string => String(index).padStart(INDEX_PAD, '0')
const channelBase = (channel: number): string => `/ch/${pad(checkIndex('Channel', channel, CHANNEL_COUNT))}`

/** Refused, not clamped: a value off the console's scale is a bug upstream. */
function checkValue(what: string, name: SoundcheckGridName, value: number): number {
  if (!isInGridRange(SOUNDCHECK_GRIDS[name], value)) {
    throw new OscError(`${what} is outside the console's range, got ${value}. Nothing was sent to the console.`)
  }
  return value
}

const scaled = (what: string, name: SoundcheckGridName, value: number): OscArg =>
  float(SOUNDCHECK_GRIDS[name].toOsc(checkValue(what, name, value)))

/** The parameters a step names. An explicit undefined counts as absent. */
function changed<T extends object>(set: T): Partial<T> {
  return Object.fromEntries(Object.entries(set).filter(([, value]) => value !== undefined)) as Partial<T>
}

// buildChannelEqWrite builds whole bands. These fill the parameters a step does
// not change; their messages are dropped before anything is encoded.
const FILLER_BAND: ChannelEqWriteBand = { type: 'PEQ', freqHz: 1000, gainDb: 0, q: 2 }
const FILLER_HPF: ChannelEqWriteHpf = { on: false, freqHz: 100, slope: 12 }

const BAND_LEAF: Readonly<Record<keyof ChannelEqWriteBand, string>> = { type: 'type', freqHz: 'f', gainDb: 'g', q: 'q' }
const HPF_LEAF: Readonly<Record<keyof ChannelEqWriteHpf, string>> = { on: 'hpon', freqHz: 'hpf', slope: 'hpslope' }

function keepLeaves(messages: OscMessage[], base: string, leaves: string[]): OscMessage[] {
  const wanted = new Set(leaves.map((leaf) => `${base}/${leaf}`))
  return messages.filter((m) => wanted.has(m.address))
}

function buildEqBand(channel: number, band: number, raw: Partial<ChannelEqWriteBand>): OscMessage[] {
  const base = `${channelBase(channel)}/eq/${checkIndex('EQ band', band, EQ_BAND_COUNT)}`
  const set = changed(raw)
  if (set.freqHz !== undefined) checkValue('EQ frequency', 'eqFreqHz', set.freqHz)
  if (set.gainDb !== undefined) checkValue('EQ gain', 'eqGainDb', set.gainDb)
  if (set.q !== undefined) checkValue('EQ Q', 'eqQ', set.q)
  const bands = Array.from({ length: band }, (_, i) => (i === band - 1 ? { ...FILLER_BAND, ...set } : FILLER_BAND))
  const leaves = Object.keys(set).map((key) => BAND_LEAF[key as keyof ChannelEqWriteBand])
  return keepLeaves(buildChannelEqWrite(channel, { hpf: null, bands }), base, leaves)
}

function buildHpf(channel: number, raw: Partial<ChannelEqWriteHpf>): OscMessage[] {
  const base = `${channelBase(channel)}/preamp`
  const set = changed(raw)
  if (set.freqHz !== undefined) checkValue('High-pass frequency', 'hpfHz', set.freqHz)
  const leaves = Object.keys(set).map((key) => HPF_LEAF[key as keyof ChannelEqWriteHpf])
  return keepLeaves(buildChannelEqWrite(channel, { hpf: { ...FILLER_HPF, ...set }, bands: [] }), base, leaves)
}

function buildGate(channel: number, set: Partial<SoundcheckGateSettings>): OscMessage[] {
  const base = `${channelBase(channel)}/gate`
  const out: OscMessage[] = []
  if (set.thresholdDb !== undefined) out.push({ address: `${base}/thr`, args: [scaled('Gate threshold', 'gateThresholdDb', set.thresholdDb)] })
  if (set.rangeDb !== undefined) out.push({ address: `${base}/range`, args: [scaled('Gate range', 'gateRangeDb', set.rangeDb)] })
  if (set.attackMs !== undefined) out.push({ address: `${base}/attack`, args: [scaled('Gate attack', 'gateAttackMs', set.attackMs)] })
  if (set.holdMs !== undefined) out.push({ address: `${base}/hold`, args: [scaled('Gate hold', 'gateHoldMs', set.holdMs)] })
  if (set.releaseMs !== undefined) out.push({ address: `${base}/release`, args: [scaled('Gate release', 'gateReleaseMs', set.releaseMs)] })
  if (set.on !== undefined) out.push({ address: `${base}/on`, args: [onOff(set.on)] })
  return out
}

function buildCompressor(channel: number, set: Partial<SoundcheckCompressorSettings>): OscMessage[] {
  const base = `${channelBase(channel)}/dyn`
  const out: OscMessage[] = []
  if (set.thresholdDb !== undefined) out.push({ address: `${base}/thr`, args: [scaled('Compressor threshold', 'compressorThresholdDb', set.thresholdDb)] })
  // An unknown token is index -1, which the allowlist refuses.
  if (set.ratio !== undefined) out.push({ address: `${base}/ratio`, args: [int(RATIO_TOKENS.indexOf(set.ratio))] })
  if (set.makeupDb !== undefined) out.push({ address: `${base}/mgain`, args: [scaled('Compressor makeup', 'compressorMakeupDb', set.makeupDb)] })
  if (set.attackMs !== undefined) out.push({ address: `${base}/attack`, args: [scaled('Compressor attack', 'compressorAttackMs', set.attackMs)] })
  if (set.holdMs !== undefined) out.push({ address: `${base}/hold`, args: [scaled('Compressor hold', 'compressorHoldMs', set.holdMs)] })
  if (set.releaseMs !== undefined) out.push({ address: `${base}/release`, args: [scaled('Compressor release', 'compressorReleaseMs', set.releaseMs)] })
  if (set.on !== undefined) out.push({ address: `${base}/on`, args: [onOff(set.on)] })
  return out
}

function buildMessages(write: SoundcheckWrite): OscMessage[] {
  switch (write.kind) {
    case 'eq-band':
      return buildEqBand(write.channel, write.band, write.set)
    case 'eq-on':
      channelBase(write.channel)
      return buildChannelEqWrite(write.channel, { on: write.on, hpf: null, bands: [] })
    case 'hpf':
      return buildHpf(write.channel, write.set)
    case 'gate':
      return buildGate(write.channel, write.set)
    case 'compressor':
      return buildCompressor(write.channel, write.set)
    case 'fader':
      return [{ address: `${channelBase(write.channel)}/mix/fader`, args: [scaled('Fader level', 'faderDb', write.levelDb)] }]
    case 'fx-send': {
      const bus = pad(checkIndex('Bus', write.bus, BUS_COUNT))
      return [{ address: `${channelBase(write.channel)}/mix/${bus}/level`, args: [scaled('Send level', 'sendLevelDb', write.levelDb)] }]
    }
    case 'fx-return': {
      const fxReturn = pad(checkIndex('FX return', write.fxReturn, FX_RETURN_COUNT))
      return [{ address: `/fxrtn/${fxReturn}/mix/fader`, args: [scaled('FX return level', 'faderDb', write.levelDb)] }]
    }
    default:
      throw new OscError(`Unknown soundcheck write "${String((write as { kind: unknown }).kind)}". Nothing was sent to the console.`)
  }
}

/**
 * The OSC messages for one write, holding only the parameters it changes. Every
 * kind in the §3 ceiling can be built, so its messages can be checked ahead of
 * its desk run; encodeSoundcheckWriteMessage still refuses the unreachable ones.
 */
export function buildSoundcheckWrite(write: SoundcheckWrite): OscMessage[] {
  const messages = buildMessages(write)
  if (messages.length === 0) throw new OscError(`A "${write.kind}" write must change at least one setting. Nothing was sent to the console.`)
  for (const message of messages) assertWithinSoundcheckCeiling(message)
  return messages
}
