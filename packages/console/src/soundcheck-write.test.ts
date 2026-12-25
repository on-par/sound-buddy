import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import {
  EQ_BAND_TYPE_ENUM,
  HPF_SLOPE_ENUM,
  OscError,
  RATIO_TOKENS,
  SOUNDCHECK_REACHABLE_KINDS,
  assertSoundcheckWriteMessage,
  buildChannelEqWrite,
  buildSoundcheckWrite,
  decodeOscMessage,
  encodeOscMessage,
  encodeSoundcheckWriteMessage,
} from './index.js'
import type { OscArg, OscMessage, SoundcheckWrite } from './index.js'
import { assertWithinSoundcheckCeiling } from './soundcheck-write.js'
import { encodeOscBytes } from './osc-encode.js'

interface Fixture {
  name: string
  reachable: boolean
  write: SoundcheckWrite
  address: string
  type: 'f' | 'i'
  value: number
  hex: string
}

// The hex was produced outside this package (Python struct), so it checks the
// encoder instead of repeating it.
const FIXTURES = JSON.parse(readFileSync(new URL('./soundcheck-osc-fixtures.json', import.meta.url), 'utf8')) as Fixture[]
const DIGITS = 6
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex')
const f = (value: number): OscArg => ({ type: 'f', value })
const i = (value: number): OscArg => ({ type: 'i', value })
const pad = (n: number): string => String(n).padStart(2, '0')

describe('ADR-0176 §4 launch set', () => {
  it('is exactly EQ band, EQ on and HPF, and cannot be widened at run time', () => {
    expect(SOUNDCHECK_REACHABLE_KINDS).toEqual(['eq-band', 'eq-on', 'hpf'])
    expect(Object.isFrozen(SOUNDCHECK_REACHABLE_KINDS)).toBe(true)
  })
})

describe('fixtures', () => {
  it.each(FIXTURES)('$name builds one message with the expected address and argument', ({ write, address, type, value }) => {
    const messages = buildSoundcheckWrite(write)
    expect(messages).toHaveLength(1)
    expect(messages[0].address).toBe(address)
    expect(messages[0].args).toEqual([{ type, value: expect.closeTo(value, DIGITS) }])
  })

  it.each(FIXTURES)('$name hex decodes to the same address and argument', (row) => {
    const decoded = decodeOscMessage(new Uint8Array(Buffer.from(row.hex, 'hex')))
    expect(decoded.address).toBe(row.address)
    expect(decoded.args).toEqual([{ type: row.type, value: expect.closeTo(row.value, DIGITS) }])
    expect(hex(encodeOscBytes(decoded))).toBe(row.hex)
  })

  it.each(FIXTURES.filter((r) => r.reachable))('$name is encoded to the fixture bytes', ({ write, hex: expected }) => {
    expect(hex(encodeSoundcheckWriteMessage(buildSoundcheckWrite(write)[0]))).toBe(expected)
  })

  it.each(FIXTURES.filter((r) => !r.reachable))('$name is refused by the encoder until its desk run', ({ write }) => {
    const [message] = buildSoundcheckWrite(write)
    expect(() => encodeSoundcheckWriteMessage(message)).toThrow(OscError)
  })

  it('covers every kind, and flags as reachable exactly the launch set', () => {
    const reachable = new Set(FIXTURES.filter((r) => r.reachable).map((r) => r.write.kind))
    expect([...reachable].sort()).toEqual([...SOUNDCHECK_REACHABLE_KINDS].sort())
    expect(new Set(FIXTURES.map((r) => r.write.kind)).size).toBe(8)
  })

  it('leaves the read encoder refusing every one of them', () => {
    for (const { address, type, value } of FIXTURES) {
      expect(() => encodeOscMessage({ address, args: [{ type, value }] }), address).toThrow(OscError)
    }
  })
})

describe('building', () => {
  it('sends only the parameters the step names, for that band alone', () => {
    const write: SoundcheckWrite = { kind: 'eq-band', channel: 2, band: 3, set: { gainDb: -2, q: undefined, freqHz: 500 } }
    expect(buildSoundcheckWrite(write).map((m) => m.address)).toEqual(['/ch/02/eq/3/f', '/ch/02/eq/3/g'])
  })

  it('matches buildChannelEqWrite byte for byte on a whole band and a whole high pass', () => {
    const band = { type: 'HShv', freqHz: 8000, gainDb: 1.5, q: 1 } as const
    const hpf = { on: true, freqHz: 120, slope: 18 } as const
    expect(buildSoundcheckWrite({ kind: 'eq-band', channel: 4, band: 1, set: band })).toEqual(buildChannelEqWrite(4, { hpf: null, bands: [band] }))
    expect(buildSoundcheckWrite({ kind: 'hpf', channel: 4, set: hpf })).toEqual(buildChannelEqWrite(4, { hpf, bands: [] }))
  })

  it('switches a gate and a compressor after their settings', () => {
    const gate = { on: true, thresholdDb: -40, rangeDb: 20, attackMs: 5, holdMs: 50, releaseMs: 200 }
    const compressor = { on: true, thresholdDb: -20, ratio: '2.0', makeupDb: 2, attackMs: 10, holdMs: 10, releaseMs: 100 } as const
    expect(buildSoundcheckWrite({ kind: 'gate', channel: 1, set: gate }).map((m) => m.address.split('/').pop())).toEqual(['thr', 'range', 'attack', 'hold', 'release', 'on'])
    expect(buildSoundcheckWrite({ kind: 'compressor', channel: 1, set: compressor }).map((m) => m.address.split('/').pop())).toEqual(['thr', 'ratio', 'mgain', 'attack', 'hold', 'release', 'on'])
  })

  const BAD: Array<[string, unknown]> = [
    ['channel 0', { kind: 'eq-on', channel: 0, on: true }],
    ['channel 33', { kind: 'eq-on', channel: 33, on: true }],
    ['channel 1.5', { kind: 'fader', channel: 1.5, levelDb: 0 }],
    ['band 5', { kind: 'eq-band', channel: 1, band: 5, set: { gainDb: 0 } }],
    ['bus 17', { kind: 'fx-send', channel: 1, bus: 17, levelDb: 0 }],
    ['FX return 9', { kind: 'fx-return', fxReturn: 9, levelDb: 0 }],
    ['an empty change', { kind: 'gate', channel: 1, set: {} }],
    ['an empty band change', { kind: 'eq-band', channel: 1, band: 1, set: { gainDb: undefined } }],
    ['gain over the scale', { kind: 'eq-band', channel: 1, band: 1, set: { gainDb: 15.5 } }],
    ['gain that is not a number', { kind: 'eq-band', channel: 1, band: 1, set: { gainDb: Number.NaN } }],
    ['frequency off the scale', { kind: 'eq-band', channel: 1, band: 1, set: { freqHz: 19 } }],
    ['Q off the scale', { kind: 'eq-band', channel: 1, band: 1, set: { q: 11 } }],
    ['an unknown band type', { kind: 'eq-band', channel: 1, band: 1, set: { type: 'toString' } }],
    ['high pass off the scale', { kind: 'hpf', channel: 1, set: { freqHz: 401 } }],
    ['an unknown slope', { kind: 'hpf', channel: 1, set: { slope: 48 } }],
    ['an unknown ratio', { kind: 'compressor', channel: 1, set: { ratio: '6.0' } }],
    ['a fader at -oo', { kind: 'fader', channel: 1, levelDb: -Infinity }],
    ['a fader over the top', { kind: 'fader', channel: 1, levelDb: 10.5 }],
    ['a send at the very bottom', { kind: 'fx-send', channel: 1, bus: 1, levelDb: -90 }],
    ['an unknown kind', { kind: 'mute', channel: 1 }],
  ]
  it.each(BAD)('refuses %s', (_name, write) => {
    expect(() => buildSoundcheckWrite(write as SoundcheckWrite)).toThrow(OscError)
  })
})

describe('allowlist', () => {
  it('accepts channels 01 to 32, buses 01 to 16 and FX returns 01 to 08, and nothing beside them', () => {
    const accepted = (build: (n: number) => string, arg: OscArg): number[] =>
      Array.from({ length: 100 }, (_, n) => n).filter((n) => {
        try {
          assertWithinSoundcheckCeiling({ address: build(n), args: [arg] })
          return true
        } catch {
          return false
        }
      })
    const upTo = (n: number): number[] => Array.from({ length: n }, (_, k) => k + 1)
    expect(accepted((n) => `/ch/${pad(n)}/eq/on`, i(1))).toEqual(upTo(32))
    expect(accepted((n) => `/ch/01/mix/${pad(n)}/level`, f(0.5))).toEqual(upTo(16))
    expect(accepted((n) => `/fxrtn/${pad(n)}/mix/fader`, f(0.5))).toEqual(upTo(8))
    expect(accepted((n) => `/ch/01/eq/${n}/g`, f(0.5))).toEqual(upTo(4))
  })

  it.each(['/ch/1/eq/on', '/ch/001/eq/on', '/ch/01/eq/on/', '/ch/01/eq/on\n', ' /ch/01/eq/on', '/CH/01/eq/on', '/ch/01//eq/on', '/ch/01/eq/1', '/ch/01/eq/01/g', 'ch/01/eq/on', ''])(
    'refuses the misshapen address %j',
    (address) => {
      expect(() => encodeSoundcheckWriteMessage({ address, args: [i(1)] })).toThrow(OscError)
    },
  )

  const INT_MAX: Array<[string, number]> = [
    ['/ch/01/eq/on', 1],
    ['/ch/01/eq/1/type', Math.max(...Object.values(EQ_BAND_TYPE_ENUM))],
    ['/ch/01/preamp/hpon', 1],
    ['/ch/01/preamp/hpslope', Math.max(...Object.values(HPF_SLOPE_ENUM))],
    ['/ch/01/gate/on', 1],
    ['/ch/01/dyn/on', 1],
    ['/ch/01/dyn/ratio', RATIO_TOKENS.length - 1],
  ]
  it.each(INT_MAX)('%s takes one integer from 0 to %d', (address, max) => {
    const check = (...args: OscArg[]) => () => assertWithinSoundcheckCeiling({ address, args })
    for (const ok of [0, max]) expect(check(i(ok))).not.toThrow()
    for (const bad of [i(-1), i(max + 1), i(0.5), f(1), { type: 's', value: '1' } as const]) expect(check(bad)).toThrow(OscError)
    expect(check()).toThrow(OscError)
    expect(check(i(0), i(0))).toThrow(OscError)
  })

  const FLOATS = FIXTURES.filter((r) => r.type === 'f').map((r) => r.address)
  it.each([...new Set(FLOATS)])('%s takes one float from 0 to 1', (address) => {
    const check = (...args: OscArg[]) => () => assertWithinSoundcheckCeiling({ address, args })
    expect(check(f(1))).not.toThrow()
    for (const bad of [f(-0.01), f(1.01), f(Number.NaN), f(Infinity), i(1), { type: 'b', value: new Uint8Array(4) } as const]) expect(check(bad)).toThrow(OscError)
    expect(check()).toThrow(OscError)
    expect(check(f(0.5), f(0.5))).toThrow(OscError)
  })

  it('never writes -oo to a level, but allows the bottom of every other float', () => {
    for (const address of new Set(FLOATS)) {
      const isLevel = /mix/.test(address)
      for (const bottom of [0, 1e-60]) {
        const check = () => assertWithinSoundcheckCeiling({ address, args: [f(bottom)] })
        if (isLevel) expect(check, address).toThrow(OscError)
        else expect(check, address).not.toThrow()
      }
    }
  })
})

// ADR-0176 §5, family by family. Each is tried with both numeric argument types.
const NEVER_WRITABLE: Record<string, string[]> = {
  mutes: ['/ch/01/mix/on', '/fxrtn/01/mix/on', '/config/mute', '/config/mute/1', '/dca/1/on', '/dca/1/fader', '/ch/01/grp/mute', '/ch/01/grp/dca'],
  'pan and send switches': ['/ch/01/mix/pan', '/ch/01/mix/st', '/ch/01/mix/mono', '/ch/01/mix/mlevel', '/ch/01/mix/13/on', '/ch/01/mix/13/pan', '/ch/01/mix/13/type', '/fxrtn/01/mix/01/level'],
  'inputs and routing': ['/ch/01/preamp/trim', '/ch/01/preamp/invert', '/headamp/000/gain', '/headamp/000/phantom', '/ch/01/config/source', '/ch/01/config/name', '/config/routing/IN/1-8', '/outputs/main/01/src', '/ch/01/insert/on', '/ch/01/insert/sel', '/ch/01/delay/on'],
  'gate and compressor modes': ['/ch/01/gate/mode', '/ch/01/gate/keysrc', '/ch/01/gate/filter/on', ...['mode', 'det', 'env', 'pos', 'keysrc', 'mix', 'auto', 'filter/on', 'filter/f'].map((p) => `/ch/01/dyn/${p}`)],
  'knee until an amendment (§4)': ['/ch/01/dyn/knee'],
  'FX slots': ['/fx/1/type', '/fx/1/source/l', '/fx/1/source/r', '/fx/1/par/01'],
  'mix buses and mains': ['/bus/01/mix/fader', '/bus/01/eq/1/g', '/mtx/01/mix/fader', '/main/st/mix/fader', '/main/m/mix/fader', '/main/st/eq/1/g', '/auxin/01/mix/fader'],
  'the 12 deny prefixes': ['/save', '/load', '/copy', '/paste', '/delete', '/add', '/undo', '/scene', '/snapshot', '/cue', '/-action', '/-libs'].flatMap((p) => [p, `${p}/x`]),
  'console undo': ['/-action/undopt', '/-action/doundo'],
  'combined nodes': ['/ch/01/eq/1', '/ch/01/gate', '/ch/01/dyn', '/ch/01/mix', '/node', '/'],
}

describe('ADR-0176 §5: every never writable address is refused', () => {
  it.each(Object.entries(NEVER_WRITABLE))('%s', (_family, addresses) => {
    for (const address of addresses) {
      for (const arg of [i(0), i(1), f(0.5)]) {
        const message: OscMessage = { address, args: [arg] }
        expect(() => assertWithinSoundcheckCeiling(message), address).toThrow(OscError)
        expect(() => assertSoundcheckWriteMessage(message), address).toThrow(OscError)
        expect(() => encodeSoundcheckWriteMessage(message), address).toThrow(OscError)
      }
    }
  })

  it('refuses a writable address with no argument', () => {
    for (const { address } of FIXTURES) expect(() => encodeSoundcheckWriteMessage({ address, args: [] }), address).toThrow(OscError)
  })
})
