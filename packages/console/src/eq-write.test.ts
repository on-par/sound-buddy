import { describe, it, expect } from 'vitest'
import { OscError, decodeOscMessage, encodeOscMessage } from './index.js'
import * as pkg from './index.js'
import { oscToEqFreqHz, oscToEqGainDb, oscToEqQ, oscToHpfHz } from './scaling.js'
import {
  assertEqWriteMessage,
  buildChannelEqWrite,
  encodeEqWriteMessage,
  eqFreqHzToOsc,
  eqGainDbToOsc,
  eqQToOsc,
  hpfHzToOsc,
  EQ_BAND_TYPE_ENUM,
  HPF_SLOPE_ENUM,
  EQ_WRITE_BAND_COUNT,
} from './eq-write.js'

const EPS = 1e-6

describe('inverse scalings round-trip with the forward functions', () => {
  it.each([20, 100, 632.5, 3150, 20000])('EQ freq %d Hz', (hz) => {
    expect(Math.abs(oscToEqFreqHz(eqFreqHzToOsc(hz)) - hz) / hz).toBeLessThan(EPS)
  })
  it.each([-15, -6, 0, 3, 15])('EQ gain %d dB', (db) => {
    expect(Math.abs(oscToEqGainDb(eqGainDbToOsc(db)) - db)).toBeLessThan(EPS)
  })
  it.each([0.3, 0.7, 2, 4, 10])('EQ Q %d', (q) => {
    expect(Math.abs(oscToEqQ(eqQToOsc(q)) - q) / q).toBeLessThan(EPS)
  })
  it.each([20, 89.4, 150, 400])('HPF %d Hz', (hz) => {
    expect(Math.abs(oscToHpfHz(hpfHzToOsc(hz)) - hz) / hz).toBeLessThan(EPS)
  })

  it('maps the range ends to 0 and 1', () => {
    expect(eqFreqHzToOsc(20)).toBeCloseTo(0, 9)
    expect(eqFreqHzToOsc(20000)).toBeCloseTo(1, 9)
    expect(eqGainDbToOsc(0)).toBeCloseTo(0.5, 9)
    expect(eqQToOsc(10)).toBeCloseTo(0, 9)
    expect(eqQToOsc(0.3)).toBeCloseTo(1, 9)
    expect(hpfHzToOsc(400)).toBeCloseTo(1, 9)
  })

  it('clamps out-of-range and non-finite inputs into [0, 1]', () => {
    expect(eqFreqHzToOsc(5)).toBe(0)
    expect(eqFreqHzToOsc(40000)).toBe(1)
    expect(eqFreqHzToOsc(0)).toBe(0)
    expect(eqGainDbToOsc(-40)).toBe(0)
    expect(eqGainDbToOsc(40)).toBe(1)
    expect(eqQToOsc(50)).toBe(0)
    expect(eqQToOsc(0.01)).toBe(1)
    expect(eqQToOsc(0)).toBe(1)
    expect(hpfHzToOsc(1)).toBe(0)
    expect(hpfHzToOsc(1000)).toBe(1)
    expect(eqGainDbToOsc(Number.NaN)).toBe(0)
  })
})

describe('enum tables match the X32/M32 OSC protocol and the /node tokens parseChannelStrips sees', () => {
  it('band types: LCut, LShv, PEQ, VEQ, HShv, HCut = 0..5', () => {
    expect(EQ_BAND_TYPE_ENUM).toEqual({ LCut: 0, LShv: 1, PEQ: 2, VEQ: 3, HShv: 4, HCut: 5 })
  })
  it('HPF slopes 12/18/24 dB/oct = 0/1/2', () => {
    expect(HPF_SLOPE_ENUM).toEqual({ 12: 0, 18: 1, 24: 2 })
  })
})

const f = (value: number) => ({ type: 'f' as const, value })
const i = (value: number) => ({ type: 'i' as const, value })

describe('assertEqWriteMessage — allowlist', () => {
  it.each([
    ['/ch/01/eq/1/type', i(2)],
    ['/ch/32/eq/4/type', i(5)],
    ['/ch/07/eq/2/f', f(0.5)],
    ['/ch/07/eq/3/g', f(0)],
    ['/ch/07/eq/4/q', f(1)],
    ['/ch/12/eq/on', i(1)],
    ['/ch/12/preamp/hpon', i(0)],
    ['/ch/12/preamp/hpf', f(0.25)],
    ['/ch/12/preamp/hpslope', i(2)],
  ])('accepts %s', (address, arg) => {
    expect(() => assertEqWriteMessage({ address, args: [arg] })).not.toThrow()
  })

  it.each([
    '/ch/00/eq/1/g',
    '/ch/33/eq/1/g',
    '/ch/1/eq/1/g',
    '/ch/00/eq/on',
    '/ch/33/eq/on',
    '/ch/00/preamp/hpf',
    '/ch/33/preamp/hpon',
    '/ch/01/eq/0/g',
    '/ch/01/eq/5/g',
    '/ch/01/eq/1/gain',
    '/ch/01/mix/fader',
    '/ch/01/mix/on',
    '/ch/01/preamp/trim',
    '/ch/01/preamp/invert',
    '/bus/01/eq/1/g',
    '/main/st/eq/1/g',
    '/ch/01/eq/1',
    '/ch/01/eq/1/g/extra',
    '/save',
    '/-action/undopt',
    '/node',
  ])('refuses %s with an actionable message', (address) => {
    expect(() => assertEqWriteMessage({ address, args: [f(0.5)] })).toThrow(OscError)
    expect(() => assertEqWriteMessage({ address, args: [f(0.5)] })).toThrow(/only channel EQ and high-pass/)
  })

  it('refuses zero or several arguments', () => {
    expect(() => assertEqWriteMessage({ address: '/ch/01/eq/1/g', args: [] })).toThrow(/exactly one argument/)
    expect(() => assertEqWriteMessage({ address: '/ch/01/eq/1/g', args: [f(0.5), f(0.5)] })).toThrow(/exactly one argument/)
  })

  it('refuses the wrong OSC type', () => {
    expect(() => assertEqWriteMessage({ address: '/ch/01/eq/1/g', args: [i(0)] })).toThrow(/float/)
    expect(() => assertEqWriteMessage({ address: '/ch/01/eq/1/type', args: [f(2)] })).toThrow(/integer/)
    expect(() => assertEqWriteMessage({ address: '/ch/01/eq/1/g', args: [{ type: 's', value: '0.5' }] })).toThrow(OscError)
  })

  it('refuses floats outside [0, 1] or non-finite', () => {
    expect(() => assertEqWriteMessage({ address: '/ch/01/eq/1/f', args: [f(1.01)] })).toThrow(/between 0 and 1/)
    expect(() => assertEqWriteMessage({ address: '/ch/01/eq/1/f', args: [f(-0.01)] })).toThrow(/between 0 and 1/)
    expect(() => assertEqWriteMessage({ address: '/ch/01/preamp/hpf', args: [f(Number.NaN)] })).toThrow(/between 0 and 1/)
  })

  it('refuses enum ints outside their range', () => {
    expect(() => assertEqWriteMessage({ address: '/ch/01/eq/1/type', args: [i(6)] })).toThrow(/0 to 5/)
    expect(() => assertEqWriteMessage({ address: '/ch/01/eq/1/type', args: [i(-1)] })).toThrow(/0 to 5/)
    expect(() => assertEqWriteMessage({ address: '/ch/01/eq/on', args: [i(2)] })).toThrow(/0 to 1/)
    expect(() => assertEqWriteMessage({ address: '/ch/01/preamp/hpon', args: [i(2)] })).toThrow(/0 to 1/)
    expect(() => assertEqWriteMessage({ address: '/ch/01/preamp/hpslope', args: [i(3)] })).toThrow(/0 to 2/)
    expect(() => assertEqWriteMessage({ address: '/ch/01/preamp/hpslope', args: [i(1.5)] })).toThrow(/0 to 2/)
  })
})

describe('encodeEqWriteMessage', () => {
  it('encodes an allowlisted write that the read-only encoder refuses', () => {
    const message = { address: '/ch/03/eq/2/g', args: [f(0.4)] }
    expect(() => encodeOscMessage(message)).toThrow(/read-only allowlist/)
    const decoded = decodeOscMessage(encodeEqWriteMessage(message))
    expect(decoded.address).toBe('/ch/03/eq/2/g')
    expect(decoded.typeTags).toBe(',f')
    expect(decoded.args[0].value as number).toBeCloseTo(0.4, 6)
  })

  it('refuses anything off the write allowlist before encoding', () => {
    expect(() => encodeEqWriteMessage({ address: '/ch/03/mix/fader', args: [f(0.75)] })).toThrow(OscError)
  })

  it('is exported from the package index, and the unguarded encoder is not', () => {
    expect(pkg.encodeEqWriteMessage).toBe(encodeEqWriteMessage)
    expect(pkg.assertEqWriteMessage).toBe(assertEqWriteMessage)
    expect(Object.keys(pkg).filter((k) => /unguarded|raw/i.test(k))).toEqual([])
  })
})

describe('buildChannelEqWrite', () => {
  it('writes HPF on/freq/slope, every band type/f/g/q, and EQ on, all allowlisted', () => {
    const messages = buildChannelEqWrite(5, {
      on: true,
      hpf: { on: true, freqHz: 100, slope: 18 },
      bands: [
        { type: 'PEQ', freqHz: 3150, gainDb: -3, q: 2 },
        { type: 'HShv', freqHz: 10000, gainDb: 1.5, q: 0.7 },
      ],
    })
    expect(messages.map((m) => m.address)).toEqual([
      '/ch/05/preamp/hpf',
      '/ch/05/preamp/hpslope',
      '/ch/05/preamp/hpon',
      '/ch/05/eq/1/type',
      '/ch/05/eq/1/f',
      '/ch/05/eq/1/g',
      '/ch/05/eq/1/q',
      '/ch/05/eq/2/type',
      '/ch/05/eq/2/f',
      '/ch/05/eq/2/g',
      '/ch/05/eq/2/q',
      '/ch/05/eq/on',
    ])
    for (const m of messages) expect(() => assertEqWriteMessage(m)).not.toThrow()
    expect(messages[0].args[0].value as number).toBeCloseTo(hpfHzToOsc(100), 9)
    expect(messages[1].args[0]).toEqual(i(1))
    expect(messages[2].args[0]).toEqual(i(1))
    expect(messages[3].args[0]).toEqual(i(2))
    expect(messages[5].args[0].value as number).toBeCloseTo(eqGainDbToOsc(-3), 9)
    expect(messages[7].args[0]).toEqual(i(4))
    expect(messages[11].args[0]).toEqual(i(1))
  })

  it('leaves the HPF and EQ on state alone when they are not given, and can turn things off', () => {
    expect(buildChannelEqWrite(1, { hpf: null, bands: [] })).toEqual([])
    const off = buildChannelEqWrite(32, { on: false, hpf: { on: false, freqHz: 20, slope: 12 }, bands: [] })
    expect(off.map((m) => [m.address, m.args[0].value])).toEqual([
      ['/ch/32/preamp/hpf', 0],
      ['/ch/32/preamp/hpslope', 0],
      ['/ch/32/preamp/hpon', 0],
      ['/ch/32/eq/on', 0],
    ])
  })

  it('refuses a channel outside 1..32, more than four bands, an unknown type or slope', () => {
    expect(() => buildChannelEqWrite(0, { hpf: null, bands: [] })).toThrow(/channel 1 to 32/)
    expect(() => buildChannelEqWrite(33, { hpf: null, bands: [] })).toThrow(/channel 1 to 32/)
    expect(() => buildChannelEqWrite(1.5, { hpf: null, bands: [] })).toThrow(/channel 1 to 32/)
    const band = { type: 'PEQ' as const, freqHz: 1000, gainDb: 0, q: 1 }
    expect(() => buildChannelEqWrite(1, { hpf: null, bands: Array(EQ_WRITE_BAND_COUNT + 1).fill(band) })).toThrow(/at most 4/)
    expect(() =>
      buildChannelEqWrite(1, { hpf: null, bands: [{ ...band, type: 'XYZ' as never }] }),
    ).toThrow(/band type/)
    expect(() =>
      buildChannelEqWrite(1, { hpf: { on: true, freqHz: 100, slope: 6 as never }, bands: [] }),
    ).toThrow(/slope/)
  })

  it('every built message encodes through the write encoder', () => {
    const messages = buildChannelEqWrite(9, {
      on: true,
      hpf: { on: true, freqHz: 400, slope: 24 },
      bands: [{ type: 'LCut', freqHz: 20000, gainDb: 15, q: 0.3 }],
    })
    for (const m of messages) expect(encodeEqWriteMessage(m).length % 4).toBe(0)
  })
})
