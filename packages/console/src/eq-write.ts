// Channel EQ / high-pass write surface (#1940, ADR-0171). The ONLY way this
// package encodes a console write. Everything else goes through
// encodeOscMessage, whose read-only guard (./read-only-guard.ts) is unchanged
// and still refuses every one of these addresses.
//
// The allowlist is deliberately tiny: per input channel 01..32, the four
// channel EQ bands' type/f/g/q, the EQ on switch, and the preamp high-pass
// on/frequency/slope. Faders, mutes, trim, sends, routing, buses, the main
// EQ, scenes and every /-action stay unwritable. Each message must carry
// exactly one argument of the right OSC type and range.
//
// Enum orders are the X32/M32 OSC protocol's (Maillot, "Unofficial X32/M32
// OSC Remote Protocol"), the same order the iOS ConsoleEQWriter uses and the
// same tokens parseChannelStrips reads from /node text ("PEQ", "HShv", ...).

import { OscError } from './index.js'
import type { OscArg, OscMessage } from './index.js'
import { encodeOscBytes } from './osc-encode.js'
import {
  EQ_FREQ_MIN_HZ,
  EQ_FREQ_SPAN_RATIO,
  EQ_GAIN_RANGE_SPAN_DB,
  EQ_Q_DECAY_RATIO,
  EQ_Q_MAX,
  HPF_MIN_HZ,
  HPF_SPAN_RATIO,
  OSC_EQ_GAIN_CENTER,
} from './scaling.js'

/** The console's own /node band-type tokens. */
export type ConsoleEqBandToken = 'LCut' | 'LShv' | 'PEQ' | 'VEQ' | 'HShv' | 'HCut'
export type ConsoleHpfSlope = 12 | 18 | 24

/** `/ch/NN/eq/B/type` int enum. */
export const EQ_BAND_TYPE_ENUM: Readonly<Record<ConsoleEqBandToken, number>> = Object.freeze({
  LCut: 0,
  LShv: 1,
  PEQ: 2,
  VEQ: 3,
  HShv: 4,
  HCut: 5,
})

/** `/ch/NN/preamp/hpslope` int enum (dB/oct -> index). */
export const HPF_SLOPE_ENUM: Readonly<Record<ConsoleHpfSlope, number>> = Object.freeze({ 12: 0, 18: 1, 24: 2 })

export const EQ_WRITE_CHANNEL_COUNT = 32
export const EQ_WRITE_BAND_COUNT = 4
const CHANNEL_PAD = 2
const OSC_FLOAT_MIN = 0
const OSC_FLOAT_MAX = 1
const OFF_ON_MAX = 1
const BAND_TYPE_MAX = Object.keys(EQ_BAND_TYPE_ENUM).length - 1
const HPF_SLOPE_MAX = Object.keys(HPF_SLOPE_ENUM).length - 1

function clampUnit(f: number): number {
  if (!Number.isFinite(f)) return OSC_FLOAT_MIN
  return Math.min(OSC_FLOAT_MAX, Math.max(OSC_FLOAT_MIN, f))
}

// Logarithmic sweeps: f = log(value / min) / log(span). A non-positive value
// has no logarithm; clamp it to the bottom of the sweep.
function logSweepToOsc(value: number, min: number, spanRatio: number): number {
  if (!(value > 0)) return OSC_FLOAT_MIN
  return clampUnit(Math.log(value / min) / Math.log(spanRatio))
}

/** Inverse of oscToEqFreqHz, clamped to 0..1. */
export function eqFreqHzToOsc(hz: number): number {
  return logSweepToOsc(hz, EQ_FREQ_MIN_HZ, EQ_FREQ_SPAN_RATIO)
}

/** Inverse of oscToEqGainDb, clamped to 0..1. */
export function eqGainDbToOsc(db: number): number {
  return clampUnit(db / EQ_GAIN_RANGE_SPAN_DB + OSC_EQ_GAIN_CENTER)
}

/** Inverse of oscToEqQ (Q falls as f rises), clamped to 0..1. */
export function eqQToOsc(q: number): number {
  if (!(q > 0)) return OSC_FLOAT_MAX
  return clampUnit(Math.log(q / EQ_Q_MAX) / Math.log(EQ_Q_DECAY_RATIO))
}

/** Inverse of oscToHpfHz, clamped to 0..1. */
export function hpfHzToOsc(hz: number): number {
  return logSweepToOsc(hz, HPF_MIN_HZ, HPF_SPAN_RATIO)
}

type ArgRule = { kind: 'float' } | { kind: 'int'; max: number }

const BAND_PARAM_RULES: Readonly<Record<string, ArgRule>> = {
  type: { kind: 'int', max: BAND_TYPE_MAX },
  f: { kind: 'float' },
  g: { kind: 'float' },
  q: { kind: 'float' },
}
const PREAMP_PARAM_RULES: Readonly<Record<string, ArgRule>> = {
  hpon: { kind: 'int', max: OFF_ON_MAX },
  hpf: { kind: 'float' },
  hpslope: { kind: 'int', max: HPF_SLOPE_MAX },
}
const EQ_ON_RULE: ArgRule = { kind: 'int', max: OFF_ON_MAX }

const BAND_ADDRESS_RE = /^\/ch\/(\d{2})\/eq\/([1-4])\/(type|f|g|q)$/
const EQ_ON_ADDRESS_RE = /^\/ch\/(\d{2})\/eq\/on$/
const PREAMP_ADDRESS_RE = /^\/ch\/(\d{2})\/preamp\/(hpon|hpf|hpslope)$/

function isWritableChannel(token: string): boolean {
  const n = Number(token)
  return n >= 1 && n <= EQ_WRITE_CHANNEL_COUNT
}

function ruleFor(address: string): ArgRule | null {
  let m = BAND_ADDRESS_RE.exec(address)
  if (m) return isWritableChannel(m[1]) ? BAND_PARAM_RULES[m[3]] : null
  m = EQ_ON_ADDRESS_RE.exec(address)
  if (m) return isWritableChannel(m[1]) ? EQ_ON_RULE : null
  m = PREAMP_ADDRESS_RE.exec(address)
  if (m) return isWritableChannel(m[1]) ? PREAMP_PARAM_RULES[m[2]] : null
  return null
}

function assertArg(address: string, rule: ArgRule, arg: OscArg): void {
  if (rule.kind === 'float') {
    if (arg.type !== 'f') {
      throw new OscError(`EQ write "${address}" needs one float argument (0 to 1), got type '${arg.type}'. This is a Sound Buddy bug; report it with the log.`)
    }
    if (!(arg.value >= OSC_FLOAT_MIN && arg.value <= OSC_FLOAT_MAX)) {
      throw new OscError(`EQ write "${address}" needs a float between 0 and 1, got ${arg.value}. Nothing was sent to the console.`)
    }
    return
  }
  if (arg.type !== 'i') {
    throw new OscError(`EQ write "${address}" needs one integer argument, got type '${arg.type}'. This is a Sound Buddy bug; report it with the log.`)
  }
  if (!Number.isInteger(arg.value) || arg.value < 0 || arg.value > rule.max) {
    throw new OscError(`EQ write "${address}" needs an integer from 0 to ${rule.max}, got ${arg.value}. Nothing was sent to the console.`)
  }
}

/**
 * Throws OscError unless `message` is an allowlisted channel EQ / HPF write
 * with exactly one argument of the right OSC type and range.
 */
export function assertEqWriteMessage(message: OscMessage): void {
  const rule = ruleFor(message.address)
  if (rule === null) {
    throw new OscError(
      `Refused to send "${message.address}": Sound Buddy may change only channel EQ and high-pass settings on input channels 1 to 32. Nothing was sent to the console.`,
    )
  }
  if (message.args.length !== 1) {
    throw new OscError(
      `EQ write "${message.address}" must carry exactly one argument, got ${message.args.length}. Nothing was sent to the console.`,
    )
  }
  assertArg(message.address, rule, message.args[0])
}

/** The write-side encoder: the EQ write allowlist, then the wire bytes. */
export function encodeEqWriteMessage(message: OscMessage): Uint8Array {
  assertEqWriteMessage(message)
  return encodeOscBytes(message)
}

export interface ChannelEqWriteBand {
  type: ConsoleEqBandToken
  freqHz: number
  gainDb: number
  q: number
}

export interface ChannelEqWriteHpf {
  on: boolean
  freqHz: number
  slope: ConsoleHpfSlope
}

export interface ChannelEqWrite {
  /** EQ on switch; omitted = leave it as it is. */
  on?: boolean
  /** null = leave the high-pass as it is. */
  hpf: ChannelEqWriteHpf | null
  /** Bands 1..n in order; bands past n are left as they are. */
  bands: readonly ChannelEqWriteBand[]
}

const fl = (value: number): OscArg => ({ type: 'f', value })
const int = (value: number): OscArg => ({ type: 'i', value })

/**
 * The OSC messages that set one input channel's high-pass, EQ bands and EQ
 * on switch. HPF first, EQ on last, so a channel being switched on hears the
 * finished curve. Every message passes assertEqWriteMessage.
 */
export function buildChannelEqWrite(channel: number, eq: ChannelEqWrite): OscMessage[] {
  if (!Number.isInteger(channel) || channel < 1 || channel > EQ_WRITE_CHANNEL_COUNT) {
    throw new OscError(`Pick an input channel 1 to ${EQ_WRITE_CHANNEL_COUNT} for an EQ write, got ${channel}.`)
  }
  if (eq.bands.length > EQ_WRITE_BAND_COUNT) {
    throw new OscError(`A channel EQ has at most ${EQ_WRITE_BAND_COUNT} bands, got ${eq.bands.length}.`)
  }
  const base = `/ch/${String(channel).padStart(CHANNEL_PAD, '0')}`
  const messages: OscMessage[] = []
  if (eq.hpf) {
    const slope = HPF_SLOPE_ENUM[eq.hpf.slope]
    if (slope === undefined) {
      throw new OscError(`High-pass slope must be 12, 18 or 24 dB/oct, got ${String(eq.hpf.slope)}.`)
    }
    messages.push(
      { address: `${base}/preamp/hpf`, args: [fl(hpfHzToOsc(eq.hpf.freqHz))] },
      { address: `${base}/preamp/hpslope`, args: [int(slope)] },
      { address: `${base}/preamp/hpon`, args: [int(eq.hpf.on ? 1 : 0)] },
    )
  }
  eq.bands.forEach((band, i) => {
    const type = EQ_BAND_TYPE_ENUM[band.type]
    if (type === undefined) {
      throw new OscError(`Unknown EQ band type "${String(band.type)}"; expected one of ${Object.keys(EQ_BAND_TYPE_ENUM).join(', ')}.`)
    }
    const path = `${base}/eq/${i + 1}`
    messages.push(
      { address: `${path}/type`, args: [int(type)] },
      { address: `${path}/f`, args: [fl(eqFreqHzToOsc(band.freqHz))] },
      { address: `${path}/g`, args: [fl(eqGainDbToOsc(band.gainDb))] },
      { address: `${path}/q`, args: [fl(eqQToOsc(band.q))] },
    )
  })
  if (eq.on !== undefined) messages.push({ address: `${base}/eq/on`, args: [int(eq.on ? 1 : 0)] })
  for (const m of messages) assertEqWriteMessage(m)
  return messages
}
