import { describe, it, expect } from 'vitest'
import {
  OscError,
  RATIO_TOKENS,
  SOUNDCHECK_REACHABLE_KINDS,
  assertSoundcheckWriteMessage,
  buildSoundcheckWrite,
  encodeSoundcheckWriteMessage,
} from './index.js'
import type { OscMessage, SoundcheckWrite } from './index.js'

const WRITES: SoundcheckWrite[] = [
  { kind: 'eq-band', channel: 1, band: 2, set: { gainDb: -2 } },
  { kind: 'eq-on', channel: 1, on: true },
  { kind: 'hpf', channel: 1, set: { freqHz: 100 } },
  { kind: 'gate', channel: 1, set: { thresholdDb: -40 } },
  { kind: 'compressor', channel: 1, set: { ratio: '3.0' } },
  { kind: 'fader', channel: 1, levelDb: -5 },
  { kind: 'fx-send', channel: 1, bus: 13, levelDb: -10 },
  { kind: 'fx-return', fxReturn: 1, levelDb: -7 },
]

const MESSAGES: OscMessage[] = [
  { address: '/ch/01/eq/2/g', args: [{ type: 'f', value: 0.5 }] },
  { address: '/ch/01/mix/on', args: [{ type: 'i', value: 1 }] },
  { address: '/-action/undopt', args: [{ type: 'i', value: 1 }] },
  { address: '/ch/01/eq/2/g', args: [] },
]

describe('ADR-0176 §4 launch set', () => {
  it('is exactly EQ band, EQ on and HPF, and cannot be widened at run time', () => {
    expect(SOUNDCHECK_REACHABLE_KINDS).toEqual(['eq-band', 'eq-on', 'hpf'])
    expect(Object.isFrozen(SOUNDCHECK_REACHABLE_KINDS)).toBe(true)
  })
})

describe('RATIO_TOKENS (ADR-0163 §3)', () => {
  it('lists the twelve ratios in rising order', () => {
    const ratios = RATIO_TOKENS.map(Number)
    expect(ratios).toHaveLength(12)
    expect(ratios).toEqual([...ratios].sort((a, b) => a - b))
  })
})

describe('the writer stub encodes nothing', () => {
  it.each(WRITES)('refuses to build a $kind write', (write) => {
    expect(() => buildSoundcheckWrite(write)).toThrow(OscError)
  })

  it.each(MESSAGES)('refuses $address in the assert and in the encoder', (message) => {
    expect(() => assertSoundcheckWriteMessage(message)).toThrow(OscError)
    expect(() => encodeSoundcheckWriteMessage(message)).toThrow(OscError)
  })
})
