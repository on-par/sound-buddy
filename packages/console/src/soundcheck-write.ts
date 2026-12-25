// Virtual Soundcheck write surface (ADR-0176). Contract stub: every function
// here refuses, so nothing in this file can produce a console datagram yet.
//
// The input is a typed union in engineering units, so no caller can supply an
// OSC address. When built, each message must pass this file's own allowlist
// assert, then assertReadOnlyOscMessage({ address, args: [] }) for the guard's
// deny prefixes, then encodeOscBytes (ADR-0176 §2).

import { OscError } from './index.js'
import type { OscMessage } from './index.js'
import type { ChannelEqWriteBand, ChannelEqWriteHpf } from './eq-write.js'

export type SoundcheckEqBand = 1 | 2 | 3 | 4

/**
 * Compressor ratios in the console's own int-enum order. [DESK]: from the
 * unofficial X32 OSC document (ADR-0163 §3), unverified until the desk run.
 */
export const RATIO_TOKENS = Object.freeze([
  '1.1', '1.3', '1.5', '2.0', '2.5', '3.0', '4.0', '5.0', '7.0', '10', '20', '100',
] as const)

export type SoundcheckRatioToken = (typeof RATIO_TOKENS)[number]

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

/** The OSC messages for one write, holding only the parameters it changes. */
export function buildSoundcheckWrite(write: SoundcheckWrite): OscMessage[] {
  throw new OscError(
    `Refused to build a "${write.kind}" soundcheck write: the writer is a contract stub. Build soundcheck-write.ts before calling it. Nothing was sent to the console.`,
  )
}

/** Throws OscError unless `message` is an allowlisted, reachable soundcheck write. */
export function assertSoundcheckWriteMessage(message: OscMessage): void {
  throw new OscError(
    `Refused to send "${message.address}": the soundcheck writer is a contract stub. Build soundcheck-write.ts before calling it. Nothing was sent to the console.`,
  )
}

/** The only encoder for this tier. */
export function encodeSoundcheckWriteMessage(message: OscMessage): Uint8Array {
  throw new OscError(
    `Refused to encode "${message.address}": the soundcheck writer is a contract stub. Build soundcheck-write.ts before calling it. Nothing was sent to the console.`,
  )
}
