// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Vocal EQ coach "Apply to console" / "Undo on console" (#1940, ADR-0171):
// the desktop app's only console write path. Everything here is pure or
// takes its side effects as deps, so the whole decision is testable without
// Electron or a socket:
//
//   1. Gate: consoleNetworkConsentGranted (ADR-0006) AND the separate Labs
//      opt-in vocalAutoEqConsoleWriteEnabled, both re-read in main per call.
//   2. Validate the renderer payload (never trusted): channel 1-32, at most
//      four bell bands inside the coach's own limits, HPF 20-400 Hz.
//   3. Read the channel's mute, HPF and EQ over the existing /node read path.
//      Refuse a muted channel, an active cut band, or a band move bigger than
//      MAX_BAND_GAIN_CHANGE_DB.
//   4. Keep the FIRST pre-apply reading per console ip + channel, in main, as
//      the undo snapshot. Undo takes no EQ values from the renderer.
//   5. Send through encodeEqWriteMessage (packages/console's write allowlist),
//      wait, read back, and report anything that did not land.

import type { OscMessage } from '@sound-buddy/console/dist-cjs/index.js';
import type {
  ChannelEqWrite,
  ChannelEqWriteBand,
  ChannelEqWriteHpf,
  ConsoleEqBandToken,
  ConsoleHpfSlope,
} from '@sound-buddy/console/dist-cjs/index.js';
import { loadConsoleModule } from '../console-loader';
import type { AppSettings, VocalEqApplyRequest, VocalEqConsoleWriteResult, VocalEqUndoRequest } from './api';
import { CONSOLE_OSC_PORT } from './console-discovery';
import { parseConsoleFreq } from './console-eq-signals';

const { parseChannelStrips, buildChannelEqWrite, encodeEqWriteMessage, EQ_BAND_TYPE_ENUM, HPF_SLOPE_ENUM } =
  loadConsoleModule();

// ── Limits ───────────────────────────────────────────────────────────────────
// The coach's own fit limits (docs/epics/vocal-auto-eq.md step 6), enforced
// again here because main never trusts the renderer.
export const VOCAL_EQ_GAIN_MIN_DB = -6;
export const VOCAL_EQ_GAIN_MAX_DB = 3;
export const VOCAL_EQ_Q_MIN = 0.7;
export const VOCAL_EQ_Q_MAX = 4;
export const VOCAL_EQ_FREQ_MIN_HZ = 20;
export const VOCAL_EQ_FREQ_MAX_HZ = 20_000;
export const VOCAL_EQ_HPF_MIN_HZ = 20;
export const VOCAL_EQ_HPF_MAX_HZ = 400;
export const VOCAL_EQ_MAX_BANDS = 4;
export const CONSOLE_INPUT_CHANNELS = 32;
/** Largest gain move one Apply may make on any band, vs what the console has now. */
export const MAX_BAND_GAIN_CHANGE_DB = 6;
/** Time for the console to settle the writes before they are read back. */
export const READBACK_SETTLE_MS = 150;

// Readback tolerances: the console stores each parameter on its own step grid
// and /node prints it rounded (X32/M32: EQ freq 201 log steps, gain 0.25 dB,
// Q 72 log steps, HPF 101 log steps; Hz text to 3-4 significant figures).
const FREQ_READBACK_TOLERANCE_RATIO = 0.04;
const GAIN_READBACK_TOLERANCE_DB = 0.25;
const Q_READBACK_TOLERANCE_RATIO = 0.1;
const HPF_READBACK_TOLERANCE_RATIO = 0.04;
const EPSILON = 1e-6;
const CHANNEL_PAD = 2;
const GAIN_DECIMALS = 1;
const Q_DECIMALS = 1;

// ── Copy ─────────────────────────────────────────────────────────────────────
export const WRITE_NEEDS_CONSENT_ERROR =
  'Sound Buddy needs console access before it can change the console. Connect to the console and allow access, then try again.';
export const WRITE_NEEDS_OPT_IN_ERROR =
  'Applying EQ to the console is off. Turn on Settings ▸ Labs ▸ Vocal EQ coach: apply to console, then try again.';
export const WRITE_BUSY_ERROR = 'Another console EQ change is still running. Wait for it to finish, then try again.';
const UNREADABLE_REQUEST_ERROR = 'Sound Buddy could not read that request. Learn the vocal again, then try once more.';
const BAD_IP_ERROR = 'The console IP is not valid. Connect to the console again from the Mixer, then try again.';
const BAD_CHANNEL_ERROR = `Pick a console input channel 1 to ${CONSOLE_INPUT_CHANNELS}, then try again.`;
const BAD_HPF_ERROR = `The suggested high-pass must be ${VOCAL_EQ_HPF_MIN_HZ} to ${VOCAL_EQ_HPF_MAX_HZ} Hz at 12, 18 or 24 dB/oct. Learn the vocal again, then apply.`;
const BAD_BANDS_ERROR = 'The suggested bands were not readable. Learn the vocal again, then apply.';
const TOO_MANY_BANDS_ERROR = `A channel EQ takes at most ${VOCAL_EQ_MAX_BANDS} bands. Learn the vocal again, then apply.`;

export interface ChannelEqSnapshot {
  /** True when the channel's own on switch is off (/ch/NN/mix OFF). */
  muted: boolean;
  eqOn: boolean;
  hpf: ChannelEqWriteHpf;
  bands: ChannelEqWriteBand[];
}

/** A complete write: on switch and HPF always set. */
type FullChannelEqWrite = Required<Pick<ChannelEqWrite, 'on'>> & { hpf: ChannelEqWriteHpf; bands: ChannelEqWriteBand[] };

export type Validated<T> = { ok: true; request: T } | { ok: false; error: string };

function pad(n: number): string {
  return String(n).padStart(CHANNEL_PAD, '0');
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

function inRange(v: unknown, min: number, max: number): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= min - EPSILON && v <= max + EPSILON;
}

function isChannel(v: unknown): v is number {
  return Number.isInteger(v) && (v as number) >= 1 && (v as number) <= CONSOLE_INPUT_CHANNELS;
}

function isHpfSlope(v: unknown): v is ConsoleHpfSlope {
  return typeof v === 'number' && Object.prototype.hasOwnProperty.call(HPF_SLOPE_ENUM, v);
}

export function writeGateError(
  settings: Partial<Pick<AppSettings, 'consoleNetworkConsentGranted' | 'vocalAutoEqConsoleWriteEnabled'>>
): string | null {
  if (settings.consoleNetworkConsentGranted !== true) return WRITE_NEEDS_CONSENT_ERROR;
  if (settings.vocalAutoEqConsoleWriteEnabled !== true) return WRITE_NEEDS_OPT_IN_ERROR;
  return null;
}

type IpCheck = (ip: unknown) => ip is string;

export function validateUndoRequest(raw: unknown, isValidIp: IpCheck): Validated<VocalEqUndoRequest> {
  if (!isRecord(raw)) return { ok: false, error: UNREADABLE_REQUEST_ERROR };
  if (!isValidIp(raw.ip)) return { ok: false, error: BAD_IP_ERROR };
  if (!isChannel(raw.channel)) return { ok: false, error: BAD_CHANNEL_ERROR };
  return { ok: true, request: { ip: raw.ip, channel: raw.channel } };
}

function bandError(raw: unknown, n: number): string | null {
  if (!isRecord(raw) || raw.type !== 'peq') {
    return `Band ${n} is not a bell (PEQ) band. Only the coach's bell bands can be applied; Learn the vocal again, then apply.`;
  }
  if (!inRange(raw.gainDb, VOCAL_EQ_GAIN_MIN_DB, VOCAL_EQ_GAIN_MAX_DB)) {
    return `Band ${n} gain must be −6 to +3 dB. Learn the vocal again, then apply.`;
  }
  if (!inRange(raw.q, VOCAL_EQ_Q_MIN, VOCAL_EQ_Q_MAX)) {
    return `Band ${n} must be Q 0.7 to 4. Learn the vocal again, then apply.`;
  }
  if (!inRange(raw.freqHz, VOCAL_EQ_FREQ_MIN_HZ, VOCAL_EQ_FREQ_MAX_HZ)) {
    return `Band ${n} must be 20 Hz to 20 kHz. Learn the vocal again, then apply.`;
  }
  return null;
}

export function validateApplyRequest(raw: unknown, isValidIp: IpCheck): Validated<VocalEqApplyRequest> {
  const target = validateUndoRequest(raw, isValidIp);
  if (!target.ok) return target;
  const r = raw as Record<string, unknown>;
  const hpf = r.hpf;
  if (!isRecord(hpf) || !inRange(hpf.freqHz, VOCAL_EQ_HPF_MIN_HZ, VOCAL_EQ_HPF_MAX_HZ) || !isHpfSlope(hpf.slope)) {
    return { ok: false, error: BAD_HPF_ERROR };
  }
  if (!Array.isArray(r.bands)) return { ok: false, error: BAD_BANDS_ERROR };
  if (r.bands.length > VOCAL_EQ_MAX_BANDS) return { ok: false, error: TOO_MANY_BANDS_ERROR };
  for (let i = 0; i < r.bands.length; i++) {
    const error = bandError(r.bands[i], i + 1);
    if (error) return { ok: false, error };
  }
  const bands = (r.bands as Record<string, number>[]).map((b) => ({
    type: 'peq' as const,
    freqHz: b.freqHz,
    gainDb: b.gainDb,
    q: b.q,
  }));
  return {
    ok: true,
    request: { ...target.request, hpf: { freqHz: hpf.freqHz, slope: hpf.slope }, bands },
  };
}

// ── Reading the channel ──────────────────────────────────────────────────────

/** /node paths for one channel's mute, HPF, EQ switch and four bands, in parse order. */
export function channelEqReadPaths(channel: number): string[] {
  const base = `/ch/${pad(channel)}`;
  return [
    `${base}/mix`,
    `${base}/preamp`,
    `${base}/eq`,
    ...Array.from({ length: VOCAL_EQ_MAX_BANDS }, (_, i) => `${base}/eq/${i + 1}`),
  ];
}

function isBandToken(token: string): token is ConsoleEqBandToken {
  return Object.prototype.hasOwnProperty.call(EQ_BAND_TYPE_ENUM, token);
}

/** The channel's snapshot from its /node lines, or an actionable error string. */
export function parseChannelEqSnapshot(channel: number, lines: readonly string[]): ChannelEqSnapshot | string {
  const unreadable = `Couldn't read channel ${channel}'s EQ from the console. Check the console is powered on and reachable, then try again.`;
  const paths = channelEqReadPaths(channel);
  if (lines.length !== paths.length) return unreadable;
  // Each line must be its own path AND parse on its own: a mix line the
  // parser skipped would otherwise leave the strip's default "on" and hide a
  // mute (the same per-line rule console-strip-detail.ts applies).
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith(`${paths[i]} `) || parseChannelStrips(lines[i]).length !== 1) return unreadable;
  }
  const strip = parseChannelStrips(lines.join('\n'))[0];
  const bands: ChannelEqWriteBand[] = [];
  for (const [i, b] of strip.eq.bands.entries()) {
    const freqHz = parseConsoleFreq(b.freq);
    if (!isBandToken(b.type) || freqHz === null) {
      return `Channel ${channel} band ${i + 1} reads "${b.type} ${b.freq}", which Sound Buddy does not recognise, so it will not change this EQ. Adjust it by hand.`;
    }
    bands.push({ type: b.type, freqHz, gainDb: b.gain, q: b.q });
  }
  const slope = strip.preamp.hpf.slope;
  if (!isHpfSlope(slope)) {
    return `Channel ${channel}'s high-pass slope reads ${slope} dB/oct, which Sound Buddy does not recognise, so it will not change this EQ. Adjust it by hand.`;
  }
  return {
    muted: !strip.on,
    eqOn: strip.eq.on,
    hpf: { on: strip.preamp.hpf.on, slope, freqHz: strip.preamp.hpf.freq },
    bands,
  };
}

// ── Planning the apply ───────────────────────────────────────────────────────

const CUT_NAMES: Partial<Record<ConsoleEqBandToken, string>> = { LCut: 'low cut', HCut: 'high cut' };

export function planVocalEqApply(
  snapshot: ChannelEqSnapshot,
  request: VocalEqApplyRequest
): { ok: true; eq: FullChannelEqWrite } | { ok: false; error: string } {
  const ch = request.channel;
  if (snapshot.muted) {
    return {
      ok: false,
      error: `Channel ${ch} is muted, so Sound Buddy will not change its EQ. Unmute it, let the vocalist sing, then press Apply again.`,
    };
  }
  const bands: ChannelEqWriteBand[] = [];
  for (const [i, current] of snapshot.bands.entries()) {
    const suggested = request.bands[i];
    const next: ChannelEqWriteBand = suggested
      ? { type: 'PEQ', freqHz: suggested.freqHz, gainDb: suggested.gainDb, q: suggested.q }
      : { type: 'PEQ', freqHz: current.freqHz, gainDb: 0, q: current.q };
    const cut = snapshot.eqOn ? CUT_NAMES[current.type] : undefined;
    if (cut) {
      return {
        ok: false,
        error: `Band ${i + 1} on channel ${ch} is a ${cut}. Sound Buddy only replaces bell and shelf bands, so it will not remove it. Set band ${i + 1} to PEQ on the console, or make these moves by hand.`,
      };
    }
    const currentGain = snapshot.eqOn ? current.gainDb : 0;
    const move = Math.abs(next.gainDb - currentGain);
    if (move > MAX_BAND_GAIN_CHANGE_DB + EPSILON) {
      return {
        ok: false,
        error: `Band ${i + 1} would move ${move.toFixed(GAIN_DECIMALS)} dB, more than the ${MAX_BAND_GAIN_CHANGE_DB} dB one Apply may change. Move it part of the way on the console, Learn again, then apply.`,
      };
    }
    bands.push(next);
  }
  return {
    ok: true,
    eq: { on: true, hpf: { on: true, freqHz: request.hpf.freqHz, slope: request.hpf.slope }, bands },
  };
}

// ── Readback ─────────────────────────────────────────────────────────────────

function offRatio(want: number, got: number, tolerance: number): boolean {
  return Math.abs(got - want) > Math.abs(want) * tolerance + EPSILON;
}

const onOff = (v: boolean) => (v ? 'on' : 'off');

/** Human-readable list of the parameters that did not land; empty when verified. */
export function readbackMismatches(expected: ChannelEqWrite, actual: ChannelEqSnapshot): string[] {
  const out: string[] = [];
  if (expected.on !== undefined && expected.on !== actual.eqOn) {
    out.push(`EQ on (wanted ${onOff(expected.on)}, console has ${onOff(actual.eqOn)})`);
  }
  const hpf = expected.hpf;
  if (hpf) {
    if (hpf.on !== actual.hpf.on) out.push(`high-pass on (wanted ${onOff(hpf.on)}, console has ${onOff(actual.hpf.on)})`);
    if (hpf.slope !== actual.hpf.slope) {
      out.push(`high-pass slope (wanted ${hpf.slope} dB/oct, console has ${actual.hpf.slope} dB/oct)`);
    }
    if (offRatio(hpf.freqHz, actual.hpf.freqHz, HPF_READBACK_TOLERANCE_RATIO)) {
      out.push(`high-pass frequency (wanted ${Math.round(hpf.freqHz)} Hz, console has ${Math.round(actual.hpf.freqHz)} Hz)`);
    }
  }
  expected.bands.forEach((want, i) => {
    const got = actual.bands[i];
    const n = i + 1;
    if (want.type !== got.type) out.push(`band ${n} type (wanted ${want.type}, console has ${got.type})`);
    if (offRatio(want.freqHz, got.freqHz, FREQ_READBACK_TOLERANCE_RATIO)) {
      out.push(`band ${n} frequency (wanted ${Math.round(want.freqHz)} Hz, console has ${Math.round(got.freqHz)} Hz)`);
    }
    if (Math.abs(want.gainDb - got.gainDb) > GAIN_READBACK_TOLERANCE_DB + EPSILON) {
      out.push(`band ${n} gain (wanted ${want.gainDb.toFixed(GAIN_DECIMALS)} dB, console has ${got.gainDb.toFixed(GAIN_DECIMALS)} dB)`);
    }
    if (offRatio(want.q, got.q, Q_READBACK_TOLERANCE_RATIO)) {
      out.push(`band ${n} Q (wanted ${want.q.toFixed(Q_DECIMALS)}, console has ${got.q.toFixed(Q_DECIMALS)})`);
    }
  });
  return out;
}

// ── The writer ───────────────────────────────────────────────────────────────

export interface ConsoleEqWriteDeps {
  /** One /node read; rejects when the console does not answer. */
  readLine(ip: string, path: string): Promise<string>;
  /** Sends the messages through encodeEqWriteMessage; rejects on any failure. */
  send(ip: string, messages: OscMessage[]): Promise<void>;
  sleep(ms: number): Promise<void>;
  log(message: string): void;
  isValidIp: IpCheck;
}

type WriteSettings = Partial<Pick<AppSettings, 'consoleNetworkConsentGranted' | 'vocalAutoEqConsoleWriteEnabled'>>;

export interface VocalEqConsoleWriter {
  apply(settings: WriteSettings, raw: unknown): Promise<VocalEqConsoleWriteResult>;
  undo(settings: WriteSettings, raw: unknown): Promise<VocalEqConsoleWriteResult>;
  hasSnapshot(ip: string, channel: number): boolean;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function createVocalEqConsoleWriter(deps: ConsoleEqWriteDeps): VocalEqConsoleWriter {
  const snapshots = new Map<string, ChannelEqSnapshot>();
  let busy = false;
  const keyOf = (ip: string, channel: number) => `${ip}#${channel}`;
  const undoAvailableFor = (raw: unknown): boolean =>
    isRecord(raw) && typeof raw.ip === 'string' && typeof raw.channel === 'number' && snapshots.has(keyOf(raw.ip, raw.channel));

  async function readSnapshot(ip: string, channel: number): Promise<ChannelEqSnapshot | string> {
    const lines: string[] = [];
    for (const path of channelEqReadPaths(channel)) lines.push(await deps.readLine(ip, path));
    return parseChannelEqSnapshot(channel, lines);
  }

  /** Sends, settles, reads back. Returns the mismatches, or throws a phase-tagged error. */
  async function writeAndVerify(ip: string, channel: number, eq: ChannelEqWrite): Promise<string[]> {
    await deps.send(ip, buildChannelEqWrite(channel, eq));
    await deps.sleep(READBACK_SETTLE_MS);
    let after: ChannelEqSnapshot | string;
    try {
      after = await readSnapshot(ip, channel);
    } catch (err) {
      throw new ReadbackError(errorText(err));
    }
    if (typeof after === 'string') throw new ReadbackError(after);
    return readbackMismatches(eq, after);
  }

  async function guarded(
    settings: WriteSettings,
    raw: unknown,
    run: () => Promise<VocalEqConsoleWriteResult>
  ): Promise<VocalEqConsoleWriteResult> {
    const gate = writeGateError(settings);
    if (gate) return { success: false, error: gate, undoAvailable: undoAvailableFor(raw) };
    if (busy) return { success: false, error: WRITE_BUSY_ERROR, undoAvailable: undoAvailableFor(raw) };
    busy = true;
    try {
      return await run();
    } finally {
      busy = false;
    }
  }

  return {
    hasSnapshot: (ip, channel) => snapshots.has(keyOf(ip, channel)),

    apply: (settings, raw) =>
      guarded(settings, raw, async () => {
        const valid = validateApplyRequest(raw, deps.isValidIp);
        if (!valid.ok) return { success: false, error: valid.error, undoAvailable: undoAvailableFor(raw) };
        const { ip, channel } = valid.request;
        const key = keyOf(ip, channel);
        let before: ChannelEqSnapshot | string;
        try {
          before = await readSnapshot(ip, channel);
        } catch (err) {
          deps.log(`console-eq-write: pre-apply read of channel ${channel} at ${ip} failed: ${errorText(err)}`);
          before = parseChannelEqSnapshot(channel, []);
        }
        if (typeof before === 'string') return { success: false, error: before, undoAvailable: snapshots.has(key) };
        const plan = planVocalEqApply(before, valid.request);
        if (!plan.ok) return { success: false, error: plan.error, undoAvailable: snapshots.has(key) };
        // The first reading wins: a second Apply must not make "undo" mean
        // "back to the first Apply".
        if (!snapshots.has(key)) snapshots.set(key, before);
        deps.log(`console-eq-write: applying vocal EQ to channel ${channel} at ${ip}`);
        try {
          const mismatches = await writeAndVerify(ip, channel, plan.eq);
          return { success: true, mismatches, undoAvailable: true };
        } catch (err) {
          const error =
            err instanceof ReadbackError
              ? `Sound Buddy sent the EQ to channel ${channel} but could not read it back (${err.message}). Check the channel on the console; press Undo on console to put back what it had.`
              : `Sending the EQ to channel ${channel} failed (${errorText(err)}). Some settings may have changed: check the console is reachable, then press Undo on console.`;
          deps.log(`console-eq-write: ${error}`);
          return { success: false, error, undoAvailable: true };
        }
      }),

    undo: (settings, raw) =>
      guarded(settings, raw, async () => {
        const valid = validateUndoRequest(raw, deps.isValidIp);
        if (!valid.ok) return { success: false, error: valid.error, undoAvailable: undoAvailableFor(raw) };
        const { ip, channel } = valid.request;
        const key = keyOf(ip, channel);
        const snapshot = snapshots.get(key);
        if (!snapshot) {
          return {
            success: false,
            error: `Nothing to undo on channel ${channel}: Sound Buddy has not applied an EQ to it on this console since it started.`,
            undoAvailable: false,
          };
        }
        deps.log(`console-eq-write: restoring channel ${channel} at ${ip} to its pre-apply EQ`);
        try {
          const mismatches = await writeAndVerify(ip, channel, {
            on: snapshot.eqOn,
            hpf: snapshot.hpf,
            bands: snapshot.bands,
          });
          if (mismatches.length === 0) snapshots.delete(key);
          return { success: true, mismatches, undoAvailable: snapshots.has(key) };
        } catch (err) {
          const error = `Putting channel ${channel}'s EQ back did not finish (${errorText(err)}). Check the console is reachable, then try Undo again.`;
          deps.log(`console-eq-write: ${error}`);
          return { success: false, error, undoAvailable: true };
        }
      }),
  };
}

class ReadbackError extends Error {}

// ── The UDP send ─────────────────────────────────────────────────────────────

/** The dgram.Socket subset the write path uses (send with a completion callback). */
export interface EqWriteSocket {
  bind(callback: () => void): void;
  send(msg: Uint8Array, port: number, address: string, callback: (err: Error | null) => void): void;
  on(event: 'error', listener: (err: Error) => void): void;
  close(): void;
}

/**
 * Encodes EVERY message through encodeEqWriteMessage before opening a socket
 * (one refusal sends nothing), then sends them in order, each after the
 * previous one's completion callback, and closes the socket.
 */
export async function sendEqWriteMessages(
  deps: { createSocket: () => EqWriteSocket; log: (message: string) => void },
  ip: string,
  messages: readonly OscMessage[]
): Promise<void> {
  const packets = messages.map((m) => encodeEqWriteMessage(m));
  const socket = deps.createSocket();
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (err: Error | null) => {
      if (settled) return;
      settled = true;
      socket.close();
      if (err) reject(err);
      else resolve();
    };
    socket.on('error', (err) => finish(err));
    const sendFrom = (i: number) => {
      if (i === packets.length) return finish(null);
      socket.send(packets[i], CONSOLE_OSC_PORT, ip, (err) => (err ? finish(err) : sendFrom(i + 1)));
    };
    socket.bind(() => sendFrom(0));
  });
  deps.log(`console-eq-write: sent ${packets.length} EQ messages to ${ip}`);
}
