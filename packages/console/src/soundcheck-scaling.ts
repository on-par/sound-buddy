// Inverse scalings and step grids for the Virtual Soundcheck writer (ADR-0176
// §3, §11). Pure math. Not re-exported from the package index: only
// soundcheck-write.ts and the armed writer in app/ use it.
//
// Forward scalings live in scaling.ts and are reused here, so the two
// directions cannot drift. Grids marked [DESK] come from the unofficial X32 OSC
// document and wait for the desk run (ADR-0176 §17); the ones the scene
// capture can check are checked in the colocated test.

import {
  oscToDynamicsThresholdDb,
  oscToEqFreqHz,
  oscToEqGainDb,
  oscToEqQ,
  oscToGateRangeDb,
  oscToGateThresholdDb,
  oscToHpfHz,
  oscToLevelDb,
} from './scaling.js'
import { eqFreqHzToOsc, eqGainDbToOsc, eqQToOsc, hpfHzToOsc } from './eq-write.js'

/**
 * Compressor ratios in the console's own int-enum order. [DESK]: from the
 * unofficial X32 OSC document (ADR-0163 §3), unverified until the desk run.
 */
export const RATIO_TOKENS = Object.freeze([
  '1.1', '1.3', '1.5', '2.0', '2.5', '3.0', '4.0', '5.0', '7.0', '10', '20', '100',
] as const)

export type SoundcheckRatioToken = (typeof RATIO_TOKENS)[number]

// The desk may print a ratio with other decimals ("10" or "10.0"), ADR-0163 §18.
const RATIO_MATCH_TOLERANCE = 0.05

/** Index of a `/node` ratio token in RATIO_TOKENS, or null when it is not one of them. */
export function ratioTokenToIndex(token: string): number | null {
  const ratio = token.trim() === '' ? Number.NaN : Number(token)
  const index = RATIO_TOKENS.findIndex((t) => Math.abs(Number(t) - ratio) < RATIO_MATCH_TOLERANCE)
  return index === -1 ? null : index
}

function clampUnit(f: number): number {
  return Number.isFinite(f) ? Math.min(1, Math.max(0, f)) : 0
}

interface Scale {
  toValue: (f: number) => number
  toOsc: (value: number) => number
}

const linear = (min: number, max: number): Scale => ({
  toValue: (f) => min + f * (max - min),
  toOsc: (value) => clampUnit((value - min) / (max - min)),
})

const logarithmic = (min: number, max: number): Scale => ({
  toValue: (f) => min * (max / min) ** f,
  toOsc: (value) => (value > 0 ? clampUnit(Math.log(value / min) / Math.log(max / min)) : 0),
})

/** A linear forward scaling from scaling.ts, inverted from its two ends. */
const invertLinear = (forward: (f: number) => number): Scale => ({
  toValue: forward,
  toOsc: linear(forward(0), forward(1)).toOsc,
})

// Where oscToLevelDb changes slope. The bottom segment runs from -90 dB just
// above the stop; the stop itself is -oo.
const LEVEL_BREAKPOINTS = [0, 0.0625, 0.25, 0.5, 1] as const
const LEVEL_FLOOR_DB = -90
const levelAt = (f: number): number => (f === 0 ? LEVEL_FLOOR_DB : oscToLevelDb(f))

/** Inverse of oscToLevelDb, clamped to 0..1. -Infinity and anything at or under -90 dB is 0. */
export function levelDbToOsc(db: number): number {
  if (!(db > LEVEL_FLOOR_DB)) return 0
  for (let i = 1; i < LEVEL_BREAKPOINTS.length; i++) {
    const [low, high] = [LEVEL_BREAKPOINTS[i - 1], LEVEL_BREAKPOINTS[i]]
    if (db <= levelAt(high)) return low + ((db - levelAt(low)) / (levelAt(high) - levelAt(low))) * (high - low)
  }
  return 1
}

/** One console parameter: its scaling and the positions the desk can hold. */
export interface ConsoleGrid extends Scale {
  /** Positions run from 0 to `last`; position k is the OSC float k / last. */
  readonly last: number
}

const grid = (steps: number, scale: Scale): ConsoleGrid => Object.freeze({ last: steps - 1, ...scale })

const level: Scale = { toValue: oscToLevelDb, toOsc: levelDbToOsc }
const attack = grid(121, linear(0, 120)) // ms [DESK]
const hold = grid(101, logarithmic(0.02, 2000)) // ms [DESK]
const release = grid(101, logarithmic(5, 4000)) // ms [DESK]

export const SOUNDCHECK_GRIDS = Object.freeze({
  // The eq-write.ts inverses are wrapped, not referenced: that module sits on an
  // import cycle through index.ts and may not have run yet when this one does.
  eqFreqHz: grid(201, { toValue: oscToEqFreqHz, toOsc: (hz) => eqFreqHzToOsc(hz) }),
  eqGainDb: grid(121, { toValue: oscToEqGainDb, toOsc: (db) => eqGainDbToOsc(db) }),
  eqQ: grid(72, { toValue: oscToEqQ, toOsc: (q) => eqQToOsc(q) }),
  hpfHz: grid(101, { toValue: oscToHpfHz, toOsc: (hz) => hpfHzToOsc(hz) }),
  gateThresholdDb: grid(161, invertLinear(oscToGateThresholdDb)), // [DESK]
  gateRangeDb: grid(58, invertLinear(oscToGateRangeDb)), // [DESK]
  gateAttackMs: attack,
  gateHoldMs: hold,
  gateReleaseMs: release,
  compressorThresholdDb: grid(121, invertLinear(oscToDynamicsThresholdDb)), // [DESK]
  compressorMakeupDb: grid(49, linear(0, 24)), // [DESK]
  compressorAttackMs: attack,
  compressorHoldMs: hold,
  compressorReleaseMs: release,
  faderDb: grid(1024, level), // [DESK]
  sendLevelDb: grid(161, level), // [DESK]
})

export type SoundcheckGridName = keyof typeof SOUNDCHECK_GRIDS

/** The nearest console position to `value`. */
export function gridIndex(g: ConsoleGrid, value: number): number {
  return Math.round(g.toOsc(value) * g.last)
}

/** The engineering value at a console position. */
export function gridValue(g: ConsoleGrid, index: number): number {
  return g.toValue(index / g.last)
}

const RANGE_EPSILON = 1e-6

/** True for a finite value inside the console's own range for the parameter. */
export function isInGridRange(g: ConsoleGrid, value: number): boolean {
  const ends = [g.toValue(0), g.toValue(1)]
  const slack = RANGE_EPSILON * Math.max(1, Math.abs(value))
  return Number.isFinite(value) && value >= Math.min(...ends) - slack && value <= Math.max(...ends) + slack
}
