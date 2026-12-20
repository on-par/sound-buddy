// What feeds each recorder (card/USB) output channel (#1942, ADR-0172).
//
// Pure: reads plain-text console node lines (a .scn capture, or the lines a
// live /node walk returns) and resolves, for card outputs 1..32, the chain
//
//   /config/routing/CARD block token
//     -> (UOUT: /config/userrout/out slot ->) an input or a console output
//     -> input: the channel strip whose /ch/NN/config source slot that input
//        feeds (through /config/routing/IN, or PLAY when the switch says so,
//        and UIN: /config/userrout/in)
//     -> output: /outputs/main|p16|aux/NN source (Main L/R, bus, matrix,
//        direct out of channel N, ...)
//
// Anything the lines can't resolve falls back to "card N = strip N", marked
// resolution 'assumed', so a caller can show it differently from 'routed'.
//
// Enum provenance (be honest about what was checked):
// - VERIFIED against packages/console/src/capture-2026-08-16.scn (a real
//   M32R): the /config/routing line shapes and token spellings (UIN9-16,
//   UOUT25-32, CARD17-24, OUT9-16, AN-style ranges, the REC switch line), the
//   /ch/NN/config trailing source slot (ch N reads slot N on that desk), and
//   /outputs/main src values 1 and 2 on outputs 1/2 (the desk's Main L/R).
// - FROM THE REFERENCE, not seen on a real desk here: Maillot's "Unofficial
//   X32/M32 OSC Remote Protocol" (v4.x) enums, as re-published by
//   phierceweb/x32scene docs/format.md and pmaillot/X32-Behringer
//   X32SetScene.h: the input enum (0 OFF, 1-32 local, 33-80 AES50-A,
//   81-128 AES50-B, 129-160 card, 161-166 aux in, 167/168 talkback), the
//   user-out enum (input enum plus 169-184 outputs 1-16, 185-200 P16 1-16,
//   201-206 aux out 1-6, 207/208 monitor L/R), the output-source enum
//   (0 OFF, 1-3 Main L/R/M-C, 4-19 bus, 20-25 matrix, 26-57 direct out
//   ch 1-32, 58-65 aux in 1-8, 66-73 FX 1L..4R, 74/75 monitor L/R,
//   76 talkback), the channel source-slot layout (1-32 IN banks, 33-38 aux
//   bank), the fifth IN block remapping only as many aux slots as its token
//   names, and the AUX1-6/Mon (AUX/CR) and AuxIN1-6/TB (AUX/TB) card tokens.
// - INFERRED: that the whole-node /config/userrout/in|out reply lists the
//   slots in order (seen in published scene files, not on this desk).

import { parseChannelStrips } from './channel-strip.js'

export const CARD_CHANNEL_COUNT = 32
const BLOCK_WIDTH = 8
const CHANNEL_SLOT_COUNT = 32 // IN/PLAY blocks 1-4 feed channel source slots 1-32
const AUX_SLOT_FIRST = 33 // the fifth IN/PLAY block feeds aux slots 33-38
const AUX_SLOT_COUNT = 6
const CHANNEL_COUNT = 32
const BUS_COUNT = 16
const MATRIX_COUNT = 6
const OUTPUT_COUNT = 16
const P16_COUNT = 16
const AUX_OUT_COUNT = 6

export type CardChannelKind = 'channel' | 'main-l' | 'main-r' | 'bus' | 'matrix' | 'aux' | 'input' | 'off' | 'unknown'
export type CardChannelResolution = 'routed' | 'assumed'

export interface CardChannelSource {
  cardChannel: number // 1-based card output channel
  label: string
  kind: CardChannelKind
  stripIndex?: number // 1-based /ch/NN when a channel strip carries it
  resolution: CardChannelResolution
}

type Named = Pick<CardChannelSource, 'label' | 'kind' | 'stripIndex'>

function pad(n: number): string {
  return String(n).padStart(2, '0')
}

function range(from: number, to: number): number[] {
  const out: number[] = []
  for (let i = from; i <= to; i++) out.push(i)
  return out
}

/** Node paths a live read needs; each is also a line in a full .scn capture. */
export const CARD_CHANNEL_MAP_NODE_PATHS: readonly string[] = Object.freeze([
  '/config/routing',
  '/config/routing/IN',
  '/config/routing/CARD',
  '/config/routing/PLAY',
  ...range(1, CHANNEL_COUNT).map((n) => `/ch/${pad(n)}/config`),
  ...range(1, BUS_COUNT).map((n) => `/bus/${pad(n)}/config`),
  ...range(1, MATRIX_COUNT).map((n) => `/mtx/${pad(n)}/config`),
  ...range(1, OUTPUT_COUNT).map((n) => `/outputs/main/${pad(n)}`),
  ...range(1, P16_COUNT).map((n) => `/outputs/p16/${pad(n)}`),
  ...range(1, AUX_OUT_COUNT).map((n) => `/outputs/aux/${pad(n)}`),
])

/** Firmware 4 user routing. Not in a .scn capture and absent before
 *  firmware 4, so a live read treats a missing reply as "not known". */
export const CARD_CHANNEL_MAP_OPTIONAL_NODE_PATHS: readonly string[] = Object.freeze([
  '/config/userrout/in',
  '/config/userrout/out',
])

// ---- enums (see the provenance note at the top) -------------------------

const INPUT_LOCAL_LAST = 32
const INPUT_AES50A_LAST = 80
const INPUT_AES50B_LAST = 128
const INPUT_CARD_LAST = 160
const INPUT_AUX_LAST = 166
const INPUT_TALKBACK_INTERNAL = 167
const INPUT_TALKBACK_EXTERNAL = 168
const USER_OUT_OUTPUT_LAST = 184
const USER_OUT_P16_LAST = 200
const USER_OUT_AUX_LAST = 206
const USER_OUT_MONITOR_L = 207
const USER_OUT_MONITOR_R = 208

const OUTPUT_SRC_MAIN_L = 1
const OUTPUT_SRC_MAIN_R = 2
const OUTPUT_SRC_MAIN_MC = 3
const OUTPUT_SRC_BUS_LAST = 19
const OUTPUT_SRC_MATRIX_LAST = 25
const OUTPUT_SRC_DIRECT_CH_LAST = 57
const OUTPUT_SRC_DIRECT_AUX_LAST = 65
const OUTPUT_SRC_DIRECT_FX_LAST = 73
const OUTPUT_SRC_MONITOR_L = 74
const OUTPUT_SRC_MONITOR_R = 75
const OUTPUT_SRC_TALKBACK = 76

const OFF: Named = { label: 'Off', kind: 'off' }
const MONITOR_L: Named = { label: 'Monitor L', kind: 'bus' }
const MONITOR_R: Named = { label: 'Monitor R', kind: 'bus' }

/** A physical input (input-enum value 1..168) as the console names it. */
function physicalInputName(value: number): string {
  if (value <= INPUT_LOCAL_LAST) return `Local ${value}`
  if (value <= INPUT_AES50A_LAST) return `AES50-A ${value - INPUT_LOCAL_LAST}`
  if (value <= INPUT_AES50B_LAST) return `AES50-B ${value - INPUT_AES50A_LAST}`
  if (value <= INPUT_CARD_LAST) return `Card In ${value - INPUT_AES50B_LAST}`
  if (value <= INPUT_AUX_LAST) return `Aux In ${value - INPUT_CARD_LAST}`
  return value === INPUT_TALKBACK_INTERNAL ? 'Talkback (internal)' : 'Talkback (external)'
}

function stripName(index: number, strips: ReadonlyMap<number, string>): string {
  const name = strips.get(index)
  return name ? name : `Ch ${index}`
}

function withName(base: string, name: string | undefined): string {
  return name ? `${base} · ${name}` : base
}

/** Decode an /outputs/{main,p16,aux}/NN source value; null when out of range. */
export function decodeOutputSource(
  value: number,
  strips: ReadonlyMap<number, string>,
  mixNames: ReadonlyMap<string, string>,
): Named | null {
  if (value === 0) return OFF
  if (value === OUTPUT_SRC_MAIN_L) return { label: 'Main L', kind: 'main-l' }
  if (value === OUTPUT_SRC_MAIN_R) return { label: 'Main R', kind: 'main-r' }
  if (value === OUTPUT_SRC_MAIN_MC) return { label: 'Main M/C', kind: 'bus' }
  if (value > 0 && value <= OUTPUT_SRC_BUS_LAST) {
    const n = value - OUTPUT_SRC_MAIN_MC
    return { label: withName(`Bus ${n}`, mixNames.get(`bus${n}`)), kind: 'bus' }
  }
  if (value > 0 && value <= OUTPUT_SRC_MATRIX_LAST) {
    const n = value - OUTPUT_SRC_BUS_LAST
    return { label: withName(`Matrix ${n}`, mixNames.get(`mtx${n}`)), kind: 'matrix' }
  }
  if (value > 0 && value <= OUTPUT_SRC_DIRECT_CH_LAST) {
    const ch = value - OUTPUT_SRC_MATRIX_LAST
    return { label: stripName(ch, strips), kind: 'channel', stripIndex: ch }
  }
  if (value > 0 && value <= OUTPUT_SRC_DIRECT_AUX_LAST) {
    return { label: `Aux In ${value - OUTPUT_SRC_DIRECT_CH_LAST}`, kind: 'aux' }
  }
  if (value > 0 && value <= OUTPUT_SRC_DIRECT_FX_LAST) {
    const i = value - OUTPUT_SRC_DIRECT_AUX_LAST - 1
    return { label: `FX ${Math.floor(i / 2) + 1}${i % 2 === 0 ? 'L' : 'R'}`, kind: 'aux' }
  }
  if (value === OUTPUT_SRC_MONITOR_L) return MONITOR_L
  if (value === OUTPUT_SRC_MONITOR_R) return MONITOR_R
  if (value === OUTPUT_SRC_TALKBACK) return { label: 'Talkback', kind: 'input' }
  return null
}

// ---- parsing --------------------------------------------------------------

interface Scene {
  switchPlay: boolean
  banks: Map<string, string[]> // IN, PLAY, CARD -> block tokens
  userIn: Map<number, number>
  userOut: Map<number, number>
  outputs: Map<string, number> // "main3" / "p165" / "aux2" -> source value
  strips: Map<number, string> // strip index -> name
  stripSources: Map<number, number> // strip index -> source slot
  mixNames: Map<string, string> // "bus9" / "mtx2" -> name
}

const ROUTING_SWITCH_RE = /^\/config\/routing\s+(\S+)/
// One separator then the rest (trimmed by the caller): `\s+(.*)` is polynomial-ReDoS-prone.
const ROUTING_BANK_RE = /^\/config\/routing\/(IN|PLAY|CARD)\s(.*)$/
const USERROUT_ALL_RE = /^\/config\/userrout\/(in|out)\s(.*)$/
const USERROUT_ONE_RE = /^\/config\/userrout\/(in|out)\/(\d+)\s+(-?\d+)/
const OUTPUT_RE = /^\/outputs\/(main|p16|aux)\/(\d+)\s+(-?\d+)/
const MIX_NAME_RE = /^\/(bus|mtx)\/(\d+)\/config\s+"([^"]*)"/

function parseScene(text: string): Scene {
  const scene: Scene = {
    switchPlay: false,
    banks: new Map(),
    userIn: new Map(),
    userOut: new Map(),
    outputs: new Map(),
    strips: new Map(),
    stripSources: new Map(),
    mixNames: new Map(),
  }
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    let m = line.match(ROUTING_BANK_RE)
    if (m) {
      scene.banks.set(m[1], m[2].trim().split(/\s+/))
      continue
    }
    m = line.match(ROUTING_SWITCH_RE)
    if (m && !line.startsWith('/config/routing/')) {
      scene.switchPlay = m[1] === 'PLAY'
      continue
    }
    m = line.match(USERROUT_ONE_RE)
    if (m) {
      ;(m[1] === 'in' ? scene.userIn : scene.userOut).set(parseInt(m[2], 10), parseInt(m[3], 10))
      continue
    }
    m = line.match(USERROUT_ALL_RE)
    if (m) {
      const target = m[1] === 'in' ? scene.userIn : scene.userOut
      m[2].trim().split(/\s+/).forEach((v, i) => target.set(i + 1, parseInt(v, 10)))
      continue
    }
    m = line.match(OUTPUT_RE)
    if (m) {
      scene.outputs.set(`${m[1]}${parseInt(m[2], 10)}`, parseInt(m[3], 10))
      continue
    }
    m = line.match(MIX_NAME_RE)
    if (m) scene.mixNames.set(`${m[1]}${parseInt(m[2], 10)}`, m[3])
  }
  for (const strip of parseChannelStrips(text)) {
    scene.strips.set(strip.index, strip.name)
    if (strip.source !== null) scene.stripSources.set(strip.index, strip.source)
  }
  return scene
}

// ---- block tokens ---------------------------------------------------------

// What one channel of a block token carries, before any lookups.
type Feed =
  | { type: 'input'; value: number } // input enum 1..168
  | { type: 'user-in'; slot: number }
  | { type: 'user-out'; slot: number }
  | { type: 'output'; bank: 'main' | 'p16' | 'aux'; index: number }
  | { type: 'named'; named: Named }

const RANGE_TOKEN_RE = /^(AN|A|B|CARD|UIN|UOUT|OUT|P16)(\d+)-(\d+)$/
const INPUT_DOMAIN_OFFSET: Readonly<Record<string, number>> = {
  AN: 0,
  A: INPUT_LOCAL_LAST,
  B: INPUT_AES50A_LAST,
  CARD: INPUT_AES50B_LAST,
}
const AUX_MON_TOKENS = new Set(['AUX1-6/Mon', 'AUX/CR'])
const AUX_TB_TOKENS = new Set(['AuxIN1-6/TB', 'AUX/TB'])

/** Channel `offset` (0-based) of a block token; null for an unknown token. */
function feedOf(token: string, offset: number): Feed | null {
  if (AUX_MON_TOKENS.has(token)) {
    if (offset < AUX_OUT_COUNT) return { type: 'output', bank: 'aux', index: offset + 1 }
    return { type: 'named', named: offset === AUX_OUT_COUNT ? MONITOR_L : MONITOR_R }
  }
  if (AUX_TB_TOKENS.has(token)) {
    if (offset < AUX_SLOT_COUNT) return { type: 'input', value: INPUT_CARD_LAST + 1 + offset }
    return { type: 'input', value: offset === AUX_SLOT_COUNT ? INPUT_TALKBACK_INTERNAL : INPUT_TALKBACK_EXTERNAL }
  }
  const m = token.match(RANGE_TOKEN_RE)
  if (!m) return null
  const n = parseInt(m[2], 10) + offset
  switch (m[1]) {
    case 'UIN':
      return { type: 'user-in', slot: n }
    case 'UOUT':
      return { type: 'user-out', slot: n }
    case 'OUT':
      return { type: 'output', bank: 'main', index: n }
    case 'P16':
      return { type: 'output', bank: 'p16', index: n }
    default:
      return { type: 'input', value: INPUT_DOMAIN_OFFSET[m[1]] + n }
  }
}

// An input's identity for matching a card channel to a channel source slot:
// the physical input when known, else the user-in slot itself (two readers of
// the same unread user-in slot still carry the same signal). null = OFF.
type InputFeed = Extract<Feed, { type: 'input' } | { type: 'user-in' }>

function isInputFeed(feed: Feed | null): feed is InputFeed {
  return feed !== null && (feed.type === 'input' || feed.type === 'user-in')
}

function inputKey(feed: InputFeed, scene: Scene): string | null {
  if (feed.type === 'input') return `p${feed.value}`
  const value = scene.userIn.get(feed.slot)
  if (value === undefined) return `u${feed.slot}`
  return value === 0 ? null : `p${value}`
}

/** Channel source slot (1-38) -> input key, through the bank the switch selects. */
function slotKeys(scene: Scene): Map<number, string> {
  const blocks = scene.banks.get(scene.switchPlay ? 'PLAY' : 'IN') ?? []
  const keys = new Map<number, string>()
  for (let slot = 1; slot <= CHANNEL_SLOT_COUNT; slot++) {
    const token = blocks[Math.floor((slot - 1) / BLOCK_WIDTH)]
    const feed = token === undefined ? null : feedOf(token, (slot - 1) % BLOCK_WIDTH)
    if (!isInputFeed(feed)) continue
    const key = inputKey(feed, scene)
    if (key !== null) keys.set(slot, key)
  }
  // Fifth block: AUX tokens leave aux slots on aux in 1-6; a range token
  // remaps only as many leading aux slots as it names.
  const auxToken = blocks[CHANNEL_SLOT_COUNT / BLOCK_WIDTH]
  const m = auxToken?.match(RANGE_TOKEN_RE)
  const remapped = m ? parseInt(m[3], 10) - parseInt(m[2], 10) + 1 : 0
  for (let i = 0; i < AUX_SLOT_COUNT; i++) {
    const feed = i < remapped ? feedOf(auxToken as string, i) : ({ type: 'input', value: INPUT_CARD_LAST + 1 + i } as Feed)
    const key = isInputFeed(feed) ? inputKey(feed, scene) : null
    if (key !== null) keys.set(AUX_SLOT_FIRST + i, key)
  }
  return keys
}

function nameInput(key: string | null, scene: Scene, keys: Map<number, string>): Named {
  if (key === null) return OFF
  const slots = [...keys].filter(([, k]) => k === key).map(([slot]) => slot)
  const strip = [...scene.stripSources]
    .filter(([, source]) => slots.includes(source))
    .map(([index]) => index)
    .sort((a, b) => a - b)[0]
  if (strip !== undefined) return { label: stripName(strip, scene.strips), kind: 'channel', stripIndex: strip }
  if (slots.length > 0) {
    const slot = Math.min(...slots)
    return slot < AUX_SLOT_FIRST
      ? { label: `Input ${slot}`, kind: 'input' }
      : { label: `Aux In ${slot - AUX_SLOT_FIRST + 1}`, kind: 'aux' }
  }
  // A physical input no channel slot reads.
  return { label: physicalInputName(parseInt(key.slice(1), 10)), kind: 'input' }
}

function resolveOutput(bank: 'main' | 'p16' | 'aux', index: number, scene: Scene): Named | null {
  const value = scene.outputs.get(`${bank}${index}`)
  return value === undefined ? null : decodeOutputSource(value, scene.strips, scene.mixNames)
}

function resolveUserOut(slot: number, scene: Scene, keys: Map<number, string>): Named | null {
  const value = scene.userOut.get(slot)
  if (value === undefined) return null
  if (value === 0) return OFF
  if (value > 0 && value <= INPUT_TALKBACK_EXTERNAL) return nameInput(`p${value}`, scene, keys)
  if (value <= USER_OUT_OUTPUT_LAST) return resolveOutput('main', value - INPUT_TALKBACK_EXTERNAL, scene)
  if (value <= USER_OUT_P16_LAST) return resolveOutput('p16', value - USER_OUT_OUTPUT_LAST, scene)
  if (value <= USER_OUT_AUX_LAST) return resolveOutput('aux', value - USER_OUT_P16_LAST, scene)
  if (value === USER_OUT_MONITOR_L) return MONITOR_L
  if (value === USER_OUT_MONITOR_R) return MONITOR_R
  return null
}

function resolveFeed(feed: Feed, scene: Scene, keys: Map<number, string>): Named | null {
  switch (feed.type) {
    case 'named':
      return feed.named
    case 'output':
      return resolveOutput(feed.bank, feed.index, scene)
    case 'user-out':
      return resolveUserOut(feed.slot, scene, keys)
    default:
      return nameInput(inputKey(feed, scene), scene, keys)
  }
}

export function resolveCardChannelMap(text: string): CardChannelSource[] {
  const scene = parseScene(text)
  const keys = slotKeys(scene)
  const cardBlocks = scene.banks.get('CARD') ?? []
  return range(1, CARD_CHANNEL_COUNT).map((cardChannel) => {
    const token = cardBlocks[Math.floor((cardChannel - 1) / BLOCK_WIDTH)]
    const feed = token === undefined ? null : feedOf(token, (cardChannel - 1) % BLOCK_WIDTH)
    const named = feed === null ? null : resolveFeed(feed, scene, keys)
    if (named !== null) return { cardChannel, ...named, resolution: 'routed' }
    return {
      cardChannel,
      label: stripName(cardChannel, scene.strips),
      kind: 'channel',
      stripIndex: cardChannel,
      resolution: 'assumed',
    }
  })
}

/** One label for two card channels a stereo track records. */
export function pairCardChannelLabel(left: CardChannelSource, right: CardChannelSource): string {
  if (left.kind === 'main-l' && right.kind === 'main-r') return 'Main L/R'
  return left.label === right.label ? left.label : `${left.label} / ${right.label}`
}
