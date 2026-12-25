// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// The Virtual Soundcheck state machine (ADR-0176). One run at a time, for one
// channel:
//
//   preflight → ambient → baseline → identify → recommend          (suggest)
//   recommend → apply → measure → compare → recommend | revert     (armed)
//
// `apply` covers the writer's own settle and read-back. The pass a write lands
// in is never measured. Any halt condition ends the run at once: a step that
// has not left yet is not sent, and one that is being sent finishes its read-back.
//
// Every value comes from the pure soundcheck engines and is held here by step
// id. Nothing from the renderer reaches the writer except such an id. All
// effects are injected, so the whole machine runs in tests with fakes.

import type { SoundcheckWrite, SoundcheckWriteKind } from '@sound-buddy/console/dist-cjs/index.js';
import type {
  EqRecommendation,
  SoundcheckPassMeasurement,
  SoundcheckRecommendation,
  SystemResponse,
} from '@sound-buddy/audio-engine/dist-cjs/soundcheck/index';
import type { ChannelEq, EqBand, HpfSlope } from '@sound-buddy/audio-engine/dist-cjs/vocal-eq/peq';
import type { PlaybackOptions, EngineSoundcheck } from '../ipc/engine-loader';
import type { PlaybackLineListener } from '../ipc/playback';
import type { SessionPeaksDto } from '../ipc/api';
import { parseConsoleFreq } from '../ipc/console-eq-signals';
import {
  SOUNDCHECK_WRITE_COPY,
  type SoundcheckHeldStep,
  type SoundcheckRevertResult,
  type SoundcheckTarget,
} from '../ipc/console-soundcheck-write';
import type { SoundcheckChannelRead } from '../ipc/console-soundcheck-read';
import type {
  SoundcheckActivity,
  SoundcheckKeptDeskChange,
  SoundcheckParameterChangeDto,
  SoundcheckRecommendationDto,
  SoundcheckResult,
  SoundcheckRole,
  SoundcheckSessionState,
  SoundcheckStage,
  SoundcheckVerdict,
  StartSoundcheckSessionRequest,
} from '../ipc/virtual-soundcheck-contract';
import { SOUNDCHECK_COPY as COPY } from './copy';
import {
  ambientFrom,
  createPassCollector,
  passesAgree,
  usablePoints,
  type AmbientMeasurement,
  type PassCollector,
  type PassEngine,
  type PassMeasurement,
  type PassTick,
} from './measurement-pass';
import { createSoundcheckSession, type SoundcheckSessionDeps } from './session';

// ── Limits ───────────────────────────────────────────────────────────────────

export const PASS_GUARD_MS = 400;
export const MIN_PASS_TICKS = 10;
/** Lets the room settle after playback stops. Longer than stream.py's 1.5 s clip latch. */
export const AMBIENT_SETTLE_MS = 1600;
export const AMBIENT_MS = 3000;
export const LOOP_SECS = 10;
export const MIN_LOOP_SECS = 6;
export const MAX_STAGE_ITERATIONS = 3;
export const IDENTIFY_RISE_DB = 12;
export const MIN_USABLE_FIT_SHARE = 0.6;
export const MAX_MEASUREMENT_GAP_MS = 1000;
/** How long preflight waits for the first mic tick or meter frame. */
export const FLOW_WAIT_MS = 3000;
const FLOW_POLL_MS = 100;
/** Added to the loop length before a missing loop report ends the run. */
export const LOOP_REPORT_MARGIN_MS = 10_000;

const BASELINE_PASSES = 2;
const MS_PER_SECOND = 1000;
const DB_PER_AMPLITUDE_DECADE = 20;
const SILENCE_DB = -120;
const EPSILON = 1e-6;
const FX_RETURNS_PER_SLOT = 2;
const PEAK_BYTES_PER_BUCKET = 2;
const PEAK_CENTER = 127.5;

// ── Phases ───────────────────────────────────────────────────────────────────

export type SoundcheckPhase =
  | 'idle'
  | 'preflight'
  | 'ambient'
  | 'baseline'
  | 'identify'
  | 'recommend'
  | 'apply'
  | 'measure'
  | 'compare'
  | 'revert'
  | 'halted'
  | 'done';

/** Every move the machine may make. enter() throws on any other. */
export const PHASE_TRANSITIONS: Readonly<Record<SoundcheckPhase, readonly SoundcheckPhase[]>> = {
  idle: ['preflight'],
  // straight to apply: the engineer pressed Apply on a step from an earlier run.
  preflight: ['ambient', 'apply', 'halted'],
  ambient: ['baseline', 'halted'],
  // done: the two passes disagree, so the verdict is inconclusive.
  baseline: ['identify', 'done', 'halted'],
  identify: ['recommend', 'halted'],
  recommend: ['recommend', 'apply', 'done', 'halted'],
  // recommend or done: the writer refused the step and sent nothing.
  apply: ['measure', 'recommend', 'done', 'halted'],
  // recommend or done: the pass after a revert.
  measure: ['compare', 'recommend', 'done', 'halted'],
  compare: ['recommend', 'revert', 'done', 'halted'],
  revert: ['measure', 'halted'],
  halted: ['preflight'],
  done: ['preflight'],
};

const PHASE_ACTIVITY: Readonly<Record<SoundcheckPhase, SoundcheckActivity>> = {
  idle: 'idle',
  preflight: 'measuring',
  ambient: 'measuring',
  baseline: 'measuring',
  identify: 'computing',
  recommend: 'computing',
  apply: 'applying',
  measure: 'measuring',
  compare: 'verifying',
  revert: 'reverting',
  halted: 'idle',
  done: 'idle',
};

export type SoundcheckHaltReason =
  | 'refused'
  | 'read-back'
  | 'link-lost'
  | 'measurement-gap'
  | 'mic-clipping'
  | 'track-clipping'
  | 'desk-changed'
  | 'playback'
  | 'wrong-channel'
  | 'unreadable'
  | 'stopped'
  | 'internal';

class SoundcheckHalt extends Error {
  constructor(
    readonly reason: SoundcheckHaltReason,
    /** What the engineer sees, or null when they stopped it themselves. */
    readonly copy: string | null
  ) {
    super(reason);
    this.name = 'SoundcheckHalt';
  }
}

// ── Injected effects ─────────────────────────────────────────────────────────

type VocalEqLtas = typeof import('@sound-buddy/audio-engine/dist-cjs/vocal-eq/ltas');
type VocalEqPeq = typeof import('@sound-buddy/audio-engine/dist-cjs/vocal-eq/peq');
type VocalEqSolve = typeof import('@sound-buddy/audio-engine/dist-cjs/vocal-eq/solve');
type ConsoleScaling = typeof import('@sound-buddy/console/dist-cjs/soundcheck-scaling');

/** The pure code this machine runs on, loaded by the caller. */
export interface SoundcheckEngines {
  soundcheck: EngineSoundcheck;
  pass: PassEngine;
  vocal: Pick<VocalEqLtas, 'logInterp' | 'estimateLowFundamentalHz' | 'LTAS_FLOOR_DB'> &
    Pick<VocalEqPeq, 'eqCurveDb'> &
    Pick<VocalEqSolve, 'vocalLowEnd' | 'DEFAULT_VOCAL_LIMITS'>;
  ratios: Pick<ConsoleScaling, 'RATIO_TOKENS' | 'ratioTokenToIndex'>;
  /** The launch set (§4). A constant in the console package. */
  reachableKinds: readonly SoundcheckWriteKind[];
}

export interface SoundcheckManifestTrack {
  kind?: unknown;
  sourceChannels?: unknown;
}

export interface SoundcheckOrchestratorDeps extends SoundcheckSessionDeps {
  engines: SoundcheckEngines;
  playback: {
    start: (opts: PlaybackOptions) => SoundcheckResult;
    stop: () => Promise<void>;
    onLine: (listener: PlaybackLineListener) => () => void;
    /** Output device index or name. Undefined plays on the system default. */
    outputDevice: () => string | undefined;
  };
  /** Tracks of session.json, or null when it does not read. */
  readRecording: (sessionDir: string) => readonly SoundcheckManifestTrack[] | null;
  /** Waveform peaks, or null when they could not be made. */
  readPeaks: (sessionDir: string) => Promise<SessionPeaksDto | null>;
  /** Gets a whole copy of the state after every change. */
  onState: (state: SoundcheckSessionState) => void;
}

export interface SoundcheckOrchestrator {
  startSession(request: StartSoundcheckSessionRequest): Promise<SoundcheckResult>;
  stopSession(): Promise<SoundcheckResult>;
  /** Resolves once preflight passed or refused. Progress and halts arrive as state. */
  startChannel(channel: number): Promise<SoundcheckResult>;
  stopChannel(channel: number): Promise<SoundcheckResult>;
  arm(): Promise<SoundcheckResult>;
  disarm(): SoundcheckResult;
  /** Resolves with the console's answer. The pass that judges the step follows. */
  applyStep(stepId: string): Promise<SoundcheckResult>;
  /** Works through the next confirmed channel. One channel per request. */
  runAutoMix(): Promise<SoundcheckResult>;
  revertChannel(target: SoundcheckTarget): Promise<SoundcheckResult>;
  revertSession(): Promise<SoundcheckResult>;
  getState(): SoundcheckSessionState;
  /** Resolves when no run is active. */
  settled(): Promise<void>;
}

// ── Console settings by name ─────────────────────────────────────────────────

type Parameter = SoundcheckParameterChangeDto['parameter'];
type SettableParameter = Exclude<Parameter, 'compressor-knee'>;
type SettingValue = SoundcheckParameterChangeDto['after'];
type Change = SoundcheckParameterChangeDto & { parameter: SettableParameter };
type Wanted = { parameter: SettableParameter; band?: number; bus?: number; value: SettingValue };

interface ParameterSpec {
  kind: SoundcheckWriteKind;
  /** Key in the write's `set`. Null for the kinds that carry one bare value. */
  field: string | null;
  /** 1-based token on the /node line that holds it. */
  token: number;
  unit: SoundcheckParameterChangeDto['unit'];
}

const spec = (kind: SoundcheckWriteKind, field: string | null, token: number, unit: ParameterSpec['unit']): ParameterSpec => ({
  kind,
  field,
  token,
  unit,
});

const PARAMETERS: Readonly<Record<SettableParameter, ParameterSpec>> = {
  'eq-on': spec('eq-on', null, 1, 'switch'),
  'eq-type': spec('eq-band', 'type', 1, 'token'),
  'eq-freq': spec('eq-band', 'freqHz', 2, 'Hz'),
  'eq-gain': spec('eq-band', 'gainDb', 3, 'dB'),
  'eq-q': spec('eq-band', 'q', 4, 'q'),
  'hpf-on': spec('hpf', 'on', 3, 'switch'),
  'hpf-slope': spec('hpf', 'slope', 4, 'dB/oct'),
  'hpf-freq': spec('hpf', 'freqHz', 5, 'Hz'),
  'gate-on': spec('gate', 'on', 1, 'switch'),
  'gate-threshold': spec('gate', 'thresholdDb', 3, 'dB'),
  'gate-range': spec('gate', 'rangeDb', 4, 'dB'),
  'gate-attack': spec('gate', 'attackMs', 5, 'ms'),
  'gate-hold': spec('gate', 'holdMs', 6, 'ms'),
  'gate-release': spec('gate', 'releaseMs', 7, 'ms'),
  'compressor-on': spec('compressor', 'on', 1, 'switch'),
  'compressor-threshold': spec('compressor', 'thresholdDb', 5, 'dB'),
  'compressor-ratio': spec('compressor', 'ratio', 6, 'ratio'),
  'compressor-makeup': spec('compressor', 'makeupDb', 8, 'dB'),
  'compressor-attack': spec('compressor', 'attackMs', 9, 'ms'),
  'compressor-hold': spec('compressor', 'holdMs', 10, 'ms'),
  'compressor-release': spec('compressor', 'releaseMs', 11, 'ms'),
  'fader-level': spec('fader', null, 2, 'dB'),
  'fx-send-level': spec('fx-send', null, 2, 'dB'),
  'fx-return-level': spec('fx-return', null, 2, 'dB'),
};

const NODE_LEAF: Readonly<Record<SoundcheckWriteKind, (place: { band?: number; bus?: number }) => string>> = {
  'eq-band': ({ band }) => `eq/${band}`,
  'eq-on': () => 'eq',
  hpf: () => 'preamp',
  gate: () => 'gate',
  compressor: () => 'dyn',
  fader: () => 'mix',
  'fx-send': ({ bus }) => `mix/${pad(bus!)}`,
  'fx-return': () => 'mix',
};

const pad = (n: number): string => String(n).padStart(2, '0');
const targetPath = (target: SoundcheckTarget): string =>
  target.channel === undefined ? `/fxrtn/${pad(target.fxReturn)}` : `/ch/${pad(target.channel)}`;
const nodePath = (target: SoundcheckTarget, place: Pick<Wanted, 'parameter' | 'band' | 'bus'>): string =>
  `${targetPath(target)}/${NODE_LEAF[PARAMETERS[place.parameter].kind](place)}`;
const tokensOf = (line: string): string[] => line.trim().split(/\s+/);

/** The console's own value, or null when the line does not carry one. */
function currentValue(target: SoundcheckTarget, place: Pick<Wanted, 'parameter' | 'band' | 'bus'>, lines: ReadonlyMap<string, string>): SettingValue | null {
  const { token: at, unit } = PARAMETERS[place.parameter];
  const line = lines.get(nodePath(target, place));
  const token = line === undefined ? undefined : tokensOf(line)[at];
  if (token === undefined) return null;
  if (unit === 'switch') return token === 'ON';
  if (unit === 'token' || unit === 'ratio') return token;
  const value = token === '-oo' ? -Infinity : unit === 'Hz' ? parseConsoleFreq(token) : Number(token);
  return value === null || Number.isNaN(value) ? null : value;
}

function sameValue(a: SettingValue | null, b: SettingValue): boolean {
  if (typeof a !== 'number' || typeof b !== 'number') return a === b;
  return a === b || Math.abs(a - b) <= EPSILON * Math.max(1, Math.abs(b));
}

/** The settings that really move, with the console's value beside the wanted one. */
function changesFrom(target: SoundcheckTarget, wanted: readonly Wanted[], lines: ReadonlyMap<string, string>): Change[] {
  return wanted.flatMap(({ value, ...place }) => {
    const before = currentValue(target, place, lines);
    return sameValue(before, value) ? [] : [{ ...place, unit: PARAMETERS[place.parameter].unit, before, after: value }];
  });
}

/** One write per console block, holding only the settings listed. */
function toWrites(target: SoundcheckTarget, wanted: readonly Wanted[]): SoundcheckWrite[] {
  const blocks = new Map<string, Record<string, unknown> & { set?: Record<string, SettingValue> }>();
  for (const { parameter, band, bus, value } of wanted) {
    const { kind, field } = PARAMETERS[parameter];
    const key = `${kind}:${band ?? bus ?? ''}`;
    const base = { kind, ...target, ...(band && { band }), ...(bus && { bus }) };
    if (field === null) {
      blocks.set(key, { ...base, ...(kind === 'eq-on' ? { on: value } : { levelDb: value }) });
      continue;
    }
    const block = blocks.get(key) ?? { ...base, set: {} };
    block.set![field] = value;
    blocks.set(key, block);
  }
  // Typed by PARAMETERS above; the writer validates every field again.
  return [...blocks.values()] as unknown as SoundcheckWrite[];
}

/**
 * What the desk changed on this channel between two reads: the channel's own
 * lines, the DCAs it belongs to, and whether anything mutes it. `ours` are the
 * settings Sound Buddy wrote in between, on whichever strip it wrote them.
 */
export function deskChanges(
  channel: number,
  before: SoundcheckChannelRead,
  after: SoundcheckChannelRead,
  ours?: { target: SoundcheckTarget; changes: readonly Pick<Wanted, 'parameter' | 'band' | 'bus'>[] }
): string[] {
  const written = new Set(ours?.changes.map((c) => `${nodePath(ours.target, c)}#${PARAMETERS[c.parameter].token}`));
  const watched = [...before.lines.keys()].filter(
    (path) => path.startsWith(`${targetPath({ channel })}/`) || before.group.dcas.some((dca) => path === `/dca/${dca}`)
  );
  const changed = watched.filter((path) => {
    const a = tokensOf(before.lines.get(path)!);
    const b = tokensOf(after.lines.get(path) ?? '');
    return a.length !== b.length || a.some((token, i) => token !== b[i] && !written.has(`${path}#${i}`));
  });
  return before.mute.muted === after.mute.muted ? changed : [...changed, 'mute'];
}

// ── Working out one step (§3, §7) ────────────────────────────────────────────

type Step = { db: number } | { ratio: number };

/** `wanted` as far as one step from `current` gets it. */
export function oneStep(current: number, wanted: number, step: Step): number {
  const [low, high] = 'db' in step ? [current - step.db, current + step.db] : [current / step.ratio, current * step.ratio];
  return Math.min(high, Math.max(low, wanted));
}

const GATE_STEP: Step = { db: 6 };
const COMPRESSOR_STEP: Step = { db: 3 };
const LEVEL_STEP: Step = { db: 3 };
const TIME_STEP: Step = { ratio: 2 };
const FADER_MAX_DB = 10;
const FX_LEVEL_MAX_DB = 0;

const EQ_TYPES: ReadonlyArray<readonly [token: string, type: EqBand['type']]> = [
  ['LCut', 'lowCut'],
  ['LShv', 'lowShelf'],
  ['PEQ', 'peq'],
  ['VEQ', 'veq'],
  ['HShv', 'highShelf'],
  ['HCut', 'highCut'],
];
const HPF_SLOPES: readonly number[] = [12, 18, 24];
const isCut = (band: EqBand): boolean => band.type === 'lowCut' || band.type === 'highCut';

/** The channel EQ as stored on the console, switched on or not. Null when a value does not read. */
function storedEq(strip: SoundcheckChannelRead['strip']): ChannelEq | null {
  const { hpf } = strip.preamp;
  if (hpf.on && !HPF_SLOPES.includes(hpf.slope)) return null;
  const bands = strip.eq.bands.flatMap((b): EqBand[] => {
    const type = EQ_TYPES.find(([token]) => token === b.type)?.[1];
    const freqHz = parseConsoleFreq(b.freq);
    return type === undefined || freqHz === null ? [] : [{ type, freqHz, gainDb: b.gain, q: b.q }];
  });
  if (bands.length !== strip.eq.bands.length) return null;
  return { hpf: hpf.on ? { freqHz: hpf.freq, slope: hpf.slope as HpfSlope } : null, bands };
}

/** The EQ as heard, in the form recommendEq takes. Null when no EQ step is allowed (§6). */
export function currentEqOf(strip: SoundcheckChannelRead['strip']): ChannelEq | null {
  const stored = storedEq(strip);
  if (stored === null || strip.eq.on) return stored;
  // A switched-off EQ counts as flat. A stored cut has no gain to zero.
  return stored.bands.some(isCut) ? null : { ...stored, bands: stored.bands.map((b) => ({ ...b, gainDb: 0 })) };
}

function hpfWanted(rec: EqRecommendation): Wanted[] {
  if (rec.hpf === null) return [];
  return [
    { parameter: 'hpf-on', value: true },
    { parameter: 'hpf-slope', value: rec.hpf.slope },
    { parameter: 'hpf-freq', value: rec.hpf.freqHz },
  ];
}

const sameBand = (a: EqBand, b: EqBand | undefined): boolean =>
  b !== undefined && a.type === b.type && sameValue(a.freqHz, b.freqHz) && sameValue(a.gainDb, b.gainDb) && sameValue(a.q, b.q);

function bandsWanted(rec: EqRecommendation, current: ChannelEq): Wanted[] {
  if (rec.bands.every((band, i) => sameBand(band, current.bands[i]))) return [];
  return [
    { parameter: 'eq-on', value: true },
    ...rec.bands.flatMap((band, i): Wanted[] => {
      const place = { band: i + 1 };
      return [
        { parameter: 'eq-type', ...place, value: EQ_TYPES.find(([, type]) => type === band.type)![0] },
        { parameter: 'eq-freq', ...place, value: band.freqHz },
        { parameter: 'eq-gain', ...place, value: band.gainDb },
        { parameter: 'eq-q', ...place, value: band.q },
      ];
    }),
  ];
}

/** Switches a block on only once its threshold is where it should be, so a stored one is never heard first. */
const switchOn = (parameter: SettableParameter, ready: boolean): Wanted[] => (ready ? [{ parameter, value: true }] : []);

type DynamicsRecommendation = Extract<SoundcheckRecommendation, { kind: 'gate' | 'compressor' }>;

function dynamicsWanted(rec: DynamicsRecommendation, lines: ReadonlyMap<string, string>, ratios: SoundcheckEngines['ratios']): Wanted[] {
  const target = { channel: rec.channel };
  const step = (parameter: SettableParameter, wanted: number, limit: Step): Wanted[] => {
    const current = currentValue(target, { parameter }, lines);
    return typeof current === 'number' ? [{ parameter, value: oneStep(current, wanted, limit) }] : [];
  };
  if (rec.kind === 'gate') {
    const threshold = step('gate-threshold', rec.thresholdDb, GATE_STEP);
    return [
      ...threshold,
      ...step('gate-range', rec.rangeDb, GATE_STEP),
      ...step('gate-hold', rec.holdMs, TIME_STEP),
      ...step('gate-release', rec.releaseMs, TIME_STEP),
      ...switchOn('gate-on', threshold.some((t) => sameValue(t.value, rec.thresholdDb))),
    ];
  }
  const threshold = step('compressor-threshold', rec.thresholdDb, COMPRESSOR_STEP);
  const ratioNow = ratios.ratioTokenToIndex(String(currentValue(target, { parameter: 'compressor-ratio' }, lines)));
  const ratioWanted = ratios.ratioTokenToIndex(String(rec.ratio));
  const ratio =
    ratioNow === null || ratioWanted === null
      ? []
      : [{ parameter: 'compressor-ratio' as const, value: ratios.RATIO_TOKENS[ratioNow + Math.sign(ratioWanted - ratioNow)] }];
  return [
    ...threshold,
    // The same ratio printed another way ("3" and "3.0") is not a change.
    ...(ratioNow === ratioWanted ? [] : ratio),
    ...step('compressor-makeup', rec.makeupDb, COMPRESSOR_STEP),
    ...step('compressor-attack', rec.attackMs, TIME_STEP),
    ...step('compressor-release', rec.releaseMs, TIME_STEP),
    ...switchOn('compressor-on', threshold.some((t) => sameValue(t.value, rec.thresholdDb))),
  ];
}

// ── Pass helpers ─────────────────────────────────────────────────────────────

const linearToDb = (linear: number): number =>
  linear > 0 ? Math.max(SILENCE_DB, DB_PER_AMPLITUDE_DECADE * Math.log10(linear)) : SILENCE_DB;

/** Mean level (dB) of each console input over some meter frames. */
function meanMeterDb(frames: readonly (readonly number[])[]): number[] {
  const width = Math.min(...frames.map((f) => f.length));
  return Array.from({ length: width }, (_, i) => linearToDb(Math.sqrt(frames.reduce((sum, f) => sum + f[i] ** 2, 0) / frames.length)));
}

/** True when `channel` rose by IDENTIFY_RISE_DB and is louder than every other input. */
export function isOwnTrack(channel: number, silentDb: readonly number[], playingDb: readonly number[]): boolean {
  const own = playingDb[channel - 1];
  const silent = silentDb[channel - 1];
  if (own === undefined || silent === undefined) return false;
  return own - silent >= IDENTIFY_RISE_DB - EPSILON && playingDb.every((db, i) => i === channel - 1 || db < own);
}

/** The loudest whole-second window of a track, so the loop has something to measure. Null when it is too short. */
export function pickLoop(peaks: SessionPeaksDto, trackIndex: number): { startSecs: number; endSecs: number } | null {
  const track = peaks.tracks.find((t) => t.index === trackIndex);
  const perSecond = peaks.bucketsPerSecond;
  if (!track || !(perSecond > 0)) return null;
  const bytes = Buffer.from(track.data, 'base64');
  // The last bucket can be partial, so it does not count as recorded time.
  const buckets = Math.min(track.bucketCount, Math.floor(bytes.length / PEAK_BYTES_PER_BUCKET)) - 1;
  const seconds = Math.floor(buckets / perSecond);
  if (seconds < MIN_LOOP_SECS) return null;
  const length = Math.min(LOOP_SECS, seconds);
  const energy = Array.from({ length: seconds }, (_, second) => {
    let sum = 0;
    for (let b = Math.round(second * perSecond); b < Math.round((second + 1) * perSecond); b++) {
      const at = b * PEAK_BYTES_PER_BUCKET;
      sum += Math.max(Math.abs(bytes[at] - PEAK_CENTER), Math.abs(bytes[at + 1] - PEAK_CENTER)) ** 2;
    }
    return sum;
  });
  const windowEnergy = (start: number): number => energy.slice(start, start + length).reduce((a, b) => a + b, 0);
  let best = 0;
  for (let start = 1; start + length <= seconds; start++) if (windowEnergy(start) > windowEnergy(best)) best = start;
  return { startSecs: best, endSecs: best + length };
}

/**
 * Track to output routing for playback.py: every track goes back out on the card
 * channels it was recorded from. A recording without them is packed in order.
 */
export function playbackRoute(tracks: readonly SoundcheckManifestTrack[]): string {
  const width = (t: SoundcheckManifestTrack): number => (t.kind === 'stereo' ? 2 : 1);
  const isSource = (t: SoundcheckManifestTrack): boolean => {
    const c = t.sourceChannels;
    return Array.isArray(c) && c.length === width(t) && c.every((n) => Number.isInteger(n) && n >= 0) && (c.length === 1 || c[1] === c[0] + 1);
  };
  const fromSource = tracks.every(isSource);
  let next = 0;
  return tracks
    .map((t, i) => {
      const first = fromSource ? (t.sourceChannels as number[])[0] : next;
      next = first + width(t);
      return width(t) === 2 ? `${i}:${first}-${first + 1}` : `${i}:${first}`;
    })
    .join(',');
}

// ── The machine ──────────────────────────────────────────────────────────────

const STAGES = ['hpf', 'gate', 'eq', 'compressor', 'balance', 'fx'] as const;
type Stage = (typeof STAGES)[number];
const dtoStage = (stage: Stage): SoundcheckStage => (stage === 'hpf' ? 'eq' : stage);

interface Draft {
  stage: Stage;
  rec: Pick<SoundcheckRecommendationDto, 'kind' | 'basis'>;
  target: SoundcheckTarget;
  changes: Change[];
  /** Predicted EQ change on the pass grid, or null when the step moves no EQ. */
  predictedDeltaDb: number[] | null;
}

interface Held extends Draft {
  dto: SoundcheckRecommendationDto;
  writes: SoundcheckWrite[];
  /** The channel whose run produced it. */
  channel: number;
}

/** The last good measurement of a channel, and the desk settings it was taken with. */
interface Measured {
  read: SoundcheckChannelRead;
  pass: SoundcheckPassMeasurement;
  ambient: AmbientMeasurement;
  /** Added to a stem level to get the console's input meter. Null without a stem reading. */
  stemToConsoleDb: number | null;
  loop: { startSecs: number; endSecs: number };
  iterations: Map<Stage, number>;
  /** The HPF and EQ stages share one answer; the solver is the slow part of a run. */
  eq?: EqRecommendation | null;
}

interface Strip {
  channel: number;
  name: string;
  role: SoundcheckRole;
  trackIndex: number;
  confirmed: boolean;
  activity: SoundcheckActivity;
  stage: SoundcheckStage | null;
  recommendations: Held[];
  verdict: SoundcheckVerdict | null;
  kept: SoundcheckKeptDeskChange[];
  error: string | null;
}

interface FxStrip {
  fxReturn: number;
  activity: SoundcheckActivity;
  recommendations: Held[];
  kept: SoundcheckKeptDeskChange[];
  error: string | null;
}

interface Run {
  strip: Strip;
  phase: SoundcheckPhase;
  halt: SoundcheckHalt | null;
  /** Rejects on the first halt. */
  halted: Promise<never>;
  trip: (halt: SoundcheckHalt) => void;
  /** True from playback start until this run stops it or another player takes over. */
  playing: boolean;
  /** Mic clips and gaps count only while a measurement depends on them. */
  watching: boolean;
  ambientTicks: PassTick[] | null;
  meterFrames: number[][] | null;
  room: PassCollector;
  dry: PassCollector;
  collecting: boolean;
  onLoop: ((ts: number) => void) | null;
}

const ok: SoundcheckResult = { success: true };
const fail = (error: string): SoundcheckResult => ({ success: false, error });

const errorText = (err: unknown): string => {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? `${code}: ${String(err)}` : String(err);
};

export function createSoundcheckOrchestrator(deps: SoundcheckOrchestratorDeps): SoundcheckOrchestrator {
  const { engines, playback } = deps;
  const { soundcheck, vocal } = engines;
  const freqs = engines.pass.gridFreqs;

  let strips: Strip[] = [];
  let fxStrips: FxStrip[] = [];
  let held = new Map<string, Held>();
  /** Inverse steps this machine makes itself. Never in the state, so never offered. */
  let undoSteps = new Map<string, SoundcheckHeldStep>();
  let measured = new Map<number, Measured>();
  let systemResponse: SystemResponse | null = null;
  let fxSlots: Array<{ slot: number; buses: readonly number[] }> | null = null;
  let recording: readonly SoundcheckManifestTrack[] = [];
  let autoMixed = new Set<number>();
  let autoMixRunning = false;
  let reverting = false;
  /** From the request to its answer. The writer only shows an arm once its walk starts. */
  let armRequested = false;
  let stopping = false;
  let run: Run | null = null;
  let runDone: Promise<void> = Promise.resolve();
  let stopPlaybackLines: (() => void) | null = null;
  let stepCount = 0;
  let sessionCount = 0;

  const warn = (message: string): void => deps.logWarn(`soundcheck-orchestrator: ${message}`);

  const session = createSoundcheckSession(deps, {
    getStep: (stepId) => {
      const undo = undoSteps.get(stepId);
      if (undo) return undo;
      const step = held.get(stepId);
      // The writer asks again right before the first datagram, so a halt that lands
      // while it still reads the console keeps the step from being sent.
      if (run?.halt) return null;
      // Applying, applied, reverted and stale ids are all spent, except the one being sent.
      return step && step.dto.status === 'applying' ? { stepId, writes: step.writes } : null;
    },
    onArmState: () => publish(),
    onTick: handleTick,
    onMeters: (inputs) => run?.meterFrames?.push([...inputs]),
    onLinkLost: () => trip('link-lost', COPY.linkLost),
  });

  // ── State ──────────────────────────────────────────────────────────────────

  function getState(): SoundcheckSessionState {
    const current = session.current();
    const { arm, relockAt } = session.armState();
    return structuredClone({
      sessionId: current?.sessionId ?? null,
      sessionDir: current?.sessionDir ?? null,
      mode: current?.mode ?? 'suggest',
      applyEnabled: deps.getPolicy().applyEnabled,
      arm,
      relockAt,
      autoMixRunning,
      channels: strips.map((s) => ({
        channel: s.channel,
        name: s.name,
        role: s.role,
        trackIndex: s.trackIndex,
        mappingConfirmed: s.confirmed,
        activity: s.activity,
        stage: s.stage,
        recommendations: s.recommendations.map((h) => h.dto),
        verdict: s.verdict,
        error: s.error,
        revertAvailable: session.canRevert({ channel: s.channel }),
        keptDeskChanges: s.kept,
      })),
      fxReturns: fxStrips.map((s) => ({
        fxReturn: s.fxReturn,
        name: '',
        activity: s.activity,
        recommendations: s.recommendations.map((h) => h.dto),
        error: s.error,
        revertAvailable: session.canRevert({ fxReturn: s.fxReturn }),
        keptDeskChanges: s.kept,
      })),
      systemResponse: systemResponse && {
        freqs: [...systemResponse.freqs],
        magnitudeDb: systemResponse.magnitudeDb,
        channelCount: systemResponse.channelCount,
      },
      error: null,
    });
  }

  function publish(): void {
    deps.onState(getState());
  }

  function resetSession(): void {
    strips = [];
    fxStrips = [];
    held = new Map();
    undoSteps = new Map();
    measured = new Map();
    systemResponse = null;
    fxSlots = null;
    recording = [];
    autoMixed = new Set();
  }

  // ── Gates. Read again on every request. ────────────────────────────────────

  function featureGate(): string | null {
    const policy = deps.getPolicy();
    if (!policy.featureEnabled) return COPY.featureOff;
    return policy.entitled ? null : COPY.needsLicense;
  }

  function sessionGate(): string | null {
    const closed = featureGate() ?? (session.current() && !stopping ? null : COPY.needsSession);
    if (closed) return closed;
    return deps.getPolicy().consentGranted ? null : SOUNDCHECK_WRITE_COPY.needsConsent;
  }

  /** Nothing else may use the console or the player. */
  function idleGate(): string | null {
    return run || reverting || armRequested ? COPY.busy : null;
  }

  function writeGate(): string | null {
    const closed = sessionGate();
    if (closed) return closed;
    if (session.current()!.mode !== 'apply') return COPY.suggestMode;
    return deps.getPolicy().applyEnabled ? null : SOUNDCHECK_WRITE_COPY.needsSetting;
  }

  const armedGate = (): string | null => writeGate() ?? (session.armState().arm === 'armed' ? null : SOUNDCHECK_WRITE_COPY.needsArm);

  // ── Live events ────────────────────────────────────────────────────────────

  function trip(reason: SoundcheckHaltReason, copy: string | null): void {
    run?.trip(new SoundcheckHalt(reason, copy));
  }

  function handleTick(tick: PassTick): void {
    if (!run) return;
    run.ambientTicks?.push(tick);
    if (run.collecting) run.room.addTick(tick);
    if (run.watching && tick.clipping) trip('mic-clipping', COPY.micClipping);
  }

  const handlePlaybackLine: PlaybackLineListener = (line, source) => {
    if (!run?.playing) return;
    if (source !== 'soundcheck') {
      // The Session tab took the player. Its playback is not ours to stop.
      run.playing = false;
      return trip('playback', COPY.playbackStopped);
    }
    if (line.error !== undefined || line.type === 'ended') {
      warn(`playback for channel ${run.strip.channel} ${line.type === 'ended' ? 'ended' : 'reported an error'}`);
      return trip('playback', COPY.playbackStopped);
    }
    if (line.type === 'mixdown' && line.active === true) return trip('playback', COPY.foldedOutput);
    if (line.type === 'level') handleLevels(run, line);
    if (line.type === 'loop-pass' && typeof line.ts === 'number' && Number.isFinite(line.ts)) run.onLoop?.(line.ts);
    // Playback reports ten times a second, so it also times the mic's silence.
    if (run?.watching && deps.now() - (session.lastTickAt() ?? -Infinity) > MAX_MEASUREMENT_GAP_MS) {
      trip('measurement-gap', COPY.measurementGap);
    }
  };

  function handleLevels(current: Run, line: Record<string, unknown>): void {
    // Only a session mix reports buses, and it sends every track to the main mix.
    if (Array.isArray(line.buses)) return trip('playback', COPY.mixerOn);
    const levels = Array.isArray(line.tracks) ? (line.tracks as Array<Record<string, unknown> | undefined>) : [];
    const track = levels[current.strip.trackIndex];
    if (!track || typeof track.rms !== 'number' || typeof track.peak !== 'number') return;
    if (track.clipping === true) return trip('track-clipping', COPY.trackClipping);
    if (!current.collecting) return;
    current.dry.addTick({
      ts: deps.now() / MS_PER_SECOND,
      rms: Math.max(SILENCE_DB, track.rms),
      peak: Math.max(SILENCE_DB, track.peak),
      clipping: false,
      // The player sends no curve while the track is silent.
      curve: Array.isArray(track.curve) ? (track.curve as number[]) : freqs.map(() => SILENCE_DB),
    });
  }

  // ── Runs ───────────────────────────────────────────────────────────────────

  function enter(current: Run, phase: SoundcheckPhase): void {
    if (current.halt && phase !== 'halted') throw current.halt;
    /* c8 ignore start -- only a programming error gets here; a test checks every logged move against the table. */
    if (!PHASE_TRANSITIONS[current.phase].includes(phase)) {
      throw new Error(`A soundcheck run cannot go from ${current.phase} to ${phase}. Add the move to PHASE_TRANSITIONS or fix the caller.`);
    }
    /* c8 ignore stop */
    current.phase = phase;
    current.strip.activity = PHASE_ACTIVITY[phase];
    deps.log(`soundcheck-orchestrator: channel ${current.strip.channel} ${phase}`);
    publish();
  }

  /** Waits for `work` unless the run halts first. */
  const within = <T>(current: Run, work: Promise<T>): Promise<T> => Promise.race([current.halted, work]);

  /**
   * Starts a run. The result resolves with the first `accept` call, or with the
   * reason the run ended before one.
   */
  function begin(strip: Strip, body: (current: Run, accept: () => void) => Promise<void>): Promise<SoundcheckResult> {
    let reject!: (halt: SoundcheckHalt) => void;
    const halted = new Promise<never>((_resolve, rejectHalt) => (reject = rejectHalt));
    // A run can halt while nothing waits on it; enter() and within() see it later.
    halted.catch(() => undefined);
    const passOptions = { guardMs: PASS_GUARD_MS, minTicks: MIN_PASS_TICKS };
    const current: Run = {
      strip,
      phase: 'idle',
      halt: null,
      halted,
      trip: (halt) => {
        if (current.halt) return;
        current.halt = halt;
        deps.log(`soundcheck-orchestrator: channel ${strip.channel} halted in ${current.phase} (${halt.reason})`);
        reject(halt);
      },
      playing: false,
      watching: false,
      ambientTicks: null,
      meterFrames: null,
      room: createPassCollector(passOptions, engines.pass),
      dry: createPassCollector(passOptions, engines.pass),
      collecting: false,
      onLoop: null,
    };
    run = current;
    strip.error = null;
    return new Promise((resolve) => {
      let accepted = false;
      const accept = (): void => {
        accepted = true;
        resolve(ok);
      };
      runDone = (async () => {
        let error: string | null = null;
        try {
          enter(current, 'preflight');
          await body(current, accept);
        } catch (err) {
          const halt = err instanceof SoundcheckHalt ? err : new SoundcheckHalt('internal', COPY.stoppedEarly);
          if (halt !== err) warn(`channel ${strip.channel} stopped in ${current.phase}: ${errorText(err)}`);
          current.trip(halt);
          error = halt.copy;
        }
        await finish(current, accepted ? error : null);
        // Already settled when the run was accepted. A stop by the engineer is not a failure.
        resolve(error === null ? ok : fail(error));
      })();
    });
  }

  async function finish(current: Run, error: string | null): Promise<void> {
    current.watching = false;
    current.collecting = false;
    if (current.playing) {
      current.playing = false;
      try {
        await playback.stop();
      } catch (err) {
        warn(`playback did not stop for channel ${current.strip.channel}: ${errorText(err)}`);
      }
    }
    // Suggestions the run did not get to replace.
    if (!current.halt) {
      for (const strip of [current.strip, ...fxStrips]) strip.recommendations = strip.recommendations.filter((h) => h.dto.status !== 'stale');
    }
    current.strip.error = error ?? current.strip.error;
    if (current.halt) {
      current.phase = 'halted';
      current.strip.activity = 'idle';
    }
    run = null;
    autoMixRunning = false;
    publish();
  }

  // ── Measuring ──────────────────────────────────────────────────────────────

  async function waitFor(current: Run, isFlowing: () => boolean, error: string): Promise<void> {
    for (let waited = 0; !isFlowing(); waited += FLOW_POLL_MS) {
      if (waited >= FLOW_WAIT_MS) throw new SoundcheckHalt('refused', error);
      await within(current, deps.sleep(FLOW_POLL_MS));
    }
  }

  const isRecent = (at: number | null): boolean => at !== null && deps.now() - at <= MAX_MEASUREMENT_GAP_MS;

  async function readDesk(current: Run): Promise<SoundcheckChannelRead> {
    const { channel } = current.strip;
    let read: SoundcheckChannelRead;
    try {
      read = await within(current, session.readChannel(channel));
    } catch (err) {
      if (err instanceof SoundcheckHalt) throw err;
      warn(`read of channel ${channel} in ${current.phase} failed: ${errorText(err)}`);
      throw new SoundcheckHalt('unreadable', SOUNDCHECK_WRITE_COPY.unreadable);
    }
    return read;
  }

  async function preflight(current: Run): Promise<SoundcheckChannelRead> {
    const { strip } = current;
    if (!strip.confirmed) throw new SoundcheckHalt('refused', COPY.needsMapping(strip.channel));
    if (!session.isLinkOnline()) throw new SoundcheckHalt('link-lost', COPY.linkLost);
    await waitFor(current, () => isRecent(session.lastTickAt()), COPY.needsTicks);
    await waitFor(current, () => isRecent(session.lastMetersAt()), COPY.needsMeters);
    const read = await readDesk(current);
    if (read.mute.muted) throw new SoundcheckHalt('refused', COPY.muted(strip.channel));
    strip.name = read.strip.name;
    strip.role = soundcheck.guessSoundcheckRole(read.strip.name);
    return read;
  }

  async function findLoop(current: Run): Promise<Measured['loop']> {
    const peaks = await within(current, deps.readPeaks(session.current()!.sessionDir));
    if (!peaks) throw new SoundcheckHalt('refused', COPY.badRecording);
    const loop = pickLoop(peaks, current.strip.trackIndex);
    if (!loop) throw new SoundcheckHalt('refused', COPY.shortTrack);
    return loop;
  }

  async function measureAmbient(current: Run): Promise<{ ambient: AmbientMeasurement; silentDb: number[] }> {
    enter(current, 'ambient');
    await within(current, playback.stop());
    await within(current, deps.sleep(AMBIENT_SETTLE_MS));
    const ticks: PassTick[] = [];
    const frames: number[][] = [];
    current.ambientTicks = ticks;
    current.meterFrames = frames;
    current.watching = true;
    const from = deps.now() / MS_PER_SECOND;
    await within(current, deps.sleep(AMBIENT_MS));
    current.ambientTicks = null;
    current.meterFrames = null;
    const ambient = ambientFrom(ticks);
    const times = [from, ...ticks.map((t) => t.ts), deps.now() / MS_PER_SECOND];
    const gap = times.some((ts, i) => i > 0 && (ts - times[i - 1]) * MS_PER_SECOND > MAX_MEASUREMENT_GAP_MS + EPSILON);
    if (!ambient || gap) throw new SoundcheckHalt('measurement-gap', COPY.measurementGap);
    if (frames.length === 0) throw new SoundcheckHalt('link-lost', COPY.needsMeters);
    return { ambient, silentDb: meanMeterDb(frames) };
  }

  function play(current: Run, loop: Measured['loop']): void {
    if (current.playing) return;
    const result = playback.start({
      sessionDir: session.current()!.sessionDir,
      device: playback.outputDevice(),
      route: playbackRoute(recording),
      loop,
      solo: [current.strip.trackIndex],
      analyze: true,
    });
    if (!result.success) throw new SoundcheckHalt('playback', result.error);
    current.playing = true;
  }

  /** The time of the next loop wrap (epoch seconds). */
  async function nextLoop(current: Run, loop: Measured['loop']): Promise<number> {
    const limitMs = (loop.endSecs - loop.startSecs) * MS_PER_SECOND + LOOP_REPORT_MARGIN_MS;
    const cancel = deps.startTimer(limitMs, () => {
      warn(`playback for channel ${current.strip.channel} reported no loop in ${limitMs} ms`);
      current.trip(new SoundcheckHalt('playback', COPY.playbackStopped));
    });
    try {
      return await within(current, new Promise<number>((resolve) => (current.onLoop = resolve)));
    } finally {
      cancel();
      current.onLoop = null;
    }
  }

  /**
   * Measures the next `count` full loops. The loop that is playing now is always
   * dropped: it can hold the start of playback or the landing of a write.
   */
  async function measurePasses(
    current: Run,
    loop: Measured['loop'],
    ambient: AmbientMeasurement,
    count: number
  ): Promise<{ passes: PassMeasurement[]; meterDb: number[] }> {
    const { channel } = current.strip;
    const passes: PassMeasurement[] = [];
    const frames: number[][] = [];
    let start = await nextLoop(current, loop);
    current.meterFrames = frames;
    for (let i = 0; i < count; i++) {
      current.room.startPass({ channel, ts: start, ambient });
      current.dry.startPass({ channel, ts: start, ambient: null });
      current.collecting = true;
      const end = await nextLoop(current, loop);
      const room = current.room.endPass(end);
      const dry = current.dry.endPass(end);
      current.collecting = false;
      if (!room.valid) {
        warn(`pass of channel ${channel} is not usable: ${room.invalidReason}`);
        throw new SoundcheckHalt('measurement-gap', COPY.measurementGap);
      }
      passes.push({ ...room, dry: dry.valid ? dry.room : null });
      session.measurementCompleted();
      start = end;
    }
    current.meterFrames = null;
    if (frames.length === 0) throw new SoundcheckHalt('link-lost', COPY.needsMeters);
    return { passes, meterDb: meanMeterDb(frames) };
  }

  const stemOffset = (pass: SoundcheckPassMeasurement, meterDb: readonly number[]): number | null =>
    pass.dry && pass.dry.rmsDbfs > SILENCE_DB ? meterDb[pass.channel - 1] - pass.dry.rmsDbfs : null;

  /** Reads the channel again and halts when the desk changed it. */
  async function confirmDesk(current: Run, before: SoundcheckChannelRead, ours?: Held): Promise<SoundcheckChannelRead> {
    const after = await readDesk(current);
    const changed = deskChanges(current.strip.channel, before, after, ours);
    if (changed.length > 0) {
      warn(`the desk changed channel ${current.strip.channel}: ${changed.join(', ')}`);
      throw new SoundcheckHalt('desk-changed', COPY.deskChanged);
    }
    return after;
  }

  function updateSystemResponse(): void {
    systemResponse = soundcheck.estimateSystemResponse({
      freqs,
      channels: [...measured.entries()].flatMap(([channel, m]) => {
        const stored = storedEq(m.read.strip);
        const { fader } = m.read.strip;
        if (!m.pass.dry || m.stemToConsoleDb === null || stored === null || !Number.isFinite(fader)) return [];
        // Every channel is brought to the same level first, or a fader would read as room response.
        const levelDb = fader + m.stemToConsoleDb;
        return [
          {
            channel,
            roomCurveDb: m.pass.room.curveDb.map((db) => db - levelDb),
            dryCurveDb: m.pass.dry.curveDb,
            currentEq: m.read.strip.eq.on ? stored : { ...stored, bands: [] },
            pointWeights: weightsOf(m),
          },
        ];
      }),
    });
  }

  const weightsOf = (m: Pick<Measured, 'pass' | 'ambient'>): number[] => usablePoints(m.pass, m.ambient).map((usable) => (usable ? 1 : 0));

  // ── Recommending ───────────────────────────────────────────────────────────

  /** False when too little of the fit band stands clear of the room noise for any EQ step. */
  function hasEnoughSignal(m: Measured, role: SoundcheckRole): boolean {
    const { limits } = soundcheck.eqTargetForRole(role);
    const weights = weightsOf(m);
    const audible = m.pass.room.curveDb.map((db, i) => (weights[i] > 0 ? db : vocal.LTAS_FLOOR_DB));
    const low = vocal.vocalLowEnd(vocal.estimateLowFundamentalHz(freqs, audible), limits).fitLowHz;
    const high = limits?.fitHighHz ?? vocal.DEFAULT_VOCAL_LIMITS.fitHighHz;
    const fit = weights.filter((_, i) => freqs[i] >= low && freqs[i] <= high);
    return fit.filter((w) => w > 0).length >= fit.length * MIN_USABLE_FIT_SHARE - EPSILON;
  }

  function eqDrafts(stage: 'hpf' | 'eq', m: Measured, strip: Strip): Draft[] {
    if (soundcheck.eqTargetForRole(strip.role).freqs.length === 0) return [];
    const current = currentEqOf(m.read.strip);
    if (current === null) {
      deps.log(`soundcheck-orchestrator: channel ${strip.channel} gets no EQ step: a stored cut filter or a value that does not read`);
      return [];
    }
    if (!hasEnoughSignal(m, strip.role)) {
      strip.error = COPY.raiseLevel;
      return [];
    }
    m.eq ??= soundcheck.recommendEq({
      channel: strip.channel,
      freqs,
      roomCurveDb: m.pass.room.curveDb,
      systemResponse,
      currentEq: current,
      role: strip.role,
      pointWeights: weightsOf(m),
    });
    const rec = m.eq;
    if (!rec) return [];
    const next: ChannelEq = stage === 'hpf' ? { ...current, hpf: rec.hpf ?? current.hpf } : { ...current, bands: rec.bands };
    const [before, after] = [vocal.eqCurveDb(current, freqs), vocal.eqCurveDb(next, freqs)];
    const target = { channel: strip.channel };
    return [
      {
        stage,
        rec: { kind: 'eq', basis: rec.basis },
        target,
        changes: changesFrom(target, stage === 'hpf' ? hpfWanted(rec) : bandsWanted(rec, current), m.read.lines),
        predictedDeltaDb: after.map((db, i) => db - before[i]),
      },
    ];
  }

  function dynamicsDrafts(stage: 'gate' | 'compressor', m: Measured, strip: Strip): Draft[] {
    if (!m.pass.dry || m.stemToConsoleDb === null) return [];
    const input = { channel: strip.channel, levels: m.pass.dry.levels, stemToConsoleOffsetDb: m.stemToConsoleDb, role: strip.role };
    const rec =
      stage === 'gate'
        ? soundcheck.recommendGate({ ...input, current: m.read.strip.gate })
        : soundcheck.recommendCompressor({ ...input, crestDb: m.pass.dry.features.crestDb, current: m.read.strip.dynamics });
    if (!rec) return [];
    const target = { channel: strip.channel };
    return [
      {
        stage,
        rec: { kind: rec.kind, basis: rec.basis },
        target,
        changes: changesFrom(target, dynamicsWanted(rec, m.read.lines, engines.ratios), m.read.lines),
        predictedDeltaDb: null,
      },
    ];
  }

  /** The balance is set around the lead vocal, or a speaker when no lead was measured. */
  function anchorChannel(): number | null {
    const roles: SoundcheckRole[] = ['lead-vocal', 'speech'];
    for (const role of roles) {
      const anchor = strips.find((s) => s.role === role && measured.has(s.channel));
      if (anchor) return anchor.channel;
    }
    return null;
  }

  function balanceDrafts(m: Measured, strip: Strip): Draft[] {
    const anchor = anchorChannel();
    const { fader } = m.read.strip;
    if (anchor === null || !Number.isFinite(fader)) return [];
    const rec = soundcheck
      .recommendBalance({
        anchorChannel: anchor,
        channels: strips.flatMap((s) => {
          const other = measured.get(s.channel);
          if (!other) return [];
          return [{ channel: s.channel, role: s.role, roomLoudnessDb: other.pass.room.loudnessDb ?? -Infinity, faderDb: other.read.strip.fader }];
        }),
      })
      .find((r) => r.channel === strip.channel);
    if (!rec) return [];
    const target = { channel: strip.channel };
    const value = Math.min(FADER_MAX_DB, oneStep(fader, fader + rec.deltaDb, LEVEL_STEP));
    return [
      {
        stage: 'balance',
        rec: { kind: rec.kind, basis: rec.basis },
        target,
        changes: changesFrom(target, [{ parameter: 'fader-level', value }], m.read.lines),
        predictedDeltaDb: null,
      },
    ];
  }

  async function fxDrafts(current: Run, m: Measured): Promise<Draft[]> {
    const { strip } = current;
    if (soundcheck.soundcheckRoleProfile(strip.role).fx === null) return [];
    let returnLines = new Map<string, string>();
    const channels = strips.flatMap((s) => {
      const other = measured.get(s.channel);
      return other ? [{ channel: s.channel, role: s.role, sends: other.read.sends }] : [];
    });
    try {
      fxSlots ??= (await within(current, session.readStatic())).fxSlots;
      const fed = fxSlots.filter((slot) => slot.buses.some((bus) => m.read.sends.some((s) => s.bus === bus && s.on && Number.isFinite(s.level))));
      const returns = fed.flatMap(({ slot }) => [slot * FX_RETURNS_PER_SLOT - 1, slot * FX_RETURNS_PER_SLOT]);
      returnLines = await within(current, session.readLines(returns.map((fxReturn) => `${targetPath({ fxReturn })}/mix`)));
    } catch (err) {
      if (err instanceof SoundcheckHalt) throw err;
      warn(`read of the FX for channel ${strip.channel} failed: ${errorText(err)}`);
      throw new SoundcheckHalt('unreadable', SOUNDCHECK_WRITE_COPY.unreadable);
    }
    const levelNow = (target: SoundcheckTarget, place: { parameter: SettableParameter; bus?: number }): number | null => {
      const value = currentValue(target, place, target.channel === undefined ? returnLines : m.read.lines);
      return typeof value === 'number' ? value : null;
    };
    const fxReturns = [...returnLines.keys()].map((path) => {
      const fxReturn = Number(path.split('/')[2]);
      return { fxReturn, faderDb: levelNow({ fxReturn }, { parameter: 'fx-return-level' }) ?? -Infinity };
    });
    return soundcheck.recommendFxSends({ channels, fxSlots, fxReturns }).flatMap((rec): Draft[] => {
      if (rec.kind === 'fx-send' && rec.channel !== strip.channel) return [];
      const target: SoundcheckTarget = rec.kind === 'fx-send' ? { channel: rec.channel } : { fxReturn: rec.fxReturn };
      const place =
        rec.kind === 'fx-send' ? { parameter: 'fx-send-level' as const, bus: rec.bus } : { parameter: 'fx-return-level' as const };
      const now = levelNow(target, place);
      if (now === null || !Number.isFinite(now)) return [];
      const value = Math.min(FX_LEVEL_MAX_DB, oneStep(now, rec.levelDb, LEVEL_STEP));
      return [
        {
          stage: 'fx',
          rec: { kind: rec.kind, basis: rec.basis },
          target,
          changes: changesFrom(target, [{ ...place, value }], rec.kind === 'fx-send' ? m.read.lines : returnLines),
          predictedDeltaDb: null,
        },
      ];
    });
  }

  async function draftsFor(current: Run, stage: Stage, m: Measured): Promise<Draft[]> {
    if ((m.iterations.get(stage) ?? 0) >= MAX_STAGE_ITERATIONS) return [];
    switch (stage) {
      case 'hpf':
      case 'eq':
        return eqDrafts(stage, m, current.strip);
      case 'gate':
      case 'compressor':
        return dynamicsDrafts(stage, m, current.strip);
      case 'balance':
        return balanceDrafts(m, current.strip);
      case 'fx':
        return fxDrafts(current, m);
    }
  }

  const isOpen = (h: Held): boolean => h.dto.status === 'suggested' || h.dto.status === 'stale';

  /** Works out one stage and puts its suggestions in place of the older ones. */
  async function recommend(current: Run, stage: Stage): Promise<Held[]> {
    enter(current, 'recommend');
    const { strip } = current;
    strip.stage = dtoStage(stage);
    const drafts = await draftsFor(current, stage, measured.get(strip.channel)!);
    if (current.halt) throw current.halt;
    const steps = drafts
      .filter((d) => d.changes.length > 0)
      .map((draft): Held => {
        stepCount += 1;
        const writes = toWrites(draft.target, draft.changes.map((c) => ({ ...c, value: c.after })));
        const dto: SoundcheckRecommendationDto = {
          stepId: `${session.current()!.sessionId}-step-${stepCount}`,
          stage: dtoStage(stage),
          ...draft.rec,
          canApply: writes.every((w) => engines.reachableKinds.includes(w.kind)),
          status: 'suggested',
          changes: draft.changes,
          verdict: null,
        };
        return { ...draft, dto, writes, channel: strip.channel };
      });
    const replace = (list: Held[], added: Held[]): Held[] => {
      for (const old of list) if (old.stage === stage && isOpen(old)) held.delete(old.dto.stepId);
      return [...list.filter((old) => old.stage !== stage || !isOpen(old)), ...added];
    };
    for (const step of steps) held.set(step.dto.stepId, step);
    strip.recommendations = replace(strip.recommendations, steps.filter((s) => s.target.channel !== undefined));
    for (const step of steps) if (step.target.fxReturn !== undefined) fxStripOf(step.target.fxReturn);
    for (const fx of stage === 'fx' ? fxStrips : []) {
      const added = steps.filter((s) => s.target.fxReturn === fx.fxReturn);
      if (added.length > 0) fx.recommendations = replace(fx.recommendations, added);
    }
    publish();
    return steps;
  }

  function fxStripOf(fxReturn: number): FxStrip {
    const known = fxStrips.find((s) => s.fxReturn === fxReturn);
    if (known) return known;
    const strip: FxStrip = { fxReturn, activity: 'idle', recommendations: [], kept: [], error: null };
    fxStrips = [...fxStrips, strip].sort((a, b) => a.fxReturn - b.fxReturn);
    return strip;
  }

  /** Older suggestions of a channel are spent the moment something newer is measured. */
  function makeStale(channel: number): void {
    for (const step of held.values()) if (step.channel === channel && step.dto.status === 'suggested') step.dto.status = 'stale';
  }

  // ── Applying ───────────────────────────────────────────────────────────────

  /** Takes the system response out of the room, as recommendEq did, so a verdict judges the same thing. */
  function withoutSystem(pass: SoundcheckPassMeasurement, system: SystemResponse | null): SoundcheckPassMeasurement {
    if (!system || system.freqs.length === 0) return pass;
    const systemDb = freqs.map((f) => vocal.logInterp(system.freqs, system.magnitudeDb, f));
    const subtract = (curve: readonly number[]): number[] => curve.map((db, i) => db - systemDb[i]);
    return {
      ...pass,
      room: { ...pass.room, curveDb: subtract(pass.room.curveDb) },
      noiseCurveDb: pass.noiseCurveDb && subtract(pass.noiseCurveDb),
    };
  }

  type Outcome = SoundcheckVerdict | { refused: string };

  /**
   * Sends one step and judges it with the next full pass. `onSent` runs once the
   * console confirmed it. A worse result is taken back and measured again.
   */
  async function applyAndCompare(current: Run, step: Held, onSent: () => void = () => undefined): Promise<Outcome> {
    const { strip } = current;
    const before = measured.get(strip.channel)!;
    const system = systemResponse;
    enter(current, 'apply');
    step.dto.status = 'applying';
    publish();
    const hadWrites = session.canRevert(step.target);
    // Not raced against a halt: a step that is being sent must finish its read-back.
    const result = await session.apply(step.dto.stepId);
    if (result.outcome === 'refused') {
      step.dto.status = 'suggested';
      warn(`step ${step.dto.stepId} for channel ${strip.channel} was refused: ${result.error}`);
      if (current.halt) throw current.halt;
      return { refused: result.error };
    }
    before.iterations.set(step.stage, (before.iterations.get(step.stage) ?? 0) + 1);
    if (result.outcome === 'unconfirmed') {
      step.dto.status = 'unconfirmed';
      throw new SoundcheckHalt('read-back', result.error);
    }
    step.dto.status = 'applied';
    // The other stages keep their suggestions: they were worked out together.
    onSent();
    publish();
    const written = await confirmDesk(current, before.read, step);

    const after = await measureAgain(current, before);
    enter(current, 'compare');
    const read = await confirmDesk(current, written);
    const { verdict } = soundcheck.comparePasses({
      before: withoutSystem(before.pass, system),
      after: withoutSystem(after.pass, system),
      predictedDeltaDb: step.predictedDeltaDb,
      target: soundcheck.eqTargetForRole(strip.role),
    });
    step.dto.verdict = verdict;
    strip.verdict = verdict;
    measured.set(strip.channel, { ...after, read });
    if (verdict !== 'worse') return verdict;

    enter(current, 'revert');
    await takeBack(current, step, hadWrites);
    step.dto.status = 'reverted';
    const restored = await readDesk(current);
    const again = await measureAgain(current, { ...before, read: restored });
    measured.set(strip.channel, { ...again, read: await confirmDesk(current, restored) });
    return verdict;
  }

  async function measureAgain(current: Run, m: Measured): Promise<Measured> {
    enter(current, 'measure');
    play(current, m.loop);
    current.watching = true;
    const { passes, meterDb } = await measurePasses(current, m.loop, m.ambient, 1);
    return { ...m, eq: undefined, pass: passes[0], stemToConsoleDb: stemOffset(passes[0], meterDb) };
  }

  /**
   * Takes one step back. The writer can only revert a whole channel, so with
   * earlier steps on it this sends the old values as a step of its own. When the
   * writer refuses that, the whole channel goes back to its baseline. A halt or
   * a read-back that fails ends it there: the rest is left to the engineer.
   */
  async function takeBack(current: Run, step: Held, hadWrites: boolean): Promise<void> {
    if (hadWrites) {
      if (await sendInverse(step)) return;
      if (current.halt) throw current.halt;
    }
    const result = await session.revertTarget(step.target);
    keepDeskChanges(result);
    markReverted(current.strip, step.target);
    if (!result.success) throw new SoundcheckHalt('read-back', result.error);
  }

  async function sendInverse(step: Held): Promise<boolean> {
    const wanted = step.changes.flatMap(({ before, after: _after, unit: _unit, ...place }): Wanted[] => (before === null ? [] : [{ ...place, value: before }]));
    if (wanted.length !== step.changes.length) return false;
    // A block that was off goes off first, so its old settings are not heard on the way back.
    const off = wanted.filter((w) => w.value === false);
    const parts = [off, wanted.filter((w) => w.value !== false)].filter((part) => part.length > 0);
    for (const [i, part] of parts.entries()) {
      const stepId = `${step.dto.stepId}-undo-${i}`;
      undoSteps.set(stepId, { stepId, writes: toWrites(step.target, part) });
      const result = await session.apply(stepId);
      undoSteps.delete(stepId);
      if (result.outcome === 'unconfirmed') {
        step.dto.status = 'unconfirmed';
        throw new SoundcheckHalt('read-back', result.error);
      }
      if (result.outcome !== 'applied') {
        warn(`step ${step.dto.stepId} did not go back on its own (${result.outcome}); reverting the whole channel`);
        return false;
      }
    }
    return true;
  }

  /** Once nothing is left to revert on a strip, none of its steps are on the desk any more. */
  function markReverted(strip: Pick<Strip, 'recommendations'>, target: SoundcheckTarget): void {
    if (session.canRevert(target)) return;
    for (const { dto } of strip.recommendations) if (dto.status === 'applied' || dto.status === 'unconfirmed') dto.status = 'reverted';
  }

  function keepDeskChanges(result: SoundcheckRevertResult): void {
    for (const { target, change } of result.kept) {
      const strip = target.channel === undefined ? fxStripOf(target.fxReturn) : strips.find((s) => s.channel === target.channel);
      strip?.kept.push(change);
    }
  }

  /** Stage by stage, up to three steps each, for as long as each step helps. */
  async function mixChannel(current: Run): Promise<void> {
    for (const stage of STAGES) {
      let outcome: Outcome = 'improved';
      while (outcome === 'improved') {
        const steps = await recommend(current, stage);
        const next = steps.find((s) => s.dto.canApply && s.target.channel !== undefined);
        if (!next) break;
        outcome = await applyAndCompare(current, next);
      }
      if (typeof outcome === 'object' && session.armState().arm !== 'armed') throw new SoundcheckHalt('refused', outcome.refused);
    }
  }

  async function suggest(current: Run): Promise<void> {
    for (const stage of STAGES) await recommend(current, stage);
  }

  /** Preflight to identify. False when the passes disagree and nothing should be worked out. */
  async function measureBaseline(current: Run, accept: () => void): Promise<boolean> {
    const { strip } = current;
    const read = await preflight(current);
    const loop = await findLoop(current);
    makeStale(strip.channel);
    strip.verdict = null;
    strip.kept = [];
    measured.delete(strip.channel);
    accept();
    const { ambient, silentDb } = await measureAmbient(current);
    enter(current, 'baseline');
    play(current, loop);
    const { passes, meterDb } = await measurePasses(current, loop, ambient, BASELINE_PASSES);
    const [first, second] = passes;
    if (!passesAgree(first, second)) {
      strip.verdict = 'inconclusive';
      strip.error = COPY.passesDiffer;
      enter(current, 'done');
      return false;
    }
    enter(current, 'identify');
    if (!isOwnTrack(strip.channel, silentDb, meterDb)) throw new SoundcheckHalt('wrong-channel', COPY.wrongChannel(strip.channel));
    measured.set(strip.channel, {
      read: await confirmDesk(current, read),
      pass: second,
      ambient,
      stemToConsoleDb: stemOffset(second, meterDb),
      loop,
      iterations: new Map(),
    });
    updateSystemResponse();
    return true;
  }

  // ── Requests ───────────────────────────────────────────────────────────────

  const refuse = (request: string, error: string): SoundcheckResult => {
    warn(`${request} refused: ${error}`);
    return fail(error);
  };

  async function startSession(request: StartSoundcheckSessionRequest): Promise<SoundcheckResult> {
    const closed = featureGate();
    if (closed) return refuse('start session', closed);
    if (session.current()) return refuse('start session', COPY.sessionActive);
    if (request.ip === null) return refuse('start session', COPY.needsConsole);
    const { tracks, sessionDir, mode, ip } = request;
    const unique = (values: number[]): boolean => new Set(values).size === values.length;
    if (tracks.length === 0 || !unique(tracks.map((t) => t.channel)) || !unique(tracks.map((t) => t.trackIndex))) {
      return refuse('start session', COPY.badMapping);
    }
    const recorded = deps.readRecording(sessionDir);
    if (!recorded || tracks.some((t) => t.trackIndex >= recorded.length)) return refuse('start session', COPY.badRecording);

    sessionCount += 1;
    const sessionId = `soundcheck-${deps.now()}-${sessionCount}`;
    const opened = session.start({ sessionId, sessionDir, mode, ip, tracks });
    if (!opened.success) return refuse('start session', opened.error);
    resetSession();
    recording = recorded;
    strips = [...tracks]
      .sort((a, b) => a.channel - b.channel)
      .map(({ channel, trackIndex, confirmed }) => ({
        channel,
        trackIndex,
        confirmed,
        name: '',
        role: 'other',
        activity: 'idle',
        stage: null,
        recommendations: [],
        verdict: null,
        kept: [],
        error: null,
      }));
    stopPlaybackLines = playback.onLine(handlePlaybackLine);
    publish();
    await readNames(sessionId);
    return ok;
  }

  /** Names give each strip its role. A channel without one reads as "other" until it is measured. */
  async function readNames(sessionId: string): Promise<void> {
    try {
      const paths = strips.map((s) => `${targetPath(s)}/config`);
      const lines = await session.readLines(paths);
      if (session.current()?.sessionId !== sessionId) return;
      strips.forEach((strip, i) => {
        strip.name = /"([^"]*)"/.exec(lines.get(paths[i])!)?.[1] ?? '';
        strip.role = soundcheck.guessSoundcheckRole(strip.name);
      });
      publish();
    } catch (err) {
      warn(`channel names for ${sessionId} did not read: ${errorText(err)}`);
    }
  }

  async function haltRun(): Promise<void> {
    trip('stopped', null);
    await runDone;
  }

  async function stopSession(): Promise<SoundcheckResult> {
    if (!session.current()) return ok;
    stopping = true;
    session.disarm();
    await haltRun();
    await session.stop();
    stopPlaybackLines?.();
    stopPlaybackLines = null;
    resetSession();
    stopping = false;
    publish();
    return ok;
  }

  async function startChannel(channel: number): Promise<SoundcheckResult> {
    const closed = sessionGate() ?? idleGate();
    if (closed) return refuse('start channel', closed);
    const strip = strips.find((s) => s.channel === channel);
    if (!strip) return refuse('start channel', COPY.needsTrack(channel));
    return begin(strip, async (current, accept) => {
      if (!(await measureBaseline(current, accept))) return;
      await suggest(current);
      enter(current, 'done');
    });
  }

  async function runAutoMix(): Promise<SoundcheckResult> {
    const closed = armedGate() ?? idleGate();
    if (closed) return refuse('auto mix', closed);
    const ready = strips.filter((s) => s.confirmed);
    if (ready.length === 0) return refuse('auto mix', COPY.needsConfirmedChannel);
    if (ready.every((s) => autoMixed.has(s.channel))) autoMixed.clear();
    const strip = ready.find((s) => !autoMixed.has(s.channel))!;
    // Marked before it runs, so one channel with a fault does not hold up the rest.
    autoMixed.add(strip.channel);
    autoMixRunning = true;
    return begin(strip, async (current, accept) => {
      if (!(await measureBaseline(current, accept))) return;
      await mixChannel(current);
      enter(current, 'done');
    });
  }

  async function applyStep(stepId: string): Promise<SoundcheckResult> {
    const closed = armedGate() ?? idleGate();
    if (closed) return refuse('apply', closed);
    const step = held.get(stepId);
    const strip = strips.find((s) => s.channel === step?.channel);
    if (!step || !strip || step.dto.status !== 'suggested' || !measured.has(step.channel)) {
      return refuse('apply', SOUNDCHECK_WRITE_COPY.staleStep);
    }
    if (!step.dto.canApply) return refuse('apply', SOUNDCHECK_WRITE_COPY.suggestOnly);
    return begin(strip, async (current, accept) => {
      const read = await preflight(current);
      if (deskChanges(strip.channel, measured.get(strip.channel)!.read, read).length > 0) {
        makeStale(strip.channel);
        throw new SoundcheckHalt('desk-changed', COPY.deskChanged);
      }
      const outcome = await applyAndCompare(current, step, accept);
      if (typeof outcome === 'object') throw new SoundcheckHalt('refused', outcome.refused);
      await suggest(current);
      enter(current, 'done');
    });
  }

  async function arm(): Promise<SoundcheckResult> {
    const closed = writeGate() ?? idleGate();
    if (closed) return refuse('arm', closed);
    armRequested = true;
    try {
      const result = await session.arm();
      return result.success ? ok : refuse('arm', result.error);
    } finally {
      armRequested = false;
    }
  }

  /** Needs a session and consent only (§14), so it works with the flag and the setting off. */
  async function revert(target: SoundcheckTarget | null): Promise<SoundcheckResult> {
    if (!session.current() || stopping) return refuse('revert', COPY.needsSession);
    if (reverting) return refuse('revert', COPY.busy);
    reverting = true;
    try {
      // The snapshot walk holds the queue for half a minute.
      if (armRequested) session.disarm();
      await haltRun();
      const all: Array<Strip | FxStrip> = [...strips, ...fxStrips];
      const affected = all.filter((s) => target === null || ('channel' in s ? s.channel === target.channel : s.fxReturn === target.fxReturn));
      for (const strip of affected) Object.assign(strip, { activity: 'reverting', kept: [], error: null });
      publish();
      const result = target === null ? await session.revertAll() : await session.revertTarget(target);
      keepDeskChanges(result);
      for (const strip of affected) {
        strip.activity = 'idle';
        markReverted(strip, 'channel' in strip ? { channel: strip.channel } : { fxReturn: strip.fxReturn });
        if ('channel' in strip) {
          // Measured with settings that are gone.
          makeStale(strip.channel);
          measured.delete(strip.channel);
          strip.verdict = null;
        }
        if (!result.success && target !== null) strip.error = result.error;
      }
      publish();
      return result.success ? ok : refuse('revert', result.error);
    } finally {
      reverting = false;
    }
  }

  return {
    startSession,
    stopSession,
    startChannel,
    stopChannel: async (channel) => {
      if (run?.strip.channel === channel) await haltRun();
      return ok;
    },
    arm,
    disarm: () => {
      session.disarm();
      return ok;
    },
    applyStep,
    runAutoMix,
    revertChannel: (target) => revert(target),
    revertSession: () => revert(null),
    getState,
    settled: () => runDone,
  };
}
