import { describe, it, expect } from 'vitest'
import * as fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { OscError } from './index.js'
import { isActiveSend } from './channel-sends.js'
import {
  SOUNDCHECK_STATIC_NODE_PATHS,
  buildChannelGroupPath,
  buildChannelInsertPath,
  buildDcaPath,
  buildFxParPath,
  buildFxReturnGroupPath,
  buildFxSourcePath,
  buildFxTypePath,
  buildMuteGroupsPath,
  effectiveMute,
  parseChannelInsertLine,
  parseDcaLine,
  parseFxParLine,
  parseFxSourceLine,
  parseFxTypeLine,
  parseGroupLine,
  parseMuteGroupsLine,
  parseSoundcheckChannel,
  parseSoundcheckFxSlots,
  soundcheckChannelNodePaths,
  soundcheckFxParSlots,
} from './soundcheck-read.js'
import type { DcaState, GroupMembership } from './soundcheck-read.js'

const capture = fs.readFileSync(fileURLToPath(new URL('./capture-2026-08-16.scn', import.meta.url)), 'utf8')
const captured = new Map(
  capture
    .split('\n')
    .filter((line) => line.startsWith('/'))
    .map((line) => [line.split(/\s/, 1)[0], line.trimEnd()]),
)

function line(path: string): string {
  const found = captured.get(path)
  if (found === undefined) throw new Error(`capture has no ${path}`)
  return found
}

function channelLines(channel: number, changes: Record<string, string | null> = {}): Map<string, string> {
  const lines = new Map(soundcheckChannelNodePaths(channel).map((path) => [path, line(path)]))
  for (const [path, text] of Object.entries(changes)) {
    if (text === null) lines.delete(path)
    else lines.set(path, text)
  }
  return lines
}

const MAX_CHANNEL_QUERIES = 45
const CHANNELS = Array.from({ length: 32 }, (_, i) => i + 1)

describe('soundcheck node paths', () => {
  it('lists the focused channel paths of plan 1.5 within the query budget', () => {
    const paths = soundcheckChannelNodePaths(5)
    expect(paths).toEqual([
      ...['config', 'mix', 'preamp', 'gate', 'dyn', 'eq', 'eq/1', 'eq/2', 'eq/3', 'eq/4', 'insert', 'grp'].map(
        (p) => `/ch/05/${p}`,
      ),
      ...Array.from({ length: 16 }, (_, i) => `/ch/05/mix/${String(i + 1).padStart(2, '0')}`),
      '/config/mute',
      ...Array.from({ length: 8 }, (_, i) => `/dca/${i + 1}`),
    ])
    expect(new Set(paths).size).toBe(paths.length)
    expect(paths.length).toBeLessThanOrEqual(MAX_CHANNEL_QUERIES)
  })

  it('names only nodes the desk answered in the capture', () => {
    for (const channel of CHANNELS) for (const path of soundcheckChannelNodePaths(channel)) expect(captured.has(path), path).toBe(true)
    for (const path of SOUNDCHECK_STATIC_NODE_PATHS) expect(captured.has(path), path).toBe(true)
  })

  it('reads eight FX types and four FX sources once per session', () => {
    expect(SOUNDCHECK_STATIC_NODE_PATHS).toEqual([
      '/fx/1', '/fx/2', '/fx/3', '/fx/4', '/fx/5', '/fx/6', '/fx/7', '/fx/8',
      '/fx/1/source', '/fx/2/source', '/fx/3/source', '/fx/4/source',
    ])
  })

  it('builds each path', () => {
    expect(buildChannelInsertPath(5)).toBe('/ch/05/insert')
    expect(buildChannelGroupPath(32)).toBe('/ch/32/grp')
    expect(buildFxReturnGroupPath(8)).toBe('/fxrtn/08/grp')
    expect(buildMuteGroupsPath()).toBe('/config/mute')
    expect(buildDcaPath(8)).toBe('/dca/8')
    expect(buildFxTypePath(8)).toBe('/fx/8')
    expect(buildFxSourcePath(4)).toBe('/fx/4/source')
    expect(buildFxParPath(8)).toBe('/fx/8/par')
  })

  it.each<[string, (n: number) => unknown, number]>([
    ['soundcheckChannelNodePaths', soundcheckChannelNodePaths, 33],
    ['buildChannelInsertPath', buildChannelInsertPath, 33],
    ['buildChannelGroupPath', buildChannelGroupPath, 33],
    ['buildFxReturnGroupPath', buildFxReturnGroupPath, 9],
    ['buildDcaPath', buildDcaPath, 9],
    ['buildFxTypePath', buildFxTypePath, 9],
    ['buildFxSourcePath', buildFxSourcePath, 5],
    ['buildFxParPath', buildFxParPath, 9],
  ])('%s refuses an index outside its range', (_name, build, tooHigh) => {
    for (const index of [0, -1, 1.5, NaN, tooHigh]) expect(() => build(index)).toThrow(OscError)
  })
})

describe('line parsers', () => {
  it('reads an insert line', () => {
    expect(parseChannelInsertLine(line('/ch/05/insert'))).toEqual({
      channel: 5, on: false, position: 'POST', selection: 'FX5R',
    })
    expect(parseChannelInsertLine('/ch/06/insert ON PRE FX1L')).toMatchObject({ on: true, position: 'PRE' })
  })

  it('reads group masks with the last digit as group 1', () => {
    expect(parseGroupLine(line('/ch/01/grp'))).toEqual({ kind: 'ch', index: 1, dcas: [1], muteGroups: [] })
    expect(parseGroupLine(line('/fxrtn/01/grp'))).toEqual({ kind: 'fxrtn', index: 1, dcas: [], muteGroups: [] })
    expect(parseGroupLine('/ch/09/grp %10001100 %100010')).toEqual({
      kind: 'ch', index: 9, dcas: [3, 4, 8], muteGroups: [2, 6],
    })
  })

  it('reads the active mute groups by position', () => {
    expect(parseMuteGroupsLine(line('/config/mute'))).toEqual({ active: [] })
    expect(parseMuteGroupsLine('/config/mute OFF ON OFF OFF OFF ON')).toEqual({ active: [2, 6] })
  })

  it('reads DCA lines', () => {
    expect(parseDcaLine(line('/dca/1'))).toEqual({ dca: 1, on: false, fader: 0 })
    expect(parseDcaLine(line('/dca/8'))).toEqual({ dca: 8, on: true, fader: -21.4 })
    expect(parseDcaLine('/dca/2 ON   -oo')).toEqual({ dca: 2, on: true, fader: -Infinity })
  })

  it('reads FX type, source and parameter lines', () => {
    expect(parseFxTypeLine(line('/fx/4'))).toEqual({ slot: 4, type: 'DLY' })
    expect(parseFxSourceLine(line('/fx/1/source'))).toEqual({ slot: 1, sources: ['MIX13', 'MIX13'], buses: [13] })
    expect(parseFxSourceLine('/fx/2/source MIX3 MIX4')?.buses).toEqual([3, 4])
    expect(parseFxSourceLine('/fx/2/source INS MIX17')).toEqual({ slot: 2, sources: ['INS', 'MIX17'], buses: [] })
    expect(parseFxParLine(line('/fx/1/par'))).toMatchObject({ slot: 1, par: expect.arrayContaining(['7k9']) })
  })

  it.each<[string, (l: string) => unknown, string[]]>([
    ['parseChannelInsertLine', parseChannelInsertLine, [
      '/ch/05/insert OFF POST', '/ch/33/insert OFF POST OFF', '/ch/00/insert OFF POST OFF', '/ch/05/insert X POST OFF', '/ch/05/insert OFF MID OFF',
    ]],
    ['parseGroupLine', parseGroupLine, [
      '/ch/01/grp %00000001', '/ch/01/grp %0000001 %000000', '/ch/01/grp %00000001 %0000000', '/ch/33/grp %00000001 %000000',
      '/fxrtn/09/grp %00000001 %000000', '/bus/01/grp %00000001 %000000', '/ch/01/grp %00000002 %000000',
    ]],
    ['parseMuteGroupsLine', parseMuteGroupsLine, [
      '/config/mute OFF OFF OFF OFF OFF', '/config/mute OFF OFF OFF OFF OFF OFF OFF', '/config/mute OFF OFF OFF OFF OFF 1', '/config/mono LR+M OFF',
    ]],
    ['parseDcaLine', parseDcaLine, ['/dca/1 OFF', '/dca/9 ON 0.0', '/dca/1 ON loud', '/dca/1 ON ...', '/dca/1/config "Vocals" 70 WH']],
    ['parseFxTypeLine', parseFxTypeLine, ['/fx/1', '/fx/9 VRM', '/fx/1/source MIX13 MIX13']],
    ['parseFxSourceLine', parseFxSourceLine, ['/fx/1/source MIX13', '/fx/5/source MIX13 MIX13', '/fx/1/source A B C', '/fx/1 VRM']],
    ['parseFxParLine', parseFxParLine, ['/fx/1/par', '/fx/1/par 1 2 3', '/fx/9/par 1', `/fx/9/par ${Array(64).fill('0').join(' ')}`, '/fx/1 VRM']],
  ])('%s returns null for a line it cannot read', (_name, parse, lines) => {
    for (const bad of ['', ...lines]) expect(parse(bad), bad).toBeNull()
  })
})

describe('effectiveMute', () => {
  const open = { on: true, fader: -5 }
  const grp: GroupMembership = { kind: 'ch', index: 1, dcas: [3, 4], muteGroups: [2] }
  const noGroups = { active: [] }
  const dcas: DcaState[] = CHANNELS.slice(0, 8).map((dca) => ({ dca, on: true, fader: 0 }))
  const withDca = (change: DcaState) => dcas.map((d) => (d.dca === change.dca ? change : d))

  it('is open when nothing silences the strip', () => {
    expect(effectiveMute(open, grp, noGroups, dcas, 1)).toEqual({ muted: false })
  })

  it('ignores groups the strip does not belong to', () => {
    const other = withDca({ dca: 1, on: false, fader: -Infinity })
    expect(effectiveMute(open, grp, { active: [1, 3] }, other, 1)).toEqual({ muted: false })
  })

  it('names each reason', () => {
    expect(effectiveMute({ on: false, fader: -5 }, grp, noGroups, dcas, 1)).toEqual({ muted: true, reason: 'strip-off' })
    expect(effectiveMute({ on: true, fader: -Infinity }, grp, noGroups, dcas, 1)).toEqual({ muted: true, reason: 'fader-down' })
    expect(effectiveMute(open, grp, noGroups, dcas, 0)).toEqual({ muted: true, reason: 'source-off' })
    expect(effectiveMute(open, grp, noGroups, dcas, null)).toEqual({ muted: true, reason: 'source-unreadable' })
    expect(effectiveMute(open, grp, { active: [2, 5] }, dcas, 1)).toEqual({ muted: true, reason: 'mute-group', groups: [2] })
    expect(effectiveMute(open, grp, noGroups, withDca({ dca: 4, on: false, fader: 0 }), 1)).toEqual({
      muted: true, reason: 'dca-off', groups: [4],
    })
    expect(effectiveMute(open, grp, noGroups, withDca({ dca: 3, on: true, fader: -Infinity }), 1)).toEqual({
      muted: true, reason: 'dca-down', groups: [3],
    })
  })

  it('never calls a strip open when one of its DCAs was not read', () => {
    expect(effectiveMute(open, grp, noGroups, dcas.slice(0, 3), 1)).toEqual({
      muted: true, reason: 'dca-unreadable', groups: [4],
    })
  })

  it('skips the source check for an FX return', () => {
    const fxGrp: GroupMembership = { kind: 'fxrtn', index: 1, dcas: [], muteGroups: [] }
    expect(effectiveMute(open, fxGrp, noGroups, dcas, 'none')).toEqual({ muted: false })
  })
})

describe('parseSoundcheckChannel', () => {
  it('parses every channel of the capture', () => {
    for (const channel of CHANNELS) {
      const read = parseSoundcheckChannel(channel, channelLines(channel))
      expect(read.strip.index).toBe(channel)
      expect(read.sends.map((s) => s.bus)).toEqual(CHANNELS.slice(0, 16))
      expect(read.dcas).toHaveLength(8)
    }
  })

  it('returns the values of channel 1', () => {
    const lines = channelLines(1)
    const read = parseSoundcheckChannel(1, lines)
    expect(read.strip).toMatchObject({
      source: 1,
      on: false,
      fader: -Infinity,
      preamp: { hpf: { on: true, slope: 24, freq: 178 } },
      gate: { mode: 'GATE', thr: -80, range: 60 },
      dynamics: { mode: 'COMP', thr: -23, ratio: 5 },
    })
    expect(read.strip.eq).toEqual({
      on: true,
      bands: [
        { type: 'PEQ', freq: '328.1', gain: -6.25, q: 2 },
        { type: 'PEQ', freq: '1k09', gain: -8.25, q: 2 },
        { type: 'PEQ', freq: '2k43', gain: -9.5, q: 2 },
        { type: 'PEQ', freq: '10k74', gain: -6.25, q: 2.9 },
      ],
    })
    expect(read.group.dcas).toEqual([1])
    expect(read.mute).toEqual({ muted: true, reason: 'strip-off' })
    expect(read.lines).toEqual(lines)
  })

  it('derives the mute from the DCA when the strip itself is open', () => {
    const read = parseSoundcheckChannel(1, channelLines(1, { '/ch/01/mix': '/ch/01/mix ON  -5.0 ON +0 OFF   -oo' }))
    expect(read.mute).toEqual({ muted: true, reason: 'dca-off', groups: [1] })
  })

  it.each(soundcheckChannelNodePaths(1))('refuses a missing or unreadable %s, naming the path', (path) => {
    for (const bad of [null, path, `${path} ??`]) {
      const attempt = () => parseSoundcheckChannel(1, channelLines(1, { [path]: bad }))
      expect(attempt).toThrow(OscError)
      expect(attempt).toThrow(`"${path}"`)
    }
  })

  it('refuses a line that belongs to another path and a number that does not parse', () => {
    const swaps: Array<[string, string]> = [
      ['/ch/01/mix', line('/ch/02/mix')],
      ['/ch/01/eq/1', line('/ch/01/eq/2')],
      ['/ch/01/mix/01', line('/ch/01/mix/02')],
      ['/ch/01/mix/01', '/ch/01/mix/01 ON ... +0 PRE 0'],
      ['/ch/01/mix', '/ch/01/mix ON ... ON +0 OFF   -oo'],
      ['/ch/01/eq/1', '/ch/01/eq/1 PEQ 328.1 ... 2.0'],
      ['/dca/1', line('/dca/2')],
    ]
    for (const [path, text] of swaps) {
      expect(() => parseSoundcheckChannel(1, channelLines(1, { [path]: text })), text).toThrow(`"${path}"`)
    }
  })
})

describe('parseSoundcheckChannel on a line that is cut short or damaged', () => {
  it.each([
    ['/ch/05/config', '/ch/05/config "MC"'],
    ['/ch/05/config', '/ch/05/config "MC" 1 WH'],
    ['/ch/05/mix', '/ch/05/mix ON  -5.0 ON +0'],
    ['/ch/05/preamp', '/ch/05/preamp +0.0 OFF ON 24 1x'],
    ['/ch/05/gate', '/ch/05/gate ON GATE -80.0 60.0 10 50.2 258'],
    ['/ch/05/dyn', '/ch/05/dyn ON COMP PEAK LOG -21.5 4.0 1 1'],
    ['/ch/05/eq', '/ch/05/eq ONxyz'],
    ['/ch/05/eq/1', '/ch/05/eq/1 PEQ junk -7.50 2.5'],
    ['/ch/05/eq/1', '/ch/05/eq/1 PEQ 328.1 -7.5.0 2.5'],
    ['/ch/05/mix/01', '/ch/05/mix/01 ON  -4.0'],
    ['/ch/05/mix/02', '/ch/05/mix/02 ON -4.'],
    ['/ch/05/mix', '/ch/05/mix\nON -5.0 ON +0 OFF -oo'],
    ['/ch/05/eq', '/ch/05/eq ON\n/ch/05/mix ON +10.0 ON +0 OFF -oo'],
  ])('refuses %s read as %j', (path, text) => {
    expect(() => parseSoundcheckChannel(5, channelLines(5, { [path]: text }))).toThrow(`"${path}"`)
  })

  it('reports a source slot it cannot read as a mute, not as an open channel', () => {
    const lines = channelLines(8, {
      '/ch/08/config': '/ch/08/config "MC" 1 WH ??',
      '/ch/08/mix': '/ch/08/mix ON  -5.0 ON +0 OFF   -oo',
    })
    expect(parseSoundcheckChannel(8, lines).mute).toEqual({ muted: true, reason: 'source-unreadable' })
  })
})

describe('FX slots', () => {
  const staticLines = () => new Map(SOUNDCHECK_STATIC_NODE_PATHS.map((path) => [path, line(path)]))

  it('parses the eight slots, with par only where it was read', () => {
    const lines = staticLines().set('/fx/3/par', line('/fx/3/par'))
    const slots = parseSoundcheckFxSlots(lines, [3])
    expect(slots.map((s) => s.type)).toEqual(['VRM', 'PLAT', 'PLAT', 'DLY', 'GEQ2', 'GEQ2', 'GEQ2', 'ENH'])
    expect(slots.map((s) => s.buses)).toEqual([[13], [14], [15], [16], [], [], [], []])
    expect(slots.map((s) => s.par?.length ?? null)).toEqual([null, null, 64, null, null, null, null, null])
  })

  it('refuses a missing or unreadable line, naming the path', () => {
    for (const path of SOUNDCHECK_STATIC_NODE_PATHS) {
      const missing = staticLines()
      missing.delete(path)
      expect(() => parseSoundcheckFxSlots(missing, [])).toThrow(`"${path}"`)
      expect(() => parseSoundcheckFxSlots(staticLines().set(path, path), [])).toThrow(`"${path}"`)
    }
    expect(() => parseSoundcheckFxSlots(staticLines(), [2])).toThrow('"/fx/2/par"')
  })

  it('picks the slots the channel feeds or has inserted', () => {
    const slots = parseSoundcheckFxSlots(staticLines(), [])
    const ch1 = parseSoundcheckChannel(1, channelLines(1))
    expect(ch1.sends.filter(isActiveSend).map((s) => s.bus)).toEqual(expect.arrayContaining([15, 16]))
    expect(soundcheckFxParSlots(ch1, slots)).toEqual([3, 4])

    const inserted = parseSoundcheckChannel(1, channelLines(1, { '/ch/01/insert': '/ch/01/insert ON POST FX5R' }))
    expect(soundcheckFxParSlots(inserted, slots)).toEqual([3, 4, 5])
    const aux = parseSoundcheckChannel(1, channelLines(1, { '/ch/01/insert': '/ch/01/insert ON POST AUX5' }))
    expect(soundcheckFxParSlots(aux, slots)).toEqual([3, 4])
    const bypassed = parseSoundcheckChannel(1, channelLines(1, { '/ch/01/insert': '/ch/01/insert OFF POST FX5R' }))
    expect(soundcheckFxParSlots(bypassed, slots)).toEqual([3, 4])
  })
})
