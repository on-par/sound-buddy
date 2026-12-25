import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import * as pkg from './index.js'
import {
  RATIO_TOKENS,
  SOUNDCHECK_GRIDS,
  gridIndex,
  gridValue,
  isInGridRange,
  levelDbToOsc,
  ratioTokenToIndex,
} from './soundcheck-scaling.js'
import type { ConsoleGrid } from './soundcheck-scaling.js'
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

const DIGITS = 9
const GRIDS = Object.entries(SOUNDCHECK_GRIDS) as Array<[string, ConsoleGrid]>
const capture = readFileSync(new URL('./capture-2026-08-16.scn', import.meta.url), 'utf8').split('\n')

/** Every token at `position` on the lines of one node, from the real desk capture. */
function captured(node: RegExp, position: number): string[] {
  return [...new Set(capture.filter((l) => node.test(l)).map((l) => l.split(/\s+/)[position]))]
}

describe('every grid position survives the round trip', () => {
  it.each(GRIDS)('%s', (_name, g) => {
    for (let k = 0; k <= g.last; k++) {
      const value = gridValue(g, k)
      expect(gridIndex(g, value)).toBe(k)
      expect(g.toOsc(value)).toBeCloseTo(k / g.last, DIGITS)
    }
  })
})

describe('inverse scalings against the forward functions in scaling.ts', () => {
  const POINTS = [0.01, 0.0625, 0.1, 0.25, 0.3, 0.5, 0.75, 1]
  it.each([
    ['eqFreqHz', oscToEqFreqHz],
    ['eqGainDb', oscToEqGainDb],
    ['eqQ', oscToEqQ],
    ['hpfHz', oscToHpfHz],
    ['gateThresholdDb', oscToGateThresholdDb],
    ['gateRangeDb', oscToGateRangeDb],
    ['compressorThresholdDb', oscToDynamicsThresholdDb],
    ['faderDb', oscToLevelDb],
    ['sendLevelDb', oscToLevelDb],
  ] as const)('%s', (name, forward) => {
    for (const f of POINTS) expect(SOUNDCHECK_GRIDS[name].toOsc(forward(f))).toBeCloseTo(f, DIGITS)
  })

  it('clamps out of range and unreadable values to the ends', () => {
    const { gateThresholdDb, gateHoldMs } = SOUNDCHECK_GRIDS
    expect([-200, 5, Number.NaN].map(gateThresholdDb.toOsc)).toEqual([0, 1, 0])
    expect([0, -1, 1e9].map(gateHoldMs.toOsc)).toEqual([0, 0, 1])
  })

  it('maps the bottom of the fader travel to 0 and anything over the top to 1', () => {
    expect([-Infinity, -120, -90, Number.NaN].map(levelDbToOsc)).toEqual([0, 0, 0, 0])
    expect(levelDbToOsc(10)).toBe(1)
    expect(levelDbToOsc(20)).toBe(1)
    expect(levelDbToOsc(0)).toBeCloseTo(0.75, DIGITS)
  })
})

describe('grids agree with the captured desk', () => {
  const LAST_DIGIT = 0.1
  it.each([
    ['gate threshold', SOUNDCHECK_GRIDS.gateThresholdDb, /^\/ch\/\d\d\/gate /, 3, LAST_DIGIT / 2],
    ['gate range', SOUNDCHECK_GRIDS.gateRangeDb, /^\/ch\/\d\d\/gate /, 4, LAST_DIGIT / 2],
    ['gate attack', SOUNDCHECK_GRIDS.gateAttackMs, /^\/ch\/\d\d\/gate /, 5, LAST_DIGIT],
    ['gate hold', SOUNDCHECK_GRIDS.gateHoldMs, /^\/ch\/\d\d\/gate /, 6, LAST_DIGIT],
    ['gate release', SOUNDCHECK_GRIDS.gateReleaseMs, /^\/ch\/\d\d\/gate /, 7, 1],
    ['compressor threshold', SOUNDCHECK_GRIDS.compressorThresholdDb, /^\/ch\/\d\d\/dyn /, 5, LAST_DIGIT / 2],
    ['compressor makeup', SOUNDCHECK_GRIDS.compressorMakeupDb, /^\/ch\/\d\d\/dyn /, 8, LAST_DIGIT / 2],
    ['compressor attack', SOUNDCHECK_GRIDS.compressorAttackMs, /^\/ch\/\d\d\/dyn /, 9, LAST_DIGIT],
    ['compressor hold', SOUNDCHECK_GRIDS.compressorHoldMs, /^\/ch\/\d\d\/dyn /, 10, LAST_DIGIT],
    ['compressor release', SOUNDCHECK_GRIDS.compressorReleaseMs, /^\/ch\/\d\d\/dyn /, 11, 1],
    ['fader', SOUNDCHECK_GRIDS.faderDb, /^\/ch\/\d\d\/mix /, 2, LAST_DIGIT],
    ['send level', SOUNDCHECK_GRIDS.sendLevelDb, /^\/ch\/\d\d\/mix\/\d\d /, 2, LAST_DIGIT],
  ] as const)('%s', (_name, g, node, position, tolerance) => {
    const tokens = captured(node, position).filter((t) => t !== '-oo')
    expect(tokens.length).toBeGreaterThan(0)
    for (const token of tokens) {
      const shown = Number(token)
      expect(Math.abs(gridValue(g, gridIndex(g, shown)) - shown), token).toBeLessThanOrEqual(tolerance)
    }
  })

  it('knows every captured compressor ratio', () => {
    for (const token of captured(/^\/ch\/\d\d\/dyn /, 6)) expect(ratioTokenToIndex(token), token).not.toBeNull()
  })
})

describe('RATIO_TOKENS (ADR-0163 §3)', () => {
  it('lists the twelve ratios in rising order', () => {
    const ratios = RATIO_TOKENS.map(Number)
    expect(ratios).toHaveLength(12)
    expect(ratios).toEqual([...ratios].sort((a, b) => a - b))
  })

  it('finds a token however many decimals the desk prints, and nothing else', () => {
    expect(RATIO_TOKENS.map(ratioTokenToIndex)).toEqual(RATIO_TOKENS.map((_, i) => i))
    expect(ratioTokenToIndex('10.0')).toBe(9)
    for (const token of ['6.0', '', 'COMP']) expect(ratioTokenToIndex(token)).toBeNull()
  })
})

describe('isInGridRange', () => {
  it('accepts the ends in either direction and refuses what lies outside', () => {
    const { eqQ, faderDb } = SOUNDCHECK_GRIDS
    expect([0.3, 10].every((q) => isInGridRange(eqQ, q))).toBe(true)
    expect([0.29, 10.1, Number.NaN].some((q) => isInGridRange(eqQ, q))).toBe(false)
    expect(isInGridRange(faderDb, 10)).toBe(true)
    expect([-Infinity, Infinity, 10.1].some((db) => isInGridRange(faderDb, db))).toBe(false)
  })
})

describe('package surface', () => {
  it('keeps the grids and inverses out of the index', () => {
    for (const name of ['SOUNDCHECK_GRIDS', 'levelDbToOsc', 'gridIndex', 'gridValue', 'ratioTokenToIndex', 'isInGridRange']) {
      expect(pkg).not.toHaveProperty(name)
    }
  })
})
