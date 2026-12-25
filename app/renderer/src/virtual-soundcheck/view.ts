// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Pure view model for the Soundcheck panel (ADR-0176). It decides what the
// engineer sees and why a control is disabled. Main rechecks every one of
// these conditions, so nothing here is a safety gate.

import type {
  SoundcheckChannelState,
  SoundcheckFxReturnState,
  SoundcheckMode,
  SoundcheckParameterChangeDto,
  SoundcheckRecommendationDto,
  SoundcheckRevertState,
  SoundcheckSessionState,
  SoundcheckStage,
  SoundcheckTrackMapping,
  StartSoundcheckSessionRequest,
} from '../../../electron/ipc/virtual-soundcheck-contract';
import type { ConsoleLinkStateDto } from '../../../electron/ipc/api';
import type { SessionManifestTrack } from '../soundcheck-panel';
import * as copy from './copy';

export const CONSOLE_CHANNEL_COUNT = 32;
export const STAGES: readonly SoundcheckStage[] = ['eq', 'gate', 'compressor', 'balance', 'fx'];

const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const HZ_PER_KHZ = 1000;

/** The engineer's own pick for a track. A pick is always a confirmation. */
export type MappingPicks = Readonly<Record<number, number | null>>;

/** Keys of requests that are still waiting for main. */
export const REQUEST = {
  start: 'start-session',
  stop: 'stop-session',
  arm: 'arm',
  disarm: 'disarm',
  revertSession: 'revert-session',
  measure: (channel: number) => `measure-${channel}`,
  stopChannel: (channel: number) => `stop-${channel}`,
  apply: (stepId: string) => `apply-${stepId}`,
  revertChannel: (channel: number) => `revert-channel-${channel}`,
  revertFxReturn: (fxReturn: number) => `revert-fx-${fxReturn}`,
} as const;

export interface SoundcheckViewInput {
  session: SoundcheckSessionState | null;
  /** The mode the next session starts in. */
  modeChoice: SoundcheckMode;
  /** The loaded recording, from the Session tab's store. */
  sessionDir: string | null;
  tracks: readonly SessionManifestTrack[];
  picks: MappingPicks;
  consentGranted: boolean;
  selectedIp: string | null;
  consoleName: string | null;
  liveStateStatus: string;
  linkStatus: ConsoleLinkStateDto['status'];
  consoleChannels: readonly { index: number; name: string }[];
  pending: readonly string[];
  armDialogOpen: boolean;
  now: number;
}

export interface MappingRow {
  trackIndex: number;
  trackLabel: string;
  channel: number | null;
  assumed: boolean;
  matchLabel: string;
  roleLabel: string;
}

export interface RecommendationView {
  stepId: string;
  title: string;
  basis: string;
  status: string;
  changes: { label: string; value: string }[];
  measured: string;
  showApply: boolean;
  applyLabel: string;
  applyDisabledReason: string | null;
}

export interface StripView {
  key: string;
  /** Exactly one of these names the strip. */
  target: { channel: number } | { fxReturn: number };
  title: string;
  role: string | null;
  activity: string;
  active: boolean;
  verdict: string | null;
  error: string | null;
  stages: { stage: SoundcheckStage; label: string; progress: copy.StageProgress; progressLabel: string }[];
  recommendations: RecommendationView[];
  /** FX returns are measured through the channels that feed them. */
  showMeasure: boolean;
  measureDisabledReason: string | null;
  showStop: boolean;
  revertDisabledReason: string | null;
  kept: { label: string; value: string }[];
}

export interface SoundcheckView {
  sessionActive: boolean;
  setupLockedReason: string | null;
  consoleStatus: string;
  consoleOnline: boolean;
  measurementStatus: string;
  mapping: MappingRow[];
  channelOptions: { value: string; label: string }[];
  assumedNote: string | null;
  canConfirmAll: boolean;
  startLabel: string;
  startDisabledReason: string | null;
  mode: SoundcheckMode;
  modeLockedReason: string | null;
  applyModeDisabledReason: string | null;
  arm: {
    visible: boolean;
    disabledReason: string | null;
    showLock: boolean;
    snapshotRunning: boolean;
    armed: boolean;
    countdown: string | null;
    dialogOpen: boolean;
  };
  autoMixRunning: boolean;
  channels: StripView[];
  fxReturns: StripView[];
  stopDisabledReason: string | null;
  revertSessionDisabledReason: string | null;
  error: string | null;
}

/** The first condition that fails names the reason; null means the control is live. */
function firstReason(...checks: [failed: boolean, reason: string][]): string | null {
  return checks.find(([failed]) => failed)?.[1] ?? null;
}

/**
 * Track to channel pairs. Until the engineer picks, the channel is a guess: the
 * console input the track was recorded from, or else its position in the list.
 */
export function trackMappings(
  tracks: readonly SessionManifestTrack[],
  picks: MappingPicks,
): { trackIndex: number; channel: number | null; confirmed: boolean }[] {
  return tracks.map((track, trackIndex) => {
    const pick = picks[trackIndex];
    if (pick !== undefined) return { trackIndex, channel: pick, confirmed: pick !== null };
    const assumed = (track.sourceChannels?.[0] ?? trackIndex) + 1;
    const inRange = Number.isInteger(assumed) && assumed >= 1 && assumed <= CONSOLE_CHANNEL_COUNT;
    return { trackIndex, channel: inRange ? assumed : null, confirmed: false };
  });
}

/** Picks that confirm every channel the panel assumed. */
export function confirmAllPicks(tracks: readonly SessionManifestTrack[], picks: MappingPicks): MappingPicks {
  const next: Record<number, number | null> = { ...picks };
  for (const m of trackMappings(tracks, picks)) if (m.channel !== null) next[m.trackIndex] = m.channel;
  return next;
}

type ConsoleInput = Pick<SoundcheckViewInput, 'consentGranted' | 'selectedIp' | 'liveStateStatus' | 'linkStatus'>;

/** The console the session can use, or null while it is away or access is off. */
export function onlineConsoleIp(s: ConsoleInput): string | null {
  return s.consentGranted && s.liveStateStatus === 'watching' && s.linkStatus === 'online' ? s.selectedIp : null;
}

/** The start request, or null when no recording is loaded. */
export function startRequest(input: SoundcheckViewInput): StartSoundcheckSessionRequest | null {
  if (input.sessionDir === null) return null;
  const tracks = trackMappings(input.tracks, input.picks).filter(
    (m): m is SoundcheckTrackMapping => m.channel !== null,
  );
  return { sessionDir: input.sessionDir, mode: input.modeChoice, ip: onlineConsoleIp(input), tracks };
}

const DECIMALS_FINE = 2;

/** Fixed decimals with a true minus sign, and never a minus on zero. */
function fixed(value: number, decimals: number): string {
  const text = Math.abs(value).toFixed(decimals);
  return value < 0 && Number(text) > 0 ? `−${text}` : text;
}

export function formatValue(
  value: SoundcheckParameterChangeDto['before'],
  { parameter, unit }: Pick<SoundcheckParameterChangeDto, 'parameter' | 'unit'>,
): string {
  if (value === null) return copy.VALUE_UNKNOWN;
  if (typeof value === 'boolean') return value ? copy.SWITCH_ON : copy.SWITCH_OFF;
  if (typeof value === 'string') return unit === 'ratio' ? copy.ratioValue(value) : value;
  if (value === -Infinity) return copy.LEVEL_DOWN;
  switch (unit) {
    case 'dB': {
      const text = fixed(value, 1);
      return copy.decibelValue(parameter === 'eq-gain' && value > 0 && Number(text) > 0 ? `+${text}` : text);
    }
    case 'Hz':
      return value >= HZ_PER_KHZ ? copy.kilohertzValue(fixed(value / HZ_PER_KHZ, DECIMALS_FINE)) : copy.hertzValue(fixed(value, 0));
    case 'ms':
      return copy.millisecondValue(fixed(value, Number.isInteger(value) ? 0 : 1));
    case 'dB/oct':
      return copy.slopeValue(fixed(value, 0));
    case 'ratio':
      return copy.ratioValue(fixed(value, 1));
    case 'q':
      return fixed(value, 1);
    default:
      return String(value);
  }
}

/** m:ss until the relock, rounded up so it reads 0:01 until the end; null once it is due. */
export function countdownText(relockAt: number, now: number): string | null {
  const seconds = Math.ceil((relockAt - now) / MS_PER_SECOND);
  if (seconds <= 0) return null;
  return `${Math.floor(seconds / SECONDS_PER_MINUTE)}:${String(seconds % SECONDS_PER_MINUTE).padStart(2, '0')}`;
}

function stageViews(current: SoundcheckStage | null, active: boolean): StripView['stages'] {
  const at = current === null ? -1 : STAGES.indexOf(current);
  return STAGES.map((stage, i) => {
    let progress: copy.StageProgress = 'waiting';
    if (i < at) progress = 'done';
    // Idle on a stage can mean finished or stopped part way, so it claims neither.
    else if (i === at) progress = active ? 'active' : 'reached';
    return { stage, label: copy.STAGE_LABELS[stage], progress, progressLabel: copy.STAGE_PROGRESS_LABELS[progress] };
  });
}

interface StripContext {
  input: SoundcheckViewInput;
  session: SoundcheckSessionState;
  busy: boolean;
  online: boolean;
}

function recommendationView(rec: SoundcheckRecommendationDto, mappingConfirmed: boolean, ctx: StripContext): RecommendationView {
  const { input, session } = ctx;
  const applying = rec.status === 'applying' || input.pending.includes(REQUEST.apply(rec.stepId));
  return {
    stepId: rec.stepId,
    title: copy.KIND_LABELS[rec.kind],
    basis: copy.BASIS_LABELS[rec.basis],
    status: copy.STATUS_LABELS[rec.status],
    changes: rec.changes.map((c) => ({
      label: copy.parameterLabel(c),
      value: copy.changeSentence(formatValue(c.before, c), formatValue(c.after, c)),
    })),
    measured: rec.verdict === null ? copy.MEASURED_PENDING : copy.VERDICT_LABELS[rec.verdict],
    showApply: session.mode === 'apply',
    applyLabel: applying ? copy.APPLYING_BUTTON : copy.APPLY_BUTTON,
    applyDisabledReason: firstReason(
      [session.sessionId === null, copy.NEEDS_SESSION],
      [!rec.canApply, copy.SUGGEST_ONLY_KIND],
      [rec.status === 'stale', copy.STEP_STALE],
      [rec.status === 'applied', copy.STEP_APPLIED],
      [rec.status === 'unconfirmed', copy.STEP_UNCONFIRMED],
      [!input.consentGranted, copy.NEEDS_CONSENT],
      [!session.applyEnabled, copy.NEEDS_LABS],
      [!ctx.online, copy.NEEDS_CONNECTION],
      [!mappingConfirmed, copy.NEEDS_CONFIRMED_MAPPING],
      [applying || ctx.busy, copy.BUSY],
      [session.arm !== 'armed', copy.NEEDS_ARM],
    ),
  };
}

/** Revert needs consent and a baseline only (ADR-0176 §14): never the arm, the Labs setting or a quiet moment. */
function revertReason(consentGranted: boolean, available: boolean): string | null {
  return firstReason([!available, copy.NEEDS_CHANGE], [!consentGranted, copy.NEEDS_CONSENT]);
}

function sharedStrip(strip: SoundcheckChannelState | SoundcheckFxReturnState, mappingConfirmed: boolean, ctx: StripContext) {
  return {
    activity: copy.ACTIVITY_LABELS[strip.activity],
    active: strip.activity !== 'idle',
    error: strip.error,
    recommendations: strip.recommendations.map((r) => recommendationView(r, mappingConfirmed, ctx)),
    revertDisabledReason: revertReason(ctx.input.consentGranted, strip.revertAvailable),
    kept: strip.keptDeskChanges.map((k) => ({ label: copy.parameterLabel(k), value: formatValue(k.deskValue, k) })),
  };
}

function channelStrip(ch: SoundcheckChannelState, ctx: StripContext): StripView {
  const active = ch.activity !== 'idle';
  return {
    ...sharedStrip(ch, ch.mappingConfirmed, ctx),
    key: `ch-${ch.channel}`,
    target: { channel: ch.channel },
    title: copy.channelName(ch.channel, ch.name),
    role: copy.ROLE_LABELS[ch.role],
    verdict: ch.verdict === null ? null : copy.VERDICT_LABELS[ch.verdict],
    stages: stageViews(ch.stage, active),
    showMeasure: true,
    measureDisabledReason: firstReason(
      [ctx.session.sessionId === null, copy.NEEDS_SESSION],
      [ch.trackIndex === null, copy.NEEDS_TRACK],
      [ctx.busy, copy.BUSY],
    ),
    showStop: active || ctx.input.pending.includes(REQUEST.measure(ch.channel)),
  };
}

function fxStrip(fx: SoundcheckFxReturnState, ctx: StripContext): StripView {
  return {
    // An FX return has no track, so there is no mapping to confirm (§9).
    ...sharedStrip(fx, true, ctx),
    key: `fx-${fx.fxReturn}`,
    target: { fxReturn: fx.fxReturn },
    title: copy.fxReturnName(fx.fxReturn, fx.name),
    role: null,
    verdict: null,
    stages: [],
    showMeasure: false,
    measureDisabledReason: null,
    showStop: false,
  };
}

function consoleStatus(input: SoundcheckViewInput, online: boolean): string {
  if (!input.consentGranted) return copy.CONSOLE_NEEDS_CONSENT;
  if (online) return copy.consoleConnected(input.consoleName || String(input.selectedIp));
  const waiting = input.liveStateStatus === 'starting' || (input.liveStateStatus === 'watching' && input.linkStatus === 'unknown');
  return waiting ? copy.CONSOLE_CONNECTING : copy.CONSOLE_DISCONNECTED;
}

function measurementStatus(session: SoundcheckSessionState | null, active: boolean): string {
  if (!session || !active) return copy.MEASURE_IDLE;
  const measuring = session.channels.find((c) => c.activity === 'measuring');
  if (measuring) return copy.measuringStatus(copy.channelName(measuring.channel, measuring.name));
  return session.systemResponse ? copy.systemResponseStatus(session.systemResponse.channelCount) : copy.MEASURE_READY;
}

/** While a session runs, main's copy of the mapping is the truth; before that, the engineer's picks. */
function mappingRows(input: SoundcheckViewInput, active: boolean): MappingRow[] {
  const { session } = input;
  const row = (trackIndex: number, tracks: readonly SessionManifestTrack[], channel: number | null, confirmed: boolean, roleLabel: string): MappingRow => ({
    trackIndex,
    trackLabel: tracks[trackIndex]?.label || copy.trackName(trackIndex + 1),
    channel,
    assumed: channel !== null && !confirmed,
    matchLabel: channel === null ? copy.SKIPPED_BADGE : confirmed ? copy.CONFIRMED_BADGE : copy.ASSUMED_BADGE,
    roleLabel,
  });
  if (session && active) {
    const tracks = session.sessionDir === input.sessionDir ? input.tracks : [];
    return session.channels.flatMap((c) =>
      c.trackIndex === null ? [] : [row(c.trackIndex, tracks, c.channel, c.mappingConfirmed, copy.ROLE_LABELS[c.role])],
    );
  }
  return trackMappings(input.tracks, input.picks).map((m) =>
    row(m.trackIndex, input.tracks, m.channel, m.confirmed, copy.ROLE_PENDING),
  );
}

function channelOptions(names: SoundcheckViewInput['consoleChannels']): SoundcheckView['channelOptions'] {
  const byIndex = new Map(names.map((c) => [c.index, c.name]));
  return [
    { value: '', label: copy.SKIP_TRACK },
    ...Array.from({ length: CONSOLE_CHANNEL_COUNT }, (_, i) => ({
      value: String(i + 1),
      label: copy.channelName(i + 1, byIndex.get(i + 1) ?? ''),
    })),
  ];
}

export function soundcheckView(input: SoundcheckViewInput): SoundcheckView {
  const { session, pending } = input;
  const active = session !== null && session.sessionId !== null;
  const online = onlineConsoleIp(input) !== null;
  const strips: (SoundcheckRevertState & { activity: string })[] = session ? [...session.channels, ...session.fxReturns] : [];
  const busy =
    pending.length > 0 ||
    strips.some((s) => s.activity !== 'idle') ||
    session?.autoMixRunning === true ||
    session?.arm === 'arming';

  const mapping = mappingRows(input, active);
  const mapped = mapping.flatMap((m) => (m.channel === null ? [] : [m.channel]));
  const assumedCount = mapping.filter((m) => m.assumed).length;

  const applyEnabled = session?.applyEnabled === true;
  const mode = active ? session.mode : input.modeChoice;
  const applyMode = mode === 'apply';
  const starting = pending.includes(REQUEST.start);
  const setupLocked = active || starting;

  const arm = session?.arm ?? 'disarmed';
  const armDisabledReason = firstReason(
    [!active, copy.NEEDS_SESSION],
    [!input.consentGranted, copy.NEEDS_CONSENT],
    [!applyEnabled, copy.NEEDS_LABS],
    [!online, copy.NEEDS_CONNECTION],
    [busy, copy.BUSY],
  );
  let countdown: string | null = null;
  if (arm === 'armed' && session && session.relockAt !== null) {
    const time = countdownText(session.relockAt, input.now);
    countdown = time === null ? copy.LOCKING_COPY : copy.relockCountdown(time);
  }

  const ctx = session && { input, session, busy, online };
  return {
    sessionActive: active,
    setupLockedReason: firstReason([setupLocked, copy.SETUP_LOCKED]),
    consoleStatus: consoleStatus(input, online),
    consoleOnline: online,
    measurementStatus: measurementStatus(session, active),
    mapping,
    channelOptions: channelOptions(input.consoleChannels),
    assumedNote: assumedCount > 0 ? copy.assumedNote(assumedCount) : null,
    canConfirmAll: !setupLocked && assumedCount > 0,
    startLabel: starting ? copy.STARTING_SESSION_BUTTON : copy.START_SESSION_BUTTON,
    startDisabledReason: firstReason(
      [active, copy.SESSION_RUNNING],
      [input.sessionDir === null, copy.NEEDS_RECORDING],
      [mapped.length === 0, copy.NEEDS_MAPPING],
      [new Set(mapped).size !== mapped.length, copy.DUPLICATE_MAPPING],
      [applyMode && !input.consentGranted, copy.NEEDS_CONSENT],
      [applyMode && session === null, copy.NEEDS_STATE],
      [applyMode && !applyEnabled, copy.NEEDS_LABS],
      [applyMode && !online, copy.NEEDS_CONNECTION],
      [busy, copy.BUSY],
    ),
    mode,
    modeLockedReason: firstReason([setupLocked, copy.MODE_LOCKED]),
    applyModeDisabledReason: firstReason([setupLocked, copy.MODE_LOCKED], [session === null, copy.NEEDS_STATE], [!applyEnabled, copy.NEEDS_LABS]),
    arm: {
      visible: applyMode || arm !== 'disarmed',
      disabledReason: armDisabledReason,
      showLock: arm !== 'disarmed',
      snapshotRunning: arm === 'arming',
      armed: arm === 'armed',
      countdown,
      dialogOpen: input.armDialogOpen && active && applyMode && arm === 'disarmed',
    },
    autoMixRunning: session?.autoMixRunning === true,
    channels: ctx ? ctx.session.channels.map((c) => channelStrip(c, ctx)) : [],
    fxReturns: ctx ? ctx.session.fxReturns.map((f) => fxStrip(f, ctx)) : [],
    // With no state from main a session may still be running, so Stop stays live.
    stopDisabledReason: firstReason([session !== null && !setupLocked, copy.NEEDS_SESSION]),
    revertSessionDisabledReason: revertReason(input.consentGranted, strips.some((s) => s.revertAvailable)),
    error: session?.error ?? null,
  };
}
