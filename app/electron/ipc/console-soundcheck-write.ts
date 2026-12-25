// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// The armed Virtual Soundcheck writer (ADR-0176): the only file in app/ that may
// use the soundcheck encoder. Every effect is injected, so the whole decision
// runs in tests without Electron or a socket.
//
//   arm        full /node walk, saved as a .local.scn file and parsed into the
//              baseline ledger. Any gap fails the arm.
//   applyStep  gates, fresh pre-read, mute guard, preconditions, clamps, budgets,
//              quantize, encode everything, send in order, settle, read back.
//   revert     newest first, one setting at a time. The desk wins.
//
// A write datagram is sent once. Nothing here retries, queues or replays one.

import * as path from 'path';
import type { OscMessage, SoundcheckWrite, SoundcheckWriteKind } from '@sound-buddy/console/dist-cjs/index.js';
import { loadBundledCjs } from '../bundled-cjs-loader';
import { loadConsoleModule } from '../console-loader';
import type { AppSettings } from './api';
import { CONSOLE_OSC_PORT, parseXInfoReply, type ConsoleDiscoverySocket } from './console-discovery';
import { queryConsole, type ConsoleQueryOptions } from './console-connection';
import { readNodeLine } from './console-channel-state';
import { parseConsoleFreq } from './console-eq-signals';
import { READBACK_SETTLE_MS, readbackMismatches, type ChannelEqSnapshot } from './console-eq-write';
import { captureSceneFromConsole } from './console-scene-capture';
import { readSoundcheckChannel } from './console-soundcheck-read';
import { assertConsoleNetworkConsent } from '../console-network-consent';
import {
  VIRTUAL_SOUNDCHECK_APPLY_SETTING,
  type SoundcheckKeptDeskChange,
  type SoundcheckParameterChangeDto,
} from './virtual-soundcheck-contract';

type SoundcheckReadModule = typeof import('@sound-buddy/console/dist-cjs/soundcheck-read');
type SoundcheckScalingModule = typeof import('@sound-buddy/console/dist-cjs/soundcheck-scaling');
type ConsoleGrid = SoundcheckScalingModule['SOUNDCHECK_GRIDS'][keyof SoundcheckScalingModule['SOUNDCHECK_GRIDS']];

const {
  EQ_BAND_TYPE_ENUM,
  HPF_SLOPE_ENUM,
  SOUNDCHECK_REACHABLE_KINDS,
  buildDcaPath,
  buildFxReturnGroupPath,
  buildFxSourcePath,
  buildMuteGroupsPath,
  buildSoundcheckWrite,
  encodeSoundcheckWriteMessage,
  isActiveSend,
  parseConsoleSurfaces,
  parseDcaLine,
  parseFaderToken,
  parseFxSourceLine,
  parseGroupLine,
  parseMuteGroupsLine,
} = loadConsoleModule();
const { effectiveMute } = loadBundledCjs<SoundcheckReadModule>('console', 'soundcheck-read.js');
const { RATIO_TOKENS, SOUNDCHECK_GRIDS, gridIndex, gridValue, ratioTokenToIndex } = loadBundledCjs<SoundcheckScalingModule>(
  'console',
  'soundcheck-scaling.js'
);

// ── Limits (ADR-0176 §3, §11, §15) ───────────────────────────────────────────

export const SOUNDCHECK_IDLE_RELOCK_MS = 2 * 60_000;
export const SOUNDCHECK_MAX_MESSAGES_PER_SECOND = 20;
export const SOUNDCHECK_MESSAGE_SPACING_MS = 1000 / SOUNDCHECK_MAX_MESSAGES_PER_SECOND;
export const SOUNDCHECK_SETTLE_MS = READBACK_SETTLE_MS;

const CHANNEL_COUNT = 32;
const BUS_COUNT = 16;
const FX_RETURN_COUNT = 8;
const EQ_BAND_COUNT = 4;
const DCA_COUNT = 8;
const FX_SOURCE_SLOT_COUNT = 4;
const INDEX_PAD = 2;
const EPSILON = 1e-6;
const FIRST_LEVEL_ABOVE_OFF = 1;

type Range = readonly [low: number, high: number];
type Distance = { db: number } | { ratio: number };

/** §3 and §7. `step` is from the pre-read, `budget` from the ledger baseline, `fixed` is on the value sent. */
interface Limit {
  step?: Distance;
  budget?: Distance;
  fixed?: Range;
}

const EQ_GAIN_STEP_DB = 3;
const EQ_GAIN_BUDGET_DB: Range = [-6, 3];
const TIME_STEP: Limit = { step: { ratio: 2 } };

// ── Copy ─────────────────────────────────────────────────────────────────────

/** Every message the engineer can see from this module. */
export const SOUNDCHECK_WRITE_COPY = {
  needsConsent: 'Allow console access first, then try again.',
  needsSetting: 'Turn on Virtual Soundcheck apply in Labs settings, then try again.',
  needsSession: 'Start a Virtual Soundcheck session first, then try again.',
  needsLink: 'The console link is offline. Reconnect, then arm again.',
  needsArm: 'Arm apply first, then try again.',
  busy: 'Another console change is running. Wait for it to finish, then try again.',
  staleStep: 'This suggestion is out of date. Measure again for a fresh one.',
  suggestOnly: 'This suggestion is yours to set by hand on the console.',
  armStopped: 'Arming stopped before the console snapshot was complete. Check the console connection, then arm again.',
  snapshotUnsaved: 'Arming needs a saved console snapshot. Check the free space on this Mac, then arm again.',
  otherConsole: 'A different console answered. Arm again to work with this one.',
  unreadable: 'Sound Buddy needs a complete reading of the console first. Check the connection, then try again.',
  alreadySet: 'The console already has these settings.',
  sendStopped: 'The console connection closed before the change was sent. Reconnect, then arm again.',
  mismatch: 'The console shows different settings after this step. Apply is disarmed. Check the console, then revert or arm again.',
  unanswered: 'The console went quiet after the change was sent. Apply is disarmed. Check the console, then revert or arm again.',
  stoppedPartWay: 'The change stopped part way. Apply is disarmed. Check the console, then revert or arm again.',
  nothingToRevert: 'Everything here already has its original settings.',
  revertOtherConsole: 'Reconnect the console that has these changes, then revert again.',
  revertStopped: 'The revert stopped part way. Check the console connection, then revert again.',
  revertMismatch: 'Some settings still differ from the original. Check the console, then revert again.',
  stripOff: (strip: string) => `${strip} is muted. Unmute it on the console, then apply again.`,
  faderDown: (strip: string) => `The fader for ${strip} is all the way down. Raise it on the console, then apply again.`,
  sourceOff: (strip: string) => `${strip} needs an input source. Choose one on the console, then apply again.`,
  muteGroup: (strip: string) => `${strip} is in an active mute group. Release the group on the console, then apply again.`,
  dca: (strip: string) => `${strip} belongs to a muted DCA. Open the DCA on the console, then apply again.`,
  mapping: (strip: string) => `Confirm which track feeds ${strip}, then apply again.`,
  overStep: (setting: string) => `${setting} would move further than one step allows. Measure again for a smaller step.`,
  overBudget: (setting: string) => `${setting} would go past the limit for this session. Set it by hand on the console.`,
  cutBand: (band: number) => `Band ${band} is a low cut or high cut filter. Set this EQ by hand on the console.`,
  compressorMode: 'Set the channel dynamics to compressor mode on the console, then apply again.',
  gateMode: 'The channel gate is in ducking mode. Set it by hand on the console.',
  sendOff: (bus: number) => `Turn on the send to bus ${bus} on the console, then apply again.`,
  sendBus: (bus: number) => `Bus ${bus} must feed an effect. Choose a bus that feeds one, then apply again.`,
} as const;

const COPY = SOUNDCHECK_WRITE_COPY;

// ── Settings this tier knows ─────────────────────────────────────────────────

/** One channel, or one FX return. */
export type SoundcheckTarget = { channel: number; fxReturn?: never } | { fxReturn: number; channel?: never };

type SettingId = Exclude<SoundcheckParameterChangeDto['parameter'], 'compressor-knee'>;
type SettingValue = number | string | boolean;

interface Setting {
  id: SettingId;
  target: SoundcheckTarget;
  band?: number;
  bus?: number;
}

/** A value as the desk shows it. The token carries how many digits it printed. */
interface Reading {
  value: SettingValue;
  token: string;
}

interface Codec {
  parse: (token: string) => SettingValue | null;
  /** Console position of a value. Equal positions are the same setting on the desk. */
  position: (value: SettingValue) => number;
  /** null for switches and lists, which move by name and not along a scale. */
  grid: ConsoleGrid | null;
  /** §12. */
  matches: (wanted: SettingValue, reading: Reading) => boolean;
}

interface SettingSpec {
  kind: SoundcheckWriteKind;
  /** Key in the write's `set`, or null for the kinds that carry one bare value. */
  field: string | null;
  /** 1-based token on the owning /node line. */
  token: number;
  unit: SoundcheckParameterChangeDto['unit'];
  label: string;
  codec: Codec;
  limit?: Limit;
}

function listCodec(tokens: readonly string[], toValue: (token: string) => SettingValue, find: (token: string) => number | null): Codec {
  const position = (value: SettingValue): number => tokens.findIndex((token) => toValue(token) === value);
  return {
    parse: (token) => {
      const index = find(token);
      return index === null || index < 0 ? null : toValue(tokens[index]);
    },
    position,
    grid: null,
    matches: (wanted, reading) => position(wanted) === position(reading.value),
  };
}

function exactCodec(tokens: readonly string[], toValue: (token: string) => SettingValue): Codec {
  return listCodec(tokens, toValue, (token) => tokens.indexOf(token));
}

const SWITCH = exactCodec(['OFF', 'ON'], (token) => token === 'ON');
const EQ_TYPE = exactCodec(Object.keys(EQ_BAND_TYPE_ENUM), (token) => token);
const HPF_SLOPE = exactCodec(Object.keys(HPF_SLOPE_ENUM), Number);
const RATIO = listCodec(RATIO_TOKENS, (token) => token, ratioTokenToIndex);

const NUMBER_RE = /^[+-]?\d+(\.\d+)?$/;
const parseNumber = (token: string): number | null => (NUMBER_RE.test(token) ? Number(token) : null);
const parseLevel = (token: string): number | null => (token === '-oo' ? parseFaderToken(token) : parseNumber(token));

/** Same text on the desk. Also true for -oo, where a difference has no meaning. */
const sameValue = (a: SettingValue, b: SettingValue): boolean =>
  a === b || (typeof a === 'number' && typeof b === 'number' && Math.abs(a - b) <= EPSILON);

type NumberMatch = (wanted: number, got: number, token: string, grid: ConsoleGrid) => boolean;

const within =
  (toleranceDb: number): NumberMatch =>
  (wanted, got) =>
    Math.abs(wanted - got) <= toleranceDb + EPSILON;

/** ADR-0163 §18: the larger of the last digit shown and half a grid step. */
const withinShown: NumberMatch = (wanted, got, token, grid) => {
  const lastDigit = 10 ** -(token.split('.')[1]?.length ?? 0);
  const at = gridIndex(grid, wanted);
  const neighbor = at < grid.last ? at + 1 : at - 1;
  const halfStep = Math.abs(gridValue(grid, neighbor) - gridValue(grid, at)) / 2;
  return Math.abs(wanted - got) <= Math.max(lastDigit, halfStep) + EPSILON;
};

// §12 keeps the ADR-0171 read-back check for EQ and high-pass as built, so one
// value at a time goes through it with every other field held equal.
const EQ_SAME: ChannelEqSnapshot = {
  muted: false,
  eqOn: true,
  hpf: { on: true, slope: 12, freqHz: 100 },
  bands: [{ type: 'PEQ', freqHz: 1000, gainDb: 0, q: 2 }],
};
const eqMatch = (put: (value: number) => ChannelEqSnapshot): NumberMatch => {
  return (wanted, got) => {
    const { hpf, bands } = put(wanted);
    return readbackMismatches({ hpf, bands }, put(got)).length === 0;
  };
};
const bandMatch = (field: 'freqHz' | 'gainDb' | 'q'): NumberMatch =>
  eqMatch((value) => ({ ...EQ_SAME, bands: [{ ...EQ_SAME.bands[0], [field]: value }] }));
const hpfMatch = eqMatch((freqHz) => ({ ...EQ_SAME, hpf: { ...EQ_SAME.hpf, freqHz } }));

function gridCodec(grid: ConsoleGrid, match: NumberMatch, parse: (token: string) => number | null = parseNumber): Codec {
  return {
    parse,
    position: (value) => gridIndex(grid, value as number),
    grid,
    matches: (wanted, { value, token }) => sameValue(wanted, value) || match(wanted as number, value as number, token, grid),
  };
}

const LEVEL_TOLERANCE = within(0.1);
const THRESHOLD_TOLERANCE = within(0.25);
const levelCodec = (grid: ConsoleGrid): Codec => gridCodec(grid, LEVEL_TOLERANCE, parseLevel);
const lowestLevel = (grid: ConsoleGrid): number => gridValue(grid, FIRST_LEVEL_ABOVE_OFF);
const G = SOUNDCHECK_GRIDS;

const SPECS: Readonly<Record<SettingId, SettingSpec>> = {
  'eq-on': { kind: 'eq-on', field: null, token: 1, unit: 'switch', label: 'EQ switch', codec: SWITCH },
  'eq-type': { kind: 'eq-band', field: 'type', token: 1, unit: 'token', label: 'type', codec: EQ_TYPE },
  'eq-freq': { kind: 'eq-band', field: 'freqHz', token: 2, unit: 'Hz', label: 'frequency', codec: gridCodec(G.eqFreqHz, bandMatch('freqHz'), parseConsoleFreq), limit: { step: { ratio: 2 } } },
  // The gain step is measured on what is heard, in planStep.
  'eq-gain': { kind: 'eq-band', field: 'gainDb', token: 3, unit: 'dB', label: 'gain', codec: gridCodec(G.eqGainDb, bandMatch('gainDb')), limit: { fixed: EQ_GAIN_BUDGET_DB } },
  'eq-q': { kind: 'eq-band', field: 'q', token: 4, unit: 'q', label: 'Q', codec: gridCodec(G.eqQ, bandMatch('q')), limit: { step: { ratio: 2 }, fixed: [0.7, 4] } },
  'hpf-on': { kind: 'hpf', field: 'on', token: 3, unit: 'switch', label: 'High pass switch', codec: SWITCH },
  'hpf-slope': { kind: 'hpf', field: 'slope', token: 4, unit: 'dB/oct', label: 'High pass slope', codec: HPF_SLOPE },
  'hpf-freq': { kind: 'hpf', field: 'freqHz', token: 5, unit: 'Hz', label: 'High pass frequency', codec: gridCodec(G.hpfHz, hpfMatch), limit: { step: { ratio: 2 ** 0.5 }, budget: { ratio: 2 ** 1.5 }, fixed: [20, 400] } },
  'gate-on': { kind: 'gate', field: 'on', token: 1, unit: 'switch', label: 'Gate switch', codec: SWITCH },
  'gate-threshold': { kind: 'gate', field: 'thresholdDb', token: 3, unit: 'dB', label: 'Gate threshold', codec: gridCodec(G.gateThresholdDb, THRESHOLD_TOLERANCE), limit: { step: { db: 6 }, fixed: [-80, 0] } },
  'gate-range': { kind: 'gate', field: 'rangeDb', token: 4, unit: 'dB', label: 'Gate range', codec: gridCodec(G.gateRangeDb, withinShown), limit: { step: { db: 6 }, fixed: [3, 60] } },
  'gate-attack': { kind: 'gate', field: 'attackMs', token: 5, unit: 'ms', label: 'Gate attack', codec: gridCodec(G.gateAttackMs, withinShown), limit: TIME_STEP },
  'gate-hold': { kind: 'gate', field: 'holdMs', token: 6, unit: 'ms', label: 'Gate hold', codec: gridCodec(G.gateHoldMs, withinShown), limit: TIME_STEP },
  'gate-release': { kind: 'gate', field: 'releaseMs', token: 7, unit: 'ms', label: 'Gate release', codec: gridCodec(G.gateReleaseMs, withinShown), limit: TIME_STEP },
  'compressor-on': { kind: 'compressor', field: 'on', token: 1, unit: 'switch', label: 'Compressor switch', codec: SWITCH },
  'compressor-threshold': { kind: 'compressor', field: 'thresholdDb', token: 5, unit: 'dB', label: 'Compressor threshold', codec: gridCodec(G.compressorThresholdDb, THRESHOLD_TOLERANCE), limit: { step: { db: 3 }, budget: { db: 12 } } },
  // One index per step, checked in planStep.
  'compressor-ratio': { kind: 'compressor', field: 'ratio', token: 6, unit: 'ratio', label: 'Compressor ratio', codec: RATIO },
  'compressor-makeup': { kind: 'compressor', field: 'makeupDb', token: 8, unit: 'dB', label: 'Compressor makeup', codec: gridCodec(G.compressorMakeupDb, withinShown), limit: { step: { db: 3 }, fixed: [0, 12] } },
  'compressor-attack': { kind: 'compressor', field: 'attackMs', token: 9, unit: 'ms', label: 'Compressor attack', codec: gridCodec(G.compressorAttackMs, withinShown), limit: TIME_STEP },
  'compressor-hold': { kind: 'compressor', field: 'holdMs', token: 10, unit: 'ms', label: 'Compressor hold', codec: gridCodec(G.compressorHoldMs, withinShown), limit: TIME_STEP },
  'compressor-release': { kind: 'compressor', field: 'releaseMs', token: 11, unit: 'ms', label: 'Compressor release', codec: gridCodec(G.compressorReleaseMs, withinShown), limit: TIME_STEP },
  'fader-level': { kind: 'fader', field: null, token: 2, unit: 'dB', label: 'Fader', codec: levelCodec(G.faderDb), limit: { step: { db: 3 }, budget: { db: 6 }, fixed: [lowestLevel(G.faderDb), 10] } },
  'fx-send-level': { kind: 'fx-send', field: null, token: 2, unit: 'dB', label: 'send', codec: levelCodec(G.sendLevelDb), limit: { step: { db: 3 }, budget: { db: 6 }, fixed: [lowestLevel(G.sendLevelDb), 0] } },
  'fx-return-level': { kind: 'fx-return', field: null, token: 2, unit: 'dB', label: 'FX return level', codec: levelCodec(G.faderDb), limit: { step: { db: 3 }, budget: { db: 6 }, fixed: [lowestLevel(G.faderDb), 0] } },
};

const SETTING_IDS = Object.keys(SPECS) as SettingId[];
const specOf = (setting: Setting): SettingSpec => SPECS[setting.id];
const isSwitch = (setting: Setting): boolean => specOf(setting).codec === SWITCH;

const pad = (n: number): string => String(n).padStart(INDEX_PAD, '0');
const targetKey = (t: SoundcheckTarget): string => (t.channel !== undefined ? `ch${t.channel}` : `fxrtn${t.fxReturn}`);
const settingKey = (s: Setting): string => `${targetKey(s.target)}:${s.id}:${s.band ?? s.bus ?? ''}`;
/** Settings behind one switch. */
const blockKey = (s: Setting): string => `${targetKey(s.target)}:${specOf(s).kind.replace('eq-band', 'eq-on')}`;

function settingLabel(s: Setting): string {
  if (s.band !== undefined) return `Band ${s.band} ${specOf(s).label}`;
  if (s.bus !== undefined) return `Bus ${s.bus} ${specOf(s).label}`;
  return specOf(s).label;
}

const NODE_LEAF: Readonly<Record<Exclude<SoundcheckWriteKind, 'fx-return'>, (s: Setting) => string>> = {
  'eq-band': (s) => `eq/${s.band}`,
  'eq-on': () => 'eq',
  hpf: () => 'preamp',
  gate: () => 'gate',
  compressor: () => 'dyn',
  fader: () => 'mix',
  'fx-send': (s) => `mix/${pad(s.bus!)}`,
};

/** The /node path whose line holds the setting. */
function nodePath(s: Setting): string {
  const { kind } = specOf(s);
  return kind === 'fx-return' ? `/fxrtn/${pad(s.target.fxReturn!)}/mix` : `/ch/${pad(s.target.channel!)}/${NODE_LEAF[kind](s)}`;
}

function toWrite(s: Setting, value: SettingValue): SoundcheckWrite {
  const { kind, field } = specOf(s);
  const channel = s.target.channel;
  // One setting at a time, typed by the table above; buildSoundcheckWrite checks it again.
  return {
    kind,
    ...(channel === undefined ? { fxReturn: s.target.fxReturn } : { channel }),
    ...(s.band === undefined ? {} : { band: s.band }),
    ...(s.bus === undefined ? {} : { bus: s.bus }),
    ...(field !== null ? { set: { [field]: value } } : kind === 'eq-on' ? { on: value } : { levelDb: value }),
  } as SoundcheckWrite;
}

const upTo = (count: number): number[] => Array.from({ length: count }, (_, i) => i + 1);

/** Every setting the §3 ceiling covers on one channel or FX return. */
function settingsOf(target: SoundcheckTarget): Setting[] {
  if (target.fxReturn !== undefined) return [{ id: 'fx-return-level', target }];
  return SETTING_IDS.flatMap((id): Setting[] => {
    const { kind } = SPECS[id];
    if (kind === 'fx-return') return [];
    if (kind === 'eq-band') return upTo(EQ_BAND_COUNT).map((band) => ({ id, target, band }));
    if (kind === 'fx-send') return upTo(BUS_COUNT).map((bus) => ({ id, target, bus }));
    return [{ id, target }];
  });
}

const ALL_TARGETS: readonly SoundcheckTarget[] = [
  ...upTo(CHANNEL_COUNT).map((channel) => ({ channel })),
  ...upTo(FX_RETURN_COUNT).map((fxReturn) => ({ fxReturn })),
];

function readSetting(setting: Setting, lines: ReadonlyMap<string, string>): Reading | null {
  const { token: at, codec } = specOf(setting);
  const token = lines.get(nodePath(setting))?.trim().split(/\s+/)[at];
  const value = token === undefined ? null : codec.parse(token);
  return value === null ? null : { value, token: token! };
}

type Readings = ReadonlyMap<string, Reading>;

/** Every setting on `target`, or the /node path of the first one that does not read. */
function readTargetSettings(target: SoundcheckTarget, lines: ReadonlyMap<string, string>): Readings | string {
  const readings = new Map<string, Reading>();
  for (const setting of settingsOf(target)) {
    const reading = readSetting(setting, lines);
    if (reading === null) return nodePath(setting);
    readings.set(settingKey(setting), reading);
  }
  return readings;
}

// ── Planning one step ────────────────────────────────────────────────────────

interface Change {
  setting: Setting;
  value: SettingValue;
}

const isIndex = (n: unknown, count: number): n is number => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= count;

/** The settings one write names, or null when it is malformed. */
function changesOf(write: SoundcheckWrite): Change[] | null {
  const ids = SETTING_IDS.filter((id) => SPECS[id].kind === write.kind);
  const target: SoundcheckTarget = write.kind === 'fx-return' ? { fxReturn: write.fxReturn } : { channel: write.channel };
  const place: Setting = {
    id: ids[0],
    target,
    ...(write.kind === 'eq-band' ? { band: write.band } : {}),
    ...(write.kind === 'fx-send' ? { bus: write.bus } : {}),
  };
  const inRange =
    (target.channel === undefined ? isIndex(target.fxReturn, FX_RETURN_COUNT) : isIndex(target.channel, CHANNEL_COUNT)) &&
    (write.kind !== 'eq-band' || isIndex(write.band, EQ_BAND_COUNT)) &&
    (write.kind !== 'fx-send' || isIndex(write.bus, BUS_COUNT));
  if (ids.length === 0 || !inRange) return null;
  if (write.kind === 'eq-on') return [{ setting: place, value: write.on }];
  if (!('set' in write)) return [{ setting: place, value: write.levelDb }];
  const out: Change[] = [];
  for (const [field, value] of Object.entries(write.set) as Array<[string, SettingValue | undefined]>) {
    if (value === undefined) continue;
    const id = ids.find((candidate) => SPECS[candidate].field === field);
    if (id === undefined) return null;
    out.push({ setting: { ...place, id }, value });
  }
  return out;
}

/** The held step as settings of ONE channel or FX return, or null when it is malformed. */
export function changesOfStep(writes: readonly SoundcheckWrite[]): { target: SoundcheckTarget; changes: Change[] } | null {
  const changes: Change[] = [];
  for (const write of writes) {
    const parsed = changesOf(write);
    if (parsed === null) return null;
    changes.push(...parsed);
  }
  const target = changes[0]?.setting.target;
  if (target === undefined || changes.some((c) => targetKey(c.setting.target) !== targetKey(target))) return null;
  if (new Set(changes.map((c) => settingKey(c.setting))).size !== changes.length) return null;
  return { target, changes };
}

const around = (from: number, distance: Distance): Range =>
  'db' in distance ? [from - distance.db, from + distance.db] : [from / distance.ratio, from * distance.ratio];
const inside = (value: number, [low, high]: Range): boolean => {
  const slack = EPSILON * Math.max(1, Math.abs(value));
  return value >= low - slack && value <= high + slack;
};

/** The console position for `value`, moved one position inward when rounding left a limit. null = none fits. */
function quantize(grid: ConsoleGrid, value: number, ranges: readonly Range[]): number | null {
  const nearest = gridIndex(grid, value);
  const fits = (index: number): boolean => ranges.every((range) => inside(gridValue(grid, index), range));
  return [nearest, nearest - 1, nearest + 1].find(fits) ?? null;
}

const CUT_TYPES: readonly SettingValue[] = ['LCut', 'HCut'];

type Plan = { ok: true; changes: Change[] } | { ok: false; error: string };

/**
 * Preconditions on the EQ, clamps, budgets and quantizing (§6, §7). `baseline`
 * is the ledger value the session budget counts from. The result holds only the
 * settings that really move, in send order.
 */
function planStep(target: SoundcheckTarget, wanted: readonly Change[], readings: Readings, baseline: (s: Setting) => SettingValue): Plan {
  const now = (s: Setting): SettingValue => readings.get(settingKey(s))!.value;
  const refuse = (error: string): Plan => ({ ok: false, error });
  const eqOn: Setting = { id: 'eq-on', target };
  const hpfOn: Setting = { id: 'hpf-on', target };
  const isChannel = target.channel !== undefined;
  const eqWasOn = isChannel && now(eqOn) === true;
  const eqWillBeOn = isChannel && (wanted.find((c) => c.setting.id === 'eq-on')?.value ?? eqWasOn) === true;
  // A switched-off EQ counts as flat.
  const heardGain = (band: number): number => (eqWasOn ? (now({ id: 'eq-gain', target, band }) as number) : 0);

  const changes: Change[] = [];
  for (const { setting, value } of wanted) {
    const { codec, limit = {} } = specOf(setting);
    const label = settingLabel(setting);
    const current = now(setting);
    if (codec.grid === null) {
      const position = codec.position(value);
      if (position < 0) return refuse(COPY.staleStep);
      if (setting.id === 'eq-type' && CUT_TYPES.includes(value)) return refuse(COPY.cutBand(setting.band!));
      const moved = position - codec.position(current);
      if (setting.id === 'compressor-ratio' && Math.abs(moved) > 1) return refuse(COPY.overStep(label));
      if (moved !== 0) changes.push({ setting, value });
      continue;
    }

    if (typeof value !== 'number' || !Number.isFinite(value)) return refuse(COPY.staleStep);
    // The high-pass distances compare what is engaged: from off, one step may
    // engage it anywhere in its fixed limit (ADR-0176, Consequences).
    const isHpf = setting.id === 'hpf-freq';
    const steps: Range[] = [];
    if (limit.step && (!isHpf || now(hpfOn) === true)) steps.push(around(current as number, limit.step));
    if (setting.id === 'eq-gain' && eqWillBeOn) steps.push(around(heardGain(setting.band!), { db: EQ_GAIN_STEP_DB }));
    const budgets: Range[] = [];
    if (limit.fixed) budgets.push(limit.fixed);
    if (limit.budget && (!isHpf || baseline(hpfOn) === true)) budgets.push(around(baseline(setting) as number, limit.budget));
    if (!budgets.every((range) => inside(value, range))) return refuse(COPY.overBudget(label));
    if (!steps.every((range) => inside(value, range))) return refuse(COPY.overStep(label));
    const position = quantize(codec.grid, value, [...steps, ...budgets]);
    // No console position meets every limit: the whole step goes, not just this setting (§1).
    if (position === null) return refuse(COPY.overStep(label));
    if (position !== codec.position(current)) changes.push({ setting, value: gridValue(codec.grid, position) });
  }

  if (isChannel) {
    const switched = eqWasOn !== eqWillBeOn;
    for (const band of upTo(EQ_BAND_COUNT)) {
      const isCut = CUT_TYPES.includes(now({ id: 'eq-type', target, band }));
      const touched = changes.some((c) => c.setting.band === band);
      if (isCut && (switched || (touched && eqWasOn))) return refuse(COPY.cutBand(band));
      if (!switched) continue;
      const gain: Setting = { id: 'eq-gain', target, band };
      const stored = (changes.find((c) => settingKey(c.setting) === settingKey(gain))?.value ?? now(gain)) as number;
      const before = heardGain(band);
      const after = eqWillBeOn ? stored : 0;
      if (Math.abs(after - before) <= EPSILON) continue;
      if (!inside(after, EQ_GAIN_BUDGET_DB)) return refuse(COPY.overBudget(settingLabel(gain)));
      if (!inside(after, around(before, { db: EQ_GAIN_STEP_DB }))) return refuse(COPY.overStep(settingLabel(gain)));
    }
  }

  if (changes.length === 0) return refuse(COPY.alreadySet);
  return { ok: true, changes: inSwitchOrder(changes) };
}

/** Off switches first and on switches last, so half a step is never the loud half. */
function inSwitchOrder(changes: readonly Change[]): Change[] {
  const rank = ({ setting, value }: Change): number => (isSwitch(setting) ? (value === true ? 1 : -1) : 0);
  return [...changes].sort((a, b) => rank(a) - rank(b));
}

// ── The ledger (§10, §14) ────────────────────────────────────────────────────

interface LedgerEntry {
  setting: Setting;
  /** What revert restores and what session budgets count from. */
  baseline: SettingValue;
  /** The desk's last text for an unwritten setting. Any other value is the engineer's own change. */
  seen: SettingValue;
  /** Set from the moment a write is attempted until its restore is confirmed. */
  written: { owned: SettingValue[]; order: number } | null;
}

interface Ledger {
  ip: string;
  entries: Map<string, LedgerEntry>;
}

/** Whose value the desk holds. A desk change becomes the new baseline. */
function reconcile(entry: LedgerEntry, reading: Reading): 'ours' | 'baseline' | 'desk' {
  const { matches } = specOf(entry.setting).codec;
  if (entry.written?.owned.some((value) => matches(value, reading))) return 'ours';
  const unchanged = entry.written ? matches(entry.baseline, reading) : sameValue(entry.seen, reading.value);
  entry.written = null;
  entry.seen = reading.value;
  if (unchanged) return 'baseline';
  entry.baseline = reading.value;
  return 'desk';
}

/**
 * Newest first, block by block. Inside a block a switch that goes back to off
 * goes first and one that goes back to on goes last, so stored settings are not
 * heard on their way back.
 */
function revertOrder(entries: readonly LedgerEntry[]): LedgerEntry[] {
  const newest = new Map<string, number>();
  for (const e of entries) newest.set(blockKey(e.setting), Math.max(newest.get(blockKey(e.setting)) ?? 0, e.written!.order));
  const rank = (e: LedgerEntry): number => (isSwitch(e.setting) ? (e.baseline === true ? 1 : -1) : 0);
  return [...entries].sort(
    (a, b) =>
      newest.get(blockKey(b.setting))! - newest.get(blockKey(a.setting))! || rank(a) - rank(b) || b.written!.order - a.written!.order
  );
}

// ── The writer ───────────────────────────────────────────────────────────────

type WriteSettings = Partial<Pick<AppSettings, 'consoleNetworkConsentGranted'>> &
  Partial<Record<typeof VIRTUAL_SOUNDCHECK_APPLY_SETTING, boolean>>;

/** The active Virtual Soundcheck session, as main holds it. */
export interface SoundcheckWriteSession {
  sessionId: string;
  ip: string;
  /** The session's ONE shared socket (ADR-0175). */
  createSocket: () => ConsoleDiscoverySocket;
  /** True once the engineer confirmed the recorded track that feeds `channel`. */
  isMappingConfirmed: (channel: number) => boolean;
}

/** One recommendation as main holds it. The renderer only ever names its id. */
export interface SoundcheckHeldStep {
  stepId: string;
  writes: readonly SoundcheckWrite[];
}

export interface SoundcheckArmState {
  arm: 'disarmed' | 'arming' | 'armed';
  /** Epoch ms of the idle relock, or null when disarmed. */
  relockAt: number | null;
}

export interface SoundcheckConsoleWriterDeps {
  /** Read again for every gate check and before every datagram. */
  getSettings: () => WriteSettings;
  getSession: () => SoundcheckWriteSession | null;
  /** null for an unknown or stale id. */
  getStep: (stepId: string) => SoundcheckHeldStep | null;
  /** userData `console-captures`. */
  capturesDir: string;
  /** Creates the folder when needed. */
  writeFile: (filePath: string, contents: string) => Promise<void>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Runs `callback` once after `ms`; the result cancels it. */
  startTimer: (ms: number, callback: () => void) => () => void;
  onArmState: (state: SoundcheckArmState) => void;
  log: (message: string) => void;
  logWarn: (message: string) => void;
  queryOptions?: ConsoleQueryOptions;
}

/** Everything that can relock the session, plus the two that keep it open (§15). */
export type SoundcheckWriterEvent =
  | { type: 'link'; online: boolean }
  | { type: 'measurement-completed' }
  | { type: 'session-ended' | 'console-changed' | 'suspend' | 'lock-screen' | 'consent-revoked' | 'apply-setting-off' | 'feature-flag-off' };

export type SoundcheckArmResult = { success: true; snapshotPath: string } | { success: false; error: string };

export type SoundcheckApplyResult =
  | { outcome: 'applied' }
  /** Nothing was sent. */
  | { outcome: 'refused'; error: string }
  /** Something was sent and the desk did not confirm all of it. */
  | { outcome: 'unconfirmed'; error: string };

export interface SoundcheckKeptChange {
  target: SoundcheckTarget;
  change: SoundcheckKeptDeskChange;
}

export type SoundcheckRevertResult = ({ success: true } | { success: false; error: string }) & {
  /** Settings now confirmed back at their baseline. */
  restored: number;
  /** Settings the desk changed. The desk value stayed. */
  kept: SoundcheckKeptChange[];
};

export interface SoundcheckConsoleWriter {
  arm(): Promise<SoundcheckArmResult>;
  disarm(): void;
  applyStep(stepId: unknown): Promise<SoundcheckApplyResult>;
  revertChannel(target: SoundcheckTarget): Promise<SoundcheckRevertResult>;
  revertSession(): Promise<SoundcheckRevertResult>;
  handleEvent(event: SoundcheckWriterEvent): void;
  getArmState(): SoundcheckArmState;
  /** True while the ledger holds a written setting for `target`, or for any target when omitted. */
  canRevert(target?: SoundcheckTarget): boolean;
}

interface Armed {
  sessionId: string;
  ip: string;
  consoleKey: string;
  relockAt: number;
  cancelTimer: () => void;
}

const errorText = (err: unknown): string => {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? `${code}: ${String(err)}` : String(err);
};

function muteError(reason: string, strip: string): string {
  switch (reason) {
    case 'strip-off':
      return COPY.stripOff(strip);
    case 'fader-down':
      return COPY.faderDown(strip);
    case 'source-off':
    case 'source-unreadable':
      return COPY.sourceOff(strip);
    case 'mute-group':
      return COPY.muteGroup(strip);
    default:
      return COPY.dca(strip);
  }
}

export function createSoundcheckConsoleWriter(deps: SoundcheckConsoleWriterDeps): SoundcheckConsoleWriter {
  /** By console IP and identity, so a revert can only ever meet its own console. */
  const ledgers = new Map<string, Ledger>();
  let armed: Armed | null = null;
  let arming: AbortController | null = null;
  let linkOnline = false;
  let busy = false;
  let writeOrder = 0;

  const warn = (message: string): void => deps.logWarn(`console-soundcheck-write: ${message}`);

  // ── Arm state ──────────────────────────────────────────────────────────────

  const getArmState = (): SoundcheckArmState =>
    armed ? { arm: 'armed', relockAt: armed.relockAt } : { arm: arming ? 'arming' : 'disarmed', relockAt: null };
  const publish = (): void => deps.onArmState(getArmState());

  function relock(reason: string): void {
    if (!armed && !arming) return;
    deps.log(`console-soundcheck-write: disarmed (${reason})`);
    armed?.cancelTimer();
    armed = null;
    arming?.abort();
    arming = null;
    publish();
  }

  /** Restarts the idle relock. An arm that already ran out ends here: the timer can be late. */
  function touch(): void {
    if (!armed) return;
    if (deps.now() >= armed.relockAt) return relock('idle');
    armed.cancelTimer();
    armed.relockAt = deps.now() + SOUNDCHECK_IDLE_RELOCK_MS;
    armed.cancelTimer = deps.startTimer(SOUNDCHECK_IDLE_RELOCK_MS, () => relock('idle'));
    publish();
  }

  // ── Gates (§8). Read again on every call. ──────────────────────────────────

  type Gate = () => string | null;

  const consentGate: Gate = () => (deps.getSettings().consoleNetworkConsentGranted === true ? null : COPY.needsConsent);

  const armGate: Gate = () => {
    const noConsent = consentGate();
    if (noConsent) return noConsent;
    if (deps.getSettings()[VIRTUAL_SOUNDCHECK_APPLY_SETTING] !== true) return COPY.needsSetting;
    if (!deps.getSession()) return COPY.needsSession;
    return linkOnline ? null : COPY.needsLink;
  };

  const applyGate: Gate = () => {
    const closed = armGate();
    if (closed) {
      relock('a gate closed');
      return closed;
    }
    if (!armed) return COPY.needsArm;
    const session = deps.getSession()!;
    if (session.sessionId !== armed.sessionId || session.ip !== armed.ip) {
      relock('the session changed');
      return COPY.needsArm;
    }
    // The timer can be late, for one after the Mac slept.
    if (deps.now() >= armed.relockAt) {
      relock('idle');
      return COPY.needsArm;
    }
    return null;
  };

  // ── Console reads, all over the session socket ─────────────────────────────

  const readDeps = (session: SoundcheckWriteSession) => ({ createSocket: session.createSocket, log: deps.log, logWarn: deps.logWarn });

  /** Consent is checked before the socket is touched, on every read. */
  function assertedConsent(): Pick<AppSettings, 'consoleNetworkConsentGranted'> {
    const settings = { consoleNetworkConsentGranted: deps.getSettings().consoleNetworkConsentGranted === true };
    assertConsoleNetworkConsent(settings);
    return settings;
  }

  async function readConsoleKey(session: SoundcheckWriteSession): Promise<string> {
    assertedConsent();
    const id = await queryConsole(readDeps(session), session.ip, '/xinfo', parseXInfoReply, deps.queryOptions);
    return JSON.stringify([session.ip, id.ip, id.name, id.model, id.firmware]);
  }

  async function readLines(session: SoundcheckWriteSession, paths: Iterable<string>): Promise<Map<string, string>> {
    const lines = new Map<string, string>();
    for (const nodeAt of new Set(paths)) {
      assertedConsent();
      lines.set(nodeAt, await readNodeLine(readDeps(session), session.ip, nodeAt, deps.queryOptions, 1));
    }
    return lines;
  }

  function parsed<T>(lines: ReadonlyMap<string, string>, at: string, parse: (line: string) => T | null | undefined): T {
    const value = parse(lines.get(at)!);
    if (value === null || value === undefined) throw new Error(`"${at}" came back in a form Sound Buddy does not read`);
    return value;
  }

  /**
   * The fresh pre-read. Returns a refusal from the mute guard (§9) or the desk
   * preconditions (§6), or the lines. Throws when the desk does not answer.
   */
  async function preRead(
    session: SoundcheckWriteSession,
    target: SoundcheckTarget,
    changes: readonly Change[]
  ): Promise<{ error: string } | { lines: ReadonlyMap<string, string> }> {
    if (target.channel === undefined) {
      const mixPath = nodePath({ id: 'fx-return-level', target });
      const groupPath = buildFxReturnGroupPath(target.fxReturn);
      const dcaPaths = upTo(DCA_COUNT).map(buildDcaPath);
      const lines = await readLines(session, [mixPath, groupPath, buildMuteGroupsPath(), ...dcaPaths]);
      const mute = effectiveMute(
        parsed(lines, mixPath, (line) => parseConsoleSurfaces(line).fxReturns[0]),
        parsed(lines, groupPath, parseGroupLine),
        parsed(lines, buildMuteGroupsPath(), parseMuteGroupsLine),
        dcaPaths.map((at) => parsed(lines, at, parseDcaLine)),
        'none'
      );
      return mute.muted ? { error: muteError(mute.reason, `FX return ${target.fxReturn}`) } : { lines };
    }

    const strip = `Channel ${target.channel}`;
    if (!session.isMappingConfirmed(target.channel)) return { error: COPY.mapping(strip) };
    const read = await readSoundcheckChannel(readDeps(session), assertedConsent(), session.ip, target.channel, { queryOptions: deps.queryOptions });
    if (read.mute.muted) return { error: muteError(read.mute.reason, strip) };
    const kinds = new Set(changes.map((c) => specOf(c.setting).kind));
    if (kinds.has('compressor') && read.strip.dynamics.mode !== 'COMP') return { error: COPY.compressorMode };
    if (kinds.has('gate') && read.strip.gate.mode === 'DUCK') return { error: COPY.gateMode };
    const buses = changes.flatMap((c) => (c.setting.bus === undefined ? [] : [c.setting.bus]));
    if (buses.length > 0) {
      const sourcePaths = upTo(FX_SOURCE_SLOT_COUNT).map(buildFxSourcePath);
      const lines = await readLines(session, sourcePaths);
      const fxBuses = sourcePaths.flatMap((at) => parsed(lines, at, parseFxSourceLine).buses);
      for (const bus of buses) {
        if (!fxBuses.includes(bus)) return { error: COPY.sendBus(bus) };
        if (!isActiveSend(read.sends[bus - 1])) return { error: COPY.sendOff(bus) };
      }
    }
    return { lines: read.lines };
  }

  // ── Sending ────────────────────────────────────────────────────────────────

  /** One setting is one message, so packets and ledger entries pair up by index. */
  function encodeChange({ setting, value }: Change): Uint8Array {
    const [message]: OscMessage[] = buildSoundcheckWrite(toWrite(setting, value));
    return encodeSoundcheckWriteMessage(message);
  }

  /** Sends each packet once, in order. `gate` is asked right before each one; `sent` counts attempts. */
  async function transmit(
    session: SoundcheckWriteSession,
    packets: readonly Uint8Array[],
    gate: Gate
  ): Promise<{ sent: number; stopped: string | null }> {
    let sent = 0;
    let client: ConsoleDiscoverySocket | null = null;
    const failure: { error: Error | null } = { error: null };
    try {
      const closed = gate();
      if (closed) return { sent, stopped: closed };
      const socket = session.createSocket();
      client = socket;
      await new Promise<void>((resolve, reject) => {
        socket.on('error', (err) => {
          failure.error = err;
          reject(err);
        });
        socket.bind(resolve);
      });
      for (const packet of packets) {
        if (sent > 0) await deps.sleep(SOUNDCHECK_MESSAGE_SPACING_MS);
        const stopped = gate();
        if (stopped) return { sent, stopped };
        if (failure.error) throw failure.error;
        sent += 1;
        socket.send(packet, CONSOLE_OSC_PORT, session.ip);
        touch();
      }
      return { sent, stopped: null };
    } catch (err) {
      warn(`send to ${session.ip} stopped after ${sent} of ${packets.length} messages: ${errorText(err)}`);
      return { sent, stopped: COPY.sendStopped };
    } finally {
      client?.close();
    }
  }

  // ── Operations ─────────────────────────────────────────────────────────────

  /** One operation at a time. A second one is refused, never queued. */
  async function exclusive<T>(whenBusy: T, run: () => Promise<T>): Promise<T> {
    if (busy) return whenBusy;
    busy = true;
    try {
      return await run();
    } finally {
      busy = false;
    }
  }

  /** Folds a complete snapshot into the ledger. A setting still written keeps its first baseline (§15). */
  function recordBaseline(consoleKey: string, ip: string, scene: string): void {
    const lines = new Map(scene.split('\n').map((line) => [line.split(/\s/, 1)[0], line]));
    const snapshot = ALL_TARGETS.flatMap((target) => {
      const readings = readTargetSettings(target, lines);
      if (typeof readings === 'string') throw new Error(`"${readings}" in the snapshot does not read`);
      return settingsOf(target).map((setting) => ({ setting, value: readings.get(settingKey(setting))!.value }));
    });
    const ledger = ledgers.get(consoleKey) ?? { ip, entries: new Map<string, LedgerEntry>() };
    for (const { setting, value } of snapshot) {
      const key = settingKey(setting);
      const known = ledger.entries.get(key);
      if (known && (known.written || sameValue(known.seen, value))) continue;
      ledger.entries.set(key, { setting, baseline: value, seen: value, written: null });
    }
    ledgers.set(consoleKey, ledger);
  }

  async function runArm(): Promise<SoundcheckArmResult> {
    const fail = (error: string): SoundcheckArmResult => {
      relock('arming failed');
      return { success: false, error };
    };
    relock('arming again');
    const closed = armGate();
    if (closed) return fail(closed);
    const session = deps.getSession()!;
    const walk = new AbortController();
    arming = walk;
    publish();
    /** A relock event during the walk, a closed gate or another session all end the arm. */
    const interrupted = (): string | null => {
      if (walk.signal.aborted) return armGate() ?? COPY.armStopped;
      return armGate() ?? (deps.getSession()?.sessionId === session.sessionId ? null : COPY.armStopped);
    };

    const stamp = new Date(deps.now()).toISOString().replace(/[:.]/g, '-');
    const snapshotPath = path.join(deps.capturesDir, `soundcheck-${stamp}.local.scn`);
    let consoleKey: string;
    let scene: string;
    try {
      consoleKey = await readConsoleKey(session);
      scene = await captureSceneFromConsole({ ...readDeps(session), wait: deps.sleep }, assertedConsent(), session.ip, {
        name: 'Virtual Soundcheck',
        note: stamp,
        signal: walk.signal,
        queryOptions: deps.queryOptions,
      });
    } catch (err) {
      warn(`arm walk of ${session.ip} failed: ${errorText(err)}`);
      return fail(interrupted() ?? COPY.armStopped);
    }
    try {
      await deps.writeFile(snapshotPath, scene);
    } catch (err) {
      warn(`saving the arm snapshot for ${session.ip} failed: ${errorText(err)}`);
      return fail(COPY.snapshotUnsaved);
    }
    const stopped = interrupted();
    if (stopped) return fail(stopped);
    try {
      recordBaseline(consoleKey, session.ip, scene);
    } catch (err) {
      warn(`the arm snapshot of ${session.ip} is incomplete: ${errorText(err)}`);
      return fail(COPY.armStopped);
    }
    arming = null;
    armed = { sessionId: session.sessionId, ip: session.ip, consoleKey, relockAt: deps.now() + SOUNDCHECK_IDLE_RELOCK_MS, cancelTimer: () => undefined };
    deps.log(`console-soundcheck-write: armed for ${session.ip}`);
    touch();
    return { success: true, snapshotPath };
  }

  async function runApply(stepId: unknown): Promise<SoundcheckApplyResult> {
    const refuse = (error: string): SoundcheckApplyResult => ({ outcome: 'refused', error });
    const closed = applyGate();
    if (closed) return refuse(closed);
    const session = deps.getSession()!;
    const { consoleKey } = armed!;

    const step = typeof stepId === 'string' ? deps.getStep(stepId) : null;
    const wanted = step && step.stepId === stepId ? changesOfStep(step.writes) : null;
    if (!wanted) return refuse(COPY.staleStep);
    const { target } = wanted;
    if (!wanted.changes.every((c) => SOUNDCHECK_REACHABLE_KINDS.includes(specOf(c.setting).kind))) return refuse(COPY.suggestOnly);

    let lines: ReadonlyMap<string, string>;
    try {
      if ((await readConsoleKey(session)) !== consoleKey) {
        relock('a different console answered');
        return refuse(COPY.otherConsole);
      }
      const before = await preRead(session, target, wanted.changes);
      if ('error' in before) return refuse(before.error);
      lines = before.lines;
    } catch (err) {
      warn(`read of ${targetKey(target)} at ${session.ip} before step ${step!.stepId} failed: ${errorText(err)}`);
      return refuse(COPY.unreadable);
    }
    // Before the ledger is touched: after a relock these lines may come from another console.
    const lost = applyGate();
    if (lost) return refuse(lost);
    const readings = readTargetSettings(target, lines);
    if (typeof readings === 'string') {
      warn(`"${readings}" at ${session.ip} does not read; step ${step!.stepId} refused`);
      return refuse(COPY.unreadable);
    }

    const { entries } = ledgers.get(consoleKey)!;
    for (const setting of settingsOf(target)) reconcile(entries.get(settingKey(setting))!, readings.get(settingKey(setting))!);
    const plan = planStep(target, wanted.changes, readings, (s) => entries.get(settingKey(s))!.baseline);
    if (!plan.ok) return refuse(plan.error);
    // A newer measurement can replace the step while the desk is being read.
    if (deps.getStep(step!.stepId) === null) return refuse(COPY.staleStep);

    let packets: Uint8Array[];
    try {
      packets = plan.changes.map(encodeChange);
    } catch (err) {
      warn(`encoder refused step ${step!.stepId} for ${session.ip}: ${errorText(err)}`);
      return refuse(COPY.staleStep);
    }

    // In the ledger before the first datagram, so a lost reply can still be reverted.
    const attempts = plan.changes.map(({ setting, value }) => {
      const entry = entries.get(settingKey(setting))!;
      const previous = entry.written;
      entry.written = { owned: [...(previous?.owned ?? []), value], order: ++writeOrder };
      return { entry, value, previous };
    });
    const { sent, stopped } = await transmit(session, packets, applyGate);
    for (const { entry, previous } of attempts.slice(sent)) entry.written = previous;
    if (stopped) relock('a send stopped');
    if (sent === 0) return refuse(stopped!);
    deps.log(`console-soundcheck-write: sent ${sent} of ${packets.length} messages for ${targetKey(target)} to ${session.ip}`);

    await deps.sleep(SOUNDCHECK_SETTLE_MS);
    const landed = attempts.slice(0, sent);
    try {
      const after = await readLines(session, landed.map(({ entry }) => nodePath(entry.setting)));
      let mismatched = 0;
      for (const { entry, value } of landed) {
        const reading = readSetting(entry.setting, after);
        if (reading === null) throw new Error(`"${nodePath(entry.setting)}" does not read`);
        if (specOf(entry.setting).codec.matches(value, reading)) {
          entry.written!.owned = [value];
          continue;
        }
        mismatched += 1;
        entry.written!.owned.push(reading.value);
        warn(`${settingKey(entry.setting)} at ${session.ip} reads ${reading.token} after a write of ${String(value)}`);
      }
      if (mismatched > 0) {
        relock('the read back differs');
        return { outcome: 'unconfirmed', error: COPY.mismatch };
      }
    } catch (err) {
      warn(`read back of ${targetKey(target)} at ${session.ip} failed: ${errorText(err)}`);
      relock('the read back failed');
      return { outcome: 'unconfirmed', error: COPY.unanswered };
    }
    return stopped ? { outcome: 'unconfirmed', error: COPY.stoppedPartWay } : { outcome: 'applied' };
  }

  function writtenEntries(ip: string | undefined, target?: SoundcheckTarget): Array<{ consoleKey: string; entry: LedgerEntry }> {
    return [...ledgers]
      .filter(([, ledger]) => ledger.ip === ip)
      .flatMap(([consoleKey, ledger]) =>
        [...ledger.entries.values()]
          .filter((e) => e.written && (!target || targetKey(e.setting.target) === targetKey(target)))
          .map((entry) => ({ consoleKey, entry }))
      );
  }

  /** Consent only (§14): no arm, no Labs setting, no clamp, no budget, no mute guard. */
  async function runRevert(target?: SoundcheckTarget): Promise<SoundcheckRevertResult> {
    const kept: SoundcheckKeptChange[] = [];
    let restored = 0;
    const fail = (error: string): SoundcheckRevertResult => ({ success: false, error, restored, kept });
    const session = deps.getSession();
    const closed = consentGate() ?? (session ? null : COPY.needsSession);
    if (closed || !session) return fail(closed ?? COPY.needsSession);
    const gate: Gate = () => consentGate() ?? (deps.getSession()?.sessionId === session.sessionId ? null : COPY.needsSession);
    const written = writtenEntries(session.ip, target);
    if (written.length === 0) return fail(COPY.nothingToRevert);

    let mismatched = false;
    /** Blocks that still hold a wrong value. */
    const wrongBlocks = new Set<string>();
    try {
      const consoleKey = await readConsoleKey(session);
      const mine = written.filter((w) => w.consoleKey === consoleKey).map((w) => w.entry);
      if (mine.length === 0) return fail(COPY.revertOtherConsole);
      for (const entry of revertOrder(mine)) {
        const { setting } = entry;
        const at = nodePath(setting);
        const read = async (): Promise<Reading> => {
          const reading = readSetting(setting, await readLines(session, [at]));
          if (reading === null) throw new Error(`"${at}" does not read`);
          return reading;
        };
        const now = await read();
        // Asked again for every setting, and before the ledger learns from the
        // reading: a session revert is long enough for the console to be swapped.
        if ((await readConsoleKey(session)) !== consoleKey) {
          warn(`revert stopped after ${restored} settings: a different console answered at ${session.ip}`);
          relock('a different console answered');
          return fail(COPY.revertOtherConsole);
        }
        const holder = reconcile(entry, now);
        if (holder === 'baseline') {
          restored += 1;
          continue;
        }
        if (holder === 'desk') {
          const { band, bus, id } = setting;
          kept.push({
            target: setting.target,
            change: { parameter: id, ...(band && { band }), ...(bus && { bus }), unit: specOf(setting).unit, deskValue: now.value },
          });
          continue;
        }
        // Switching on now would make the wrong value heard. The switch stays revertible.
        if (isSwitch(setting) && entry.baseline === true && wrongBlocks.has(blockKey(setting))) {
          warn(`${settingKey(setting)} at ${session.ip} stays off: another setting behind it did not go back`);
          continue;
        }
        const { sent, stopped } = await transmit(session, [encodeChange({ setting, value: entry.baseline })], gate);
        if (sent === 0) return fail(stopped!);
        await deps.sleep(SOUNDCHECK_SETTLE_MS);
        const after = await read();
        if (specOf(setting).codec.matches(entry.baseline, after)) {
          entry.written = null;
          entry.seen = after.value;
          restored += 1;
          continue;
        }
        entry.written!.owned.push(after.value);
        warn(`${settingKey(setting)} at ${session.ip} reads ${after.token} after a revert to ${String(entry.baseline)}`);
        relock('a revert read back differs');
        mismatched = true;
        wrongBlocks.add(blockKey(setting));
        // With its switch in the wrong state, the rest of a block could be heard.
        if (isSwitch(setting)) break;
      }
    } catch (err) {
      warn(`revert at ${session.ip} stopped after ${restored} settings: ${errorText(err)}`);
      relock('a revert read failed');
      return fail(gate() ?? COPY.revertStopped);
    }
    return mismatched ? fail(COPY.revertMismatch) : { success: true, restored, kept };
  }

  const revertBusy: SoundcheckRevertResult = { success: false, error: COPY.busy, restored: 0, kept: [] };

  return {
    arm: () => exclusive<SoundcheckArmResult>({ success: false, error: COPY.busy }, runArm),
    disarm: () => relock('by the engineer'),
    applyStep: (stepId) => exclusive<SoundcheckApplyResult>({ outcome: 'refused', error: COPY.busy }, () => runApply(stepId)),
    revertChannel: (target) => exclusive(revertBusy, () => runRevert(target)),
    revertSession: () => exclusive(revertBusy, () => runRevert()),
    handleEvent: (event) => {
      if (event.type === 'measurement-completed') return touch();
      if (event.type === 'link') {
        linkOnline = event.online;
        if (event.online) return;
      }
      relock(event.type);
    },
    getArmState,
    canRevert: (target) => writtenEntries(deps.getSession()?.ip, target).length > 0,
  };
}
