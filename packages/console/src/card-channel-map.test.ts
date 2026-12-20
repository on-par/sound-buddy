import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import {
  CARD_CHANNEL_COUNT,
  CARD_CHANNEL_MAP_NODE_PATHS,
  CARD_CHANNEL_MAP_OPTIONAL_NODE_PATHS,
  decodeOutputSource,
  pairCardChannelLabel,
  resolveCardChannelMap,
  type CardChannelSource,
} from './card-channel-map.js'

const fixture = readFileSync(new URL('./capture-2026-08-16.scn', import.meta.url), 'utf8')

function pad(n: number): string {
  return String(n).padStart(2, '0')
}

function strips(count: number, name: (n: number) => string = (n) => `Strip ${n}`): string[] {
  return Array.from({ length: count }, (_, i) => `/ch/${pad(i + 1)}/config "${name(i + 1)}" 1 RD ${i + 1}`)
}

function seq(from: number, to: number): number[] {
  return Array.from({ length: to - from + 1 }, (_, i) => from + i)
}

// The owner's rig (issue #1942): every input on a user-in slot, every card
// output on a user-out slot; user-out 1-30 carry local inputs 1-30 and user-out
// 31/32 carry console Outputs 1/2, which /outputs/main assigns Main L/R.
function ownerScene(): string {
  return [
    '/config/routing REC',
    '/config/routing/IN UIN1-8 UIN9-16 UIN17-24 UIN25-32 AUX1-4',
    '/config/routing/CARD UOUT1-8 UOUT9-16 UOUT17-24 UOUT25-32',
    `/config/userrout/in ${seq(1, 32).join(' ')}`,
    `/config/userrout/out ${[...seq(1, 30), 169, 170, ...Array(16).fill(0)].join(' ')}`,
    '/outputs/main/01 1 POST OFF',
    '/outputs/main/02 2 POST OFF',
    ...strips(32),
  ].join('\n')
}

function byCard(map: CardChannelSource[], card: number): CardChannelSource {
  const entry = map.find((e) => e.cardChannel === card)
  if (!entry) throw new Error(`no entry for card ${card}`)
  return entry
}

describe('resolveCardChannelMap', () => {
  it('returns one entry per card channel, in order', () => {
    const map = resolveCardChannelMap('')
    expect(map).toHaveLength(CARD_CHANNEL_COUNT)
    expect(map.map((e) => e.cardChannel)).toEqual(seq(1, CARD_CHANNEL_COUNT))
  })

  it("resolves the owner's layout: card 1-30 = strips 1-30, card 31/32 = Main L/R", () => {
    const map = resolveCardChannelMap(ownerScene())
    for (const n of seq(1, 30)) {
      expect(byCard(map, n)).toEqual({ cardChannel: n, label: `Strip ${n}`, kind: 'channel', stripIndex: n, resolution: 'routed' })
    }
    expect(byCard(map, 31)).toEqual({ cardChannel: 31, label: 'Main L', kind: 'main-l', resolution: 'routed' })
    expect(byCard(map, 32)).toEqual({ cardChannel: 32, label: 'Main R', kind: 'main-r', resolution: 'routed' })
  })

  it('reads per-slot /config/userrout lines as well as the whole-node form', () => {
    const scene = [
      '/config/routing/IN UIN1-8 AN9-16 AN17-24 AN25-32 AUX1-4',
      '/config/routing/CARD UOUT1-8 OUT1-8 OUT9-16 OUT9-16',
      '/config/userrout/in/01 5',
      '/config/userrout/out/01 5',
      ...strips(8),
    ].join('\n')
    expect(byCard(resolveCardChannelMap(scene), 1)).toMatchObject({ kind: 'channel', stripIndex: 1, resolution: 'routed' })
  })

  it('resolves the real M32R capture: user-in and card blocks match strips, unread user-out falls back', () => {
    const map = resolveCardChannelMap(fixture)
    // Card 1-8 = UIN9-16, the same block channel inputs 1-8 read.
    expect(byCard(map, 2)).toEqual({ cardChannel: 2, label: 'Vox 1', kind: 'channel', stripIndex: 2, resolution: 'routed' })
    // A blank strip name labels as "Ch N".
    expect(byCard(map, 1)).toMatchObject({ label: 'Ch 1', stripIndex: 1, resolution: 'routed' })
    // Card 9-16 = UIN1-8, which channel inputs 9-16 read.
    expect(byCard(map, 9)).toMatchObject({ stripIndex: 9, resolution: 'routed' })
    // Card 17-24 = CARD17-24, the block channel inputs 17-24 read.
    expect(byCard(map, 24)).toMatchObject({ stripIndex: 24, resolution: 'routed' })
    // Card 25-32 = UOUT25-32; a .scn capture holds no /config/userrout, so it is assumed.
    expect(byCard(map, 29)).toEqual({ cardChannel: 29, label: 'HiHat', kind: 'channel', stripIndex: 29, resolution: 'assumed' })
    expect(byCard(map, 32)).toMatchObject({ label: 'MD 2', stripIndex: 32, resolution: 'assumed' })
  })

  it('falls back to "card N = strip N" (assumed) with nothing to read', () => {
    expect(byCard(resolveCardChannelMap(''), 7)).toEqual({ cardChannel: 7, label: 'Ch 7', kind: 'channel', stripIndex: 7, resolution: 'assumed' })
  })

  it('names console output blocks through /outputs/main, including direct outs', () => {
    const scene = [
      '/config/routing/CARD OUT1-8 OUT9-16 OUT1-8 OUT1-8',
      '/outputs/main/01 0 POST OFF',
      '/outputs/main/02 3 POST OFF',
      '/outputs/main/03 12 PRE OFF',
      '/outputs/main/04 21 POST OFF',
      '/outputs/main/05 28 POST OFF',
      '/outputs/main/06 60 POST OFF',
      '/outputs/main/07 67 POST OFF',
      '/outputs/main/08 75 POST OFF',
      '/outputs/main/09 76 POST OFF',
      '/outputs/main/10 99 POST OFF',
      '/bus/09/config "Wedge L" 1 RD',
      '/ch/03/config "Kick" 1 RD 3',
    ].join('\n')
    const map = resolveCardChannelMap(scene)
    expect(byCard(map, 1)).toEqual({ cardChannel: 1, label: 'Off', kind: 'off', resolution: 'routed' })
    expect(byCard(map, 2)).toMatchObject({ label: 'Main M/C', kind: 'bus' })
    expect(byCard(map, 3)).toMatchObject({ label: 'Bus 9 · Wedge L', kind: 'bus' })
    expect(byCard(map, 4)).toMatchObject({ label: 'Matrix 2', kind: 'matrix' })
    expect(byCard(map, 5)).toEqual({ cardChannel: 5, label: 'Kick', kind: 'channel', stripIndex: 3, resolution: 'routed' })
    expect(byCard(map, 6)).toMatchObject({ label: 'Aux In 3', kind: 'aux' })
    expect(byCard(map, 7)).toMatchObject({ label: 'FX 1R', kind: 'aux' })
    expect(byCard(map, 8)).toMatchObject({ label: 'Monitor R', kind: 'bus' })
    expect(byCard(map, 9)).toMatchObject({ label: 'Talkback', kind: 'input' })
    // An out-of-range source is unresolvable, so it falls back.
    expect(byCard(map, 10)).toMatchObject({ label: 'Ch 10', resolution: 'assumed' })
    // A missing /outputs/main line is unresolvable too.
    expect(byCard(map, 11)).toMatchObject({ resolution: 'assumed' })
  })

  it('names P16 and aux/monitor output blocks', () => {
    const scene = [
      '/config/routing/CARD P161-8 P169-16 AUX1-6/Mon AUX/CR',
      '/outputs/p16/01 26 <-EQ OFF',
      '/outputs/p16/09 8 POST OFF',
      '/outputs/aux/05 24 POST OFF',
      '/mtx/05/config "Lobby" 1 RD',
      '/ch/01/config "Pastor" 1 RD 1',
    ].join('\n')
    const map = resolveCardChannelMap(scene)
    expect(byCard(map, 1)).toMatchObject({ label: 'Pastor', kind: 'channel', stripIndex: 1, resolution: 'routed' })
    expect(byCard(map, 9)).toMatchObject({ label: 'Bus 5', kind: 'bus', resolution: 'routed' })
    expect(byCard(map, 21)).toMatchObject({ label: 'Matrix 5 · Lobby', kind: 'matrix' })
    expect(byCard(map, 23)).toMatchObject({ label: 'Monitor L', kind: 'bus', resolution: 'routed' })
    expect(byCard(map, 32)).toMatchObject({ label: 'Monitor R', kind: 'bus', resolution: 'routed' })
  })

  it('names aux-in/talkback blocks and bare inputs no strip reads', () => {
    const scene = [
      '/config/routing/IN AN1-8 AN9-16 AN17-24 AN25-32 AN1-2',
      '/config/routing/CARD AuxIN1-6/TB AUX/TB A1-8 B1-8',
      '/ch/01/config "Vox" 1 RD 33',
    ].join('\n')
    const map = resolveCardChannelMap(scene)
    // Aux in 1-2 are remapped to local 1-2 by the fifth IN block, so aux in 1
    // feeds no slot; aux in 3 still sits on slot 35.
    expect(byCard(map, 1)).toMatchObject({ label: 'Aux In 1', kind: 'input', resolution: 'routed' })
    expect(byCard(map, 3)).toMatchObject({ label: 'Aux In 3', kind: 'aux', resolution: 'routed' })
    expect(byCard(map, 7)).toMatchObject({ label: 'Talkback (internal)', kind: 'input' })
    expect(byCard(map, 16)).toMatchObject({ label: 'Talkback (external)', kind: 'input' })
    expect(byCard(map, 17)).toMatchObject({ label: 'AES50-A 1', kind: 'input' })
    expect(byCard(map, 25)).toMatchObject({ label: 'AES50-B 1', kind: 'input' })
  })

  it('names a strip that reads a remapped aux slot', () => {
    const scene = [
      '/config/routing/IN AN1-8 AN9-16 AN17-24 AN25-32 AN1-2',
      '/config/routing/CARD AN1-8 AN9-16 AN17-24 AN25-32',
      '/ch/05/config "Guest" 1 RD 33',
    ].join('\n')
    // Local 1 feeds both slot 1 (no strip reads it) and aux slot 33 (ch 5 reads it).
    expect(byCard(resolveCardChannelMap(scene), 1)).toMatchObject({ label: 'Guest', stripIndex: 5, resolution: 'routed' })
    // Local 2 feeds slot 2 and aux slot 34; nothing reads either, so the lowest slot names it.
    expect(byCard(resolveCardChannelMap(scene), 2)).toMatchObject({ label: 'Input 2', kind: 'input' })
  })

  it('names the lowest-numbered strip when two strips read the same input', () => {
    const scene = [
      '/config/routing/IN AN1-8 AN9-16 AN17-24 AN25-32 AUX1-4',
      '/config/routing/CARD AN1-8 AN9-16 AN17-24 AN25-32',
      '/ch/09/config "Pastor B" 1 RD 1',
      '/ch/04/config "Pastor A" 1 RD 1',
    ].join('\n')
    expect(byCard(resolveCardChannelMap(scene), 1)).toMatchObject({ label: 'Pastor A', stripIndex: 4 })
  })

  it('uses the PLAY bank for channel inputs when the routing switch is PLAY', () => {
    const scene = [
      '/config/routing PLAY',
      '/config/routing/IN AN1-8 AN9-16 AN17-24 AN25-32 AUX1-4',
      '/config/routing/PLAY CARD1-8 CARD9-16 CARD17-24 CARD25-32 AUX1-4',
      '/config/routing/CARD CARD1-8 AN1-8 AN1-8 AN1-8',
      '/ch/01/config "Track 1" 1 RD 1',
    ].join('\n')
    const map = resolveCardChannelMap(scene)
    expect(byCard(map, 1)).toMatchObject({ label: 'Track 1', stripIndex: 1, resolution: 'routed' })
    expect(byCard(map, 9)).toMatchObject({ label: 'Local 1', kind: 'input', resolution: 'routed' })
  })

  it('decodes user-out slots onto every output domain', () => {
    const userOut = [0, 40, 100, 140, 165, 168, 172, 186, 202, 207, 208, 250]
    const scene = [
      '/config/routing/CARD UOUT1-8 UOUT9-16 OUT1-8 OUT1-8',
      `/config/userrout/out ${userOut.join(' ')}`,
      '/outputs/main/04 1 POST OFF',
      '/outputs/p16/02 2 POST OFF',
      '/outputs/aux/02 13 POST OFF',
    ].join('\n')
    const map = resolveCardChannelMap(scene)
    expect(byCard(map, 1)).toMatchObject({ label: 'Off', kind: 'off', resolution: 'routed' })
    expect(byCard(map, 2)).toMatchObject({ label: 'AES50-A 8', kind: 'input' })
    expect(byCard(map, 3)).toMatchObject({ label: 'AES50-B 20', kind: 'input' })
    expect(byCard(map, 4)).toMatchObject({ label: 'Card In 12', kind: 'input' })
    // With no IN line the aux bank keeps its default: aux in 5 sits on aux slot 37.
    expect(byCard(map, 5)).toMatchObject({ label: 'Aux In 5', kind: 'aux' })
    expect(byCard(map, 6)).toMatchObject({ label: 'Talkback (external)', kind: 'input' })
    expect(byCard(map, 7)).toMatchObject({ label: 'Main L', kind: 'main-l' })
    expect(byCard(map, 8)).toMatchObject({ label: 'Main R', kind: 'main-r' })
    expect(byCard(map, 9)).toMatchObject({ label: 'Bus 10', kind: 'bus' })
    expect(byCard(map, 10)).toMatchObject({ label: 'Monitor L', kind: 'bus' })
    expect(byCard(map, 11)).toMatchObject({ label: 'Monitor R', kind: 'bus' })
    expect(byCard(map, 12)).toMatchObject({ resolution: 'assumed' })
    // A user-out slot past the line's end is unreadable, so it falls back.
    expect(byCard(map, 13)).toMatchObject({ resolution: 'assumed' })
  })

  it('treats an OFF user-in slot as off and an unknown block token as unresolvable', () => {
    const scene = [
      '/config/routing/IN UIN1-8 AN9-16 AN17-24 AN25-32 AUX1-4',
      '/config/routing/CARD UIN1-8 XYZ1-8 UOUT1-8 UIN1-8',
      `/config/userrout/in 0`,
      '/config/userrout/out 1',
    ].join('\n')
    const map = resolveCardChannelMap(scene)
    expect(byCard(map, 1)).toMatchObject({ label: 'Off', kind: 'off', resolution: 'routed' })
    expect(byCard(map, 9)).toMatchObject({ resolution: 'assumed' })
    // User-in 2 is past the line's end: the IN slot and the card both read
    // "user-in 2", so they still match each other by slot.
    expect(byCard(map, 26)).toMatchObject({ label: 'Input 2', kind: 'input', resolution: 'routed' })
    // User-out 1 = local 1, but channel slot 1 reads OFF user-in 1, so local 1 feeds no slot.
    expect(byCard(map, 17)).toMatchObject({ label: 'Local 1', kind: 'input' })
  })

  it('ignores a card block the CARD line does not reach', () => {
    const map = resolveCardChannelMap('/config/routing/CARD AN1-8')
    expect(byCard(map, 1)).toMatchObject({ label: 'Local 1', resolution: 'routed' })
    expect(byCard(map, 9)).toMatchObject({ resolution: 'assumed' })
  })

  it('reads a user-in name that matches a channel slot through user routing', () => {
    // Channel slot 1 reads user-in 1 = local 7; the card block names local 7 directly.
    const scene = [
      '/config/routing/IN UIN1-8 AN9-16 AN17-24 AN25-32 AUX1-4',
      '/config/routing/CARD AN1-8 AN1-8 AN1-8 AN1-8',
      '/config/userrout/in 7',
      '/ch/01/config "Bass DI" 1 RD 1',
    ].join('\n')
    expect(byCard(resolveCardChannelMap(scene), 7)).toMatchObject({ label: 'Bass DI', stripIndex: 1, resolution: 'routed' })
  })
})

describe('resolveCardChannelMap on pathological whitespace (CodeQL js/polynomial-redos)', () => {
  it('parses long space runs in routing and user-routing lines in linear time', () => {
    const spaces = ' '.repeat(50_000)
    const text = `/config/routing/IN${spaces}x\n/config/userrout/in${spaces}x\n`
    const started = Date.now()
    expect(resolveCardChannelMap(text)).toHaveLength(32)
    expect(Date.now() - started).toBeLessThan(1000)
  })
})

describe('decodeOutputSource', () => {
  it('names a direct out of a strip with no config line as "Ch N"', () => {
    expect(decodeOutputSource(30, new Map(), new Map())).toEqual({ label: 'Ch 5', kind: 'channel', stripIndex: 5 })
  })
  it('names monitor L', () => {
    expect(decodeOutputSource(74, new Map(), new Map())).toEqual({ label: 'Monitor L', kind: 'bus' })
  })
  it('returns null for an out-of-range source', () => {
    expect(decodeOutputSource(-1, new Map(), new Map())).toBeNull()
  })
})

describe('pairCardChannelLabel', () => {
  const at = (label: string, kind: CardChannelSource['kind']): CardChannelSource => ({ cardChannel: 1, label, kind, resolution: 'routed' })

  it('labels a Main L/R pair as one stereo label', () => {
    expect(pairCardChannelLabel(at('Main L', 'main-l'), at('Main R', 'main-r'))).toBe('Main L/R')
  })
  it('keeps one label when both sides share it', () => {
    expect(pairCardChannelLabel(at('Keys', 'channel'), at('Keys', 'channel'))).toBe('Keys')
  })
  it('joins two different labels', () => {
    expect(pairCardChannelLabel(at('Keys L', 'channel'), at('Keys R', 'channel'))).toBe('Keys L / Keys R')
  })
})

describe('node path tables', () => {
  it('reads routing, strips, outputs and bus/matrix names, and never a /config/userrout path as required', () => {
    expect(CARD_CHANNEL_MAP_NODE_PATHS).toContain('/config/routing/CARD')
    expect(CARD_CHANNEL_MAP_NODE_PATHS).toContain('/ch/32/config')
    expect(CARD_CHANNEL_MAP_NODE_PATHS).toContain('/outputs/main/16')
    expect(CARD_CHANNEL_MAP_NODE_PATHS).toContain('/outputs/p16/16')
    expect(CARD_CHANNEL_MAP_NODE_PATHS).toContain('/outputs/aux/06')
    expect(CARD_CHANNEL_MAP_NODE_PATHS).toContain('/bus/16/config')
    expect(CARD_CHANNEL_MAP_NODE_PATHS).toContain('/mtx/06/config')
    expect(CARD_CHANNEL_MAP_NODE_PATHS.some((p) => p.startsWith('/config/userrout'))).toBe(false)
    expect(CARD_CHANNEL_MAP_OPTIONAL_NODE_PATHS).toEqual(['/config/userrout/in', '/config/userrout/out'])
  })

  it('reads only paths a .scn capture also holds, plus the optional user routing', () => {
    const captured = new Set(fixture.split('\n').map((l) => l.split(/\s/, 1)[0]))
    for (const path of CARD_CHANNEL_MAP_NODE_PATHS) expect(captured.has(path), path).toBe(true)
  })
})
