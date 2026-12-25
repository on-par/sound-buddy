// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// The one Virtual Soundcheck session main holds (ADR-0176 §1, §13, §15).
//
// It owns ONE shared console socket and ONE serialized queue. Every read, write,
// read-back and the arm walk goes through that queue, so two callers can never
// interleave datagrams. The armed writer lives as long as the app, not the
// session: its ledger is what keeps revert possible after a session ends.
//
// It also feeds the writer everything that relocks it: link state, power events,
// settings and flag changes, and completed measurements. The writer runs its own
// idle timer. Every effect is injected.

import {
  SOUNDCHECK_WRITE_COPY,
  createSoundcheckConsoleWriter,
  type SoundcheckApplyResult,
  type SoundcheckArmResult,
  type SoundcheckArmState,
  type SoundcheckHeldStep,
  type SoundcheckRevertResult,
  type SoundcheckTarget,
  type SoundcheckWriterEvent,
} from '../ipc/console-soundcheck-write';
import { readNodeLine } from '../ipc/console-channel-state';
import type { ConsoleQueryOptions } from '../ipc/console-connection';
import type { ConsoleLiveTapLink, ConsoleLiveTapListener } from '../ipc/console-live-tap';
import type { SharedConsoleSocket } from '../ipc/console-shared-socket';
import {
  readSoundcheckChannel,
  readSoundcheckStatic,
  type SoundcheckChannelRead,
  type SoundcheckReadDeps,
  type SoundcheckStaticRead,
} from '../ipc/console-soundcheck-read';
import {
  VIRTUAL_SOUNDCHECK_APPLY_SETTING,
  type SoundcheckMode,
  type SoundcheckResult,
  type SoundcheckTrackMapping,
} from '../ipc/virtual-soundcheck-contract';
import { assertConsoleNetworkConsent } from '../console-network-consent';
import { SOUNDCHECK_COPY as COPY } from './copy';
import { passTickFrom, type PassTick } from './measurement-pass';

/** How often an armed session looks for a setting or flag that was turned off. */
export const POLICY_CHECK_MS = 1000;
/** queryConsole already resends an unanswered datagram. */
const READ_ATTEMPTS = 1;

/** The gates as main reads them right now. Read again on every use. */
export interface SoundcheckPolicy {
  featureEnabled: boolean;
  /** Pro: virtual-soundcheck and live-monitoring. */
  entitled: boolean;
  consentGranted: boolean;
  /** The Labs setting (§8). Off when it cannot be read. */
  applyEnabled: boolean;
}

export interface SoundcheckSessionDeps {
  getPolicy: () => SoundcheckPolicy;
  openSocket: (ip: string) => SharedConsoleSocket;
  onLiveTap: (listener: ConsoleLiveTapListener) => () => void;
  latestLink: () => ConsoleLiveTapLink;
  onMeasurementLine: (listener: (line: Record<string, unknown>) => void) => () => void;
  onPowerEvent: (listener: (event: 'suspend' | 'lock-screen') => void) => () => void;
  /** userData `console-captures`. */
  capturesDir: string;
  writeFile: (filePath: string, contents: string) => Promise<void>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Runs `callback` once after `ms`; the result cancels it. */
  startTimer: (ms: number, callback: () => void) => () => void;
  log: (message: string) => void;
  logWarn: (message: string) => void;
  queryOptions?: ConsoleQueryOptions;
}

export interface SoundcheckSessionHooks {
  getStep: (stepId: string) => SoundcheckHeldStep | null;
  onArmState: (state: SoundcheckArmState) => void;
  onTick: (tick: PassTick) => void;
  /** Linear /meters/1 input levels, channels 1 to 32 in order. */
  onMeters: (inputs: readonly number[]) => void;
  onLinkLost: () => void;
}

export interface OpenSoundcheckSession {
  sessionId: string;
  sessionDir: string;
  mode: SoundcheckMode;
  ip: string;
  tracks: readonly SoundcheckTrackMapping[];
}

export interface SoundcheckSession {
  start(session: OpenSoundcheckSession): SoundcheckResult;
  /** Disarms at once, lets the running console job finish, then closes the socket. */
  stop(): Promise<void>;
  current(): OpenSoundcheckSession | null;
  isLinkOnline(): boolean;
  /** Epoch ms of the last measurement tick, or null before the first. */
  lastTickAt(): number | null;
  lastMetersAt(): number | null;
  readChannel(channel: number): Promise<SoundcheckChannelRead>;
  readStatic(): Promise<SoundcheckStaticRead>;
  /** Raw `/node` lines by path. */
  readLines(paths: readonly string[]): Promise<Map<string, string>>;
  arm(): Promise<SoundcheckArmResult>;
  /** Never queued: it has to stop an arm that waits, a walk or a send that is running. */
  disarm(): void;
  apply(stepId: string): Promise<SoundcheckApplyResult>;
  revertTarget(target: SoundcheckTarget): Promise<SoundcheckRevertResult>;
  revertAll(): Promise<SoundcheckRevertResult>;
  canRevert(target?: SoundcheckTarget): boolean;
  armState(): SoundcheckArmState;
  /** Tells the writer a pass was measured, which holds off the idle relock. */
  measurementCompleted(): void;
}

interface Open {
  session: OpenSoundcheckSession;
  socket: SharedConsoleSocket;
  unsubscribe: Array<() => void>;
  closing: Promise<void> | null;
}

export function createSoundcheckSession(deps: SoundcheckSessionDeps, hooks: SoundcheckSessionHooks): SoundcheckSession {
  let open: Open | null = null;
  let tail: Promise<unknown> = Promise.resolve();
  let tickAt: number | null = null;
  let metersAt: number | null = null;
  let cancelPolicyCheck: (() => void) | null = null;
  let warned = new Set<string>();

  /** Counts everything that ends an arm, so one still in the queue ends too. */
  let relocks = 0;

  const consentSettings = () => ({ consoleNetworkConsentGranted: deps.getPolicy().consentGranted });

  const writer = createSoundcheckConsoleWriter({
    getSettings: () => {
      const policy = deps.getPolicy();
      return {
        consoleNetworkConsentGranted: policy.consentGranted,
        // The flag only hides the feature, but a hidden feature must not write (§15).
        // Neither may a session the engineer opened only for suggestions.
        [VIRTUAL_SOUNDCHECK_APPLY_SETTING]:
          policy.applyEnabled && policy.featureEnabled && policy.entitled && open?.session.mode === 'apply',
      };
    },
    getSession: () =>
      open && {
        sessionId: open.session.sessionId,
        ip: open.session.ip,
        createSocket: open.socket.createSocket,
        isMappingConfirmed: (channel) => open?.session.tracks.some((t) => t.channel === channel && t.confirmed) === true,
      },
    getStep: hooks.getStep,
    capturesDir: deps.capturesDir,
    writeFile: deps.writeFile,
    now: deps.now,
    sleep: deps.sleep,
    startTimer: deps.startTimer,
    onArmState: (state) => {
      watchPolicy(state.arm !== 'disarmed');
      hooks.onArmState(state);
    },
    log: deps.log,
    logWarn: deps.logWarn,
    queryOptions: deps.queryOptions,
  });

  function signal(event: SoundcheckWriterEvent): void {
    if (event.type !== 'measurement-completed' && !(event.type === 'link' && event.online)) relocks += 1;
    writer.handleEvent(event);
  }

  /** The writer cannot relock an arm it has not started, so a queued one checks for itself. */
  function arm(): Promise<SoundcheckArmResult> {
    const asked = relocks;
    return enqueue(async () => {
      if (relocks === asked) return writer.arm();
      deps.logWarn('soundcheck-session: an arm was dropped, a relock came while it waited');
      return { success: false, error: SOUNDCHECK_WRITE_COPY.armStopped };
    });
  }

  /** Settings have no change event in main, so an armed session looks once a second. */
  function watchPolicy(on: boolean): void {
    cancelPolicyCheck?.();
    cancelPolicyCheck = on ? deps.startTimer(POLICY_CHECK_MS, checkPolicy) : null;
  }

  function checkPolicy(): void {
    const policy = deps.getPolicy();
    if (!policy.consentGranted) return signal({ type: 'consent-revoked' });
    if (!policy.featureEnabled || !policy.entitled) return signal({ type: 'feature-flag-off' });
    if (!policy.applyEnabled) return signal({ type: 'apply-setting-off' });
    watchPolicy(true);
  }

  /** Runs `job` after everything queued before it. The caller gets its result or error. */
  function enqueue<T>(job: () => Promise<T>): Promise<T> {
    const next = tail.then(job);
    // Only the order matters here: `next` itself carries a failure to the caller.
    tail = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  function read<T>(job: (io: SoundcheckReadDeps, ip: string) => Promise<T>): Promise<T> {
    const requestedBy = open;
    return enqueue(async () => {
      if (!open || open !== requestedBy || open.closing) throw new Error(COPY.needsSession);
      return job({ createSocket: open.socket.createSocket, log: deps.log, logWarn: deps.logWarn }, open.session.ip);
    });
  }

  const onlineAt = (link: ConsoleLiveTapLink, ip: string): boolean => link.ip === ip && link.link.status === 'online';

  function handleLink(event: ConsoleLiveTapLink, ip: string): void {
    const online = onlineAt(event, ip);
    if (event.ip !== null && event.ip !== ip) signal({ type: 'console-changed' });
    signal({ type: 'link', online });
    if (!online) hooks.onLinkLost();
  }

  function start(session: OpenSoundcheckSession): SoundcheckResult {
    if (open) return { success: false, error: COPY.sessionActive };
    const link = deps.latestLink();
    if (link.ip !== null && link.ip !== session.ip) return { success: false, error: COPY.otherConsole };
    if (!onlineAt(link, session.ip)) return { success: false, error: COPY.needsConsole };
    if (!deps.getPolicy().consentGranted) return { success: false, error: SOUNDCHECK_WRITE_COPY.needsConsent };
    // No socket object exists before this passes (§8).
    assertConsoleNetworkConsent(consentSettings());
    tickAt = null;
    metersAt = null;
    warned = new Set();
    open = {
      session,
      socket: deps.openSocket(session.ip),
      closing: null,
      unsubscribe: [
        deps.onLiveTap((event) => {
          if (event.type === 'link') handleLink(event, session.ip);
          else if (event.type === 'meters' && event.ip === session.ip) {
            metersAt = deps.now();
            hooks.onMeters(event.meters.inputs);
          }
        }),
        deps.onMeasurementLine((line) => {
          const tick = passTickFrom(line, (message) => {
            // The stream repeats a broken field ten times a second.
            if (warned.has(message)) return;
            warned.add(message);
            deps.logWarn(`soundcheck-session: ${message}`);
          });
          if (!tick) return;
          tickAt = deps.now();
          hooks.onTick(tick);
        }),
        deps.onPowerEvent((type) => signal({ type })),
      ],
    };
    signal({ type: 'link', online: true });
    deps.log(`soundcheck-session: ${session.sessionId} opened for ${session.ip} (${session.mode})`);
    return { success: true };
  }

  async function close(closing: Open): Promise<void> {
    signal({ type: 'session-ended' });
    await tail;
    for (const unsubscribe of closing.unsubscribe) unsubscribe();
    closing.socket.close();
    open = null;
    signal({ type: 'link', online: false });
    deps.log(`soundcheck-session: ${closing.session.sessionId} closed`);
  }

  return {
    start,
    stop: async () => {
      if (!open) return;
      open.closing ??= close(open);
      await open.closing;
    },
    current: () => open?.session ?? null,
    isLinkOnline: () => open !== null && onlineAt(deps.latestLink(), open.session.ip),
    lastTickAt: () => tickAt,
    lastMetersAt: () => metersAt,
    readChannel: (channel) =>
      read((io, ip) => readSoundcheckChannel(io, consentSettings(), ip, channel, { queryOptions: deps.queryOptions })),
    readStatic: () =>
      read((io, ip) => readSoundcheckStatic(io, consentSettings(), ip, undefined, { queryOptions: deps.queryOptions })),
    readLines: (paths) =>
      read(async (io, ip) => {
        const lines = new Map<string, string>();
        for (const path of paths) {
          assertConsoleNetworkConsent(consentSettings());
          lines.set(path, await readNodeLine(io, ip, path, deps.queryOptions, READ_ATTEMPTS));
        }
        return lines;
      }),
    arm,
    disarm: () => {
      relocks += 1;
      writer.disarm();
    },
    apply: (stepId) => enqueue(() => writer.applyStep(stepId)),
    // Two methods on purpose: the writer reads a missing target as "the whole session".
    revertTarget: (target) => enqueue(() => writer.revertChannel(target)),
    revertAll: () => enqueue(() => writer.revertSession()),
    canRevert: (target) => writer.canRevert(target),
    armState: () => writer.getArmState(),
    measurementCompleted: () => signal({ type: 'measurement-completed' }),
  };
}
