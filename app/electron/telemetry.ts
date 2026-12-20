// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Usage telemetry (#474; default-on since v0.9.18): unless the user turns off
// the `usageSignalEnabled` setting, records a documented allowlist of product
// events, batches them locally in the main process, and uploads them to the
// #475 ingestion endpoint. Modeled on crash-reporting.ts (#473) and
// feedback.ts (#472): the payload is built here from an explicit allowlist so
// a caller can neither add nor omit fields. When the setting is off, nothing
// is recorded, queued, or sent.
//
// The allowlist below IS the documentation required by the issue — every
// event name and the call site that fires it:
export const TELEMETRY_EVENTS = [
  'app_opened',        // main process, once per launch (app.whenReady)
  'analysis_started',  // analyze-file IPC handler entry
  'analysis_completed',// analyze-file success (not cancel, not error)
  'report_viewed',     // renderer: report card becomes visible
  'report_exported',   // save-report-image handler, after a successful save
  'browser_lite_used', // RESERVED for the website's Browser Lite (site/) — no desktop call site yet
  'feedback_sent',     // submit-feedback handler, after an ok result
  'coaching_shown',    // renderer: a live coaching card becomes the active suggestion
  'eq_change',         // renderer: "I tried this" on a tonal card (source coaching); main: a console EQ band gain changed (source manual)
  'eq_moved_toward_target', // renderer: the "I tried this" observation window ends with a usable before/after reading
  'license_activated', // activate-license handler, after a pasted key is saved (plan: tester | subscription | lifetime)
] as const;
export type TelemetryEventName = (typeof TELEMETRY_EVENTS)[number];

// v0.9.18: per-event prop allowlist — every prop is a closed enum or a
// boolean, never free text. Kept field-for-field in sync with the worker's
// TELEMETRY_EVENT_PROPS (worker/src/usage-signals.ts), pinned by
// usage-signal-schema-drift.test.ts.
export const USAGE_SIGNAL_BANDS = ['sub_bass', 'bass', 'low_mid', 'mid', 'high_mid', 'presence', 'brilliance'] as const;
export type UsageSignalBand = (typeof USAGE_SIGNAL_BANDS)[number];
export const COACHING_BANDS = [...USAGE_SIGNAL_BANDS, 'broadband'] as const;
export const COACHING_CATEGORIES = ['tonal', 'clipping'] as const;
export const EQ_CHANGE_SOURCES = ['coaching', 'manual'] as const;
/** TL-9: a tester activation is its own plan so it never counts as a sale. */
export const LICENSE_PLANS = ['tester', 'subscription', 'lifetime'] as const;

export type TelemetryPropRule = { kind: 'enum'; values: readonly string[] } | { kind: 'boolean' };
export type TelemetryProps = Record<string, string | boolean>;

const enumOf = (values: readonly string[]): TelemetryPropRule => ({ kind: 'enum', values });
const BOOLEAN_PROP: TelemetryPropRule = { kind: 'boolean' };

export const TELEMETRY_EVENT_PROPS: Readonly<Record<TelemetryEventName, Readonly<Record<string, TelemetryPropRule>>>> = {
  app_opened: {},
  analysis_started: {},
  analysis_completed: {},
  report_viewed: {},
  report_exported: {},
  browser_lite_used: {},
  feedback_sent: {},
  coaching_shown: { category: enumOf(COACHING_CATEGORIES), band: enumOf(COACHING_BANDS) },
  eq_change: { band: enumOf(USAGE_SIGNAL_BANDS), source: enumOf(EQ_CHANGE_SOURCES) },
  eq_moved_toward_target: { band: enumOf(USAGE_SIGNAL_BANDS), value: BOOLEAN_PROP },
  license_activated: { plan: enumOf(LICENSE_PLANS) },
};

// SECURITY (normative, mirrors ingest.ts/crash-reporting.ts/feedback.ts):
// never log payload contents (event names) — log outcomes only (status code
// or error class).

import { app } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { logWarn } from './logger';
import { getSettings } from './settings';
import { ingestUrl } from './feedback';

export const MAX_QUEUE = 20;
export const FLUSH_INTERVAL_MS = 30_000;
const SUBMIT_TIMEOUT_MS = 5000;
export const INSTALL_ID_FILENAME = 'telemetry-install-id.json';

const LOWERCASE_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function installIdPath(): string {
  return path.join(app.getPath('userData'), INSTALL_ID_FILENAME);
}

/** Anonymous, random, never derived from anything — generated once per
 * install and persisted to disk; regenerated if the file is missing,
 * unreadable, or holds anything other than a lowercase UUID. */
export function getOrCreateInstallId(): string {
  try {
    const raw = fs.readFileSync(installIdPath(), 'utf8');
    const parsed = JSON.parse(raw) as { installId?: unknown };
    if (typeof parsed.installId === 'string' && LOWERCASE_UUID_PATTERN.test(parsed.installId)) {
      return parsed.installId;
    }
  } catch {
    // Missing or unreadable — fall through to generating a fresh one.
  }
  const installId = randomUUID();
  fs.writeFileSync(installIdPath(), JSON.stringify({ installId }));
  return installId;
}

export function isApprovedTelemetryEvent(name: unknown): name is TelemetryEventName {
  return typeof name === 'string' && (TELEMETRY_EVENTS as readonly string[]).includes(name);
}

function propMatches(rule: TelemetryPropRule, value: unknown): value is string | boolean {
  if (rule.kind === 'boolean') return typeof value === 'boolean';
  return typeof value === 'string' && rule.values.includes(value);
}

/**
 * Pure: the client-side half of the prop allowlist. Builds a fresh props
 * object holding only `name`'s allowlisted keys — any other key a caller
 * passes is stripped. Returns `undefined` for an event that carries no props,
 * and `null` (drop the event) when a required prop is missing or not one of
 * its allowed values.
 */
export function sanitizeTelemetryProps(name: TelemetryEventName, props: unknown): TelemetryProps | undefined | null {
  const schema = TELEMETRY_EVENT_PROPS[name];
  const keys = Object.keys(schema);
  if (keys.length === 0) return undefined;
  if (typeof props !== 'object' || props === null || Array.isArray(props)) return null;
  const given = props as Record<string, unknown>;
  const clean: TelemetryProps = {};
  for (const key of keys) {
    const value = Object.prototype.hasOwnProperty.call(given, key) ? given[key] : undefined;
    if (!propMatches(schema[key], value)) return null;
    clean[key] = value;
  }
  return clean;
}

/**
 * Pure: whether this process may record usage signals at all, independent of
 * the user's setting. An explicit SOUND_BUDDY_DISABLE_USAGE_SIGNALS kill switch
 * always wins; an unpackaged build (dev, the e2e suite) only sends when
 * SOUND_BUDDY_INGEST_API_URL points it somewhere — so default-on never makes a
 * developer machine or a test run post to the production endpoint.
 */
export function usageSignalsAllowed(input: { isPackaged: boolean; env: NodeJS.ProcessEnv }): boolean {
  const kill = input.env.SOUND_BUDDY_DISABLE_USAGE_SIGNALS?.trim();
  if (kill) return false;
  if (input.isPackaged) return true;
  return !!input.env.SOUND_BUDDY_INGEST_API_URL?.trim();
}

/** Pure: hour-precision only, e.g. "2026-07-17T14:00:00Z". */
export function coarseTimestamp(now: Date): string {
  return now.toISOString().slice(0, 13) + ':00:00Z';
}

interface QueuedTelemetryEvent {
  name: TelemetryEventName;
  occurredAt: string;
  props?: TelemetryProps;
}

let queue: QueuedTelemetryEvent[] = [];
let flushTimer: ReturnType<typeof setTimeout> | undefined;
let sessionId: string | undefined;

function getOrCreateSessionId(): string {
  if (sessionId === undefined) sessionId = randomUUID();
  return sessionId;
}

export function resetTelemetryForTest(): void {
  queue = [];
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = undefined;
  sessionId = undefined;
}

/**
 * Record an approved event, gated on the `usageSignalEnabled` setting
 * (default on) and on usageSignalsAllowed. No-op unless the setting is on AND
 * `name` is in the documented allowlist — unknown names are silently dropped
 * here (the client-side half of "unknown event names fail validation"). Props
 * go through sanitizeTelemetryProps: unknown keys are stripped, and an event
 * whose required props are missing or invalid is dropped. Injected `now` per
 * the constitution's injected-side-effects rule.
 */
export function recordTelemetryEvent(
  name: unknown,
  opts: { now?: () => Date; props?: unknown } = {}
): void {
  if (!usageSignalsAllowed({ isPackaged: app.isPackaged, env: process.env })) return;
  if (!getSettings().usageSignalEnabled) return;
  if (!isApprovedTelemetryEvent(name)) return;
  const props = sanitizeTelemetryProps(name, opts.props);
  if (props === null) return;

  const now = opts.now ?? (() => new Date());
  queue.push({ name, occurredAt: coarseTimestamp(now()), ...(props ? { props } : {}) });
  if (queue.length > MAX_QUEUE) queue.shift();

  if (!flushTimer) {
    flushTimer = setTimeout(() => void flushTelemetry(), FLUSH_INTERVAL_MS);
    flushTimer.unref?.();
  }
}

/**
 * Drain the queue and POST one event per request to the ingestion endpoint.
 * Never throws; a non-ok response or fetch error logs the outcome only
 * (status code or error class — never the event name) and drops the event,
 * with no retry queue. Turning telemetry off before a flush runs empties the
 * queue and sends nothing.
 *
 * Kept field-for-field in sync with the worker's ALLOWED_FIELDS.telemetry
 * (worker/src/handlers/ingest.ts) and TELEMETRY_EVENT_PROPS
 * (worker/src/usage-signals.ts).
 */
export async function flushTelemetry(fetchFn: typeof fetch = fetch): Promise<{ sent: number }> {
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = undefined;

  const pending = queue;
  queue = [];

  if (!getSettings().usageSignalEnabled) return { sent: 0 };

  const installId = getOrCreateInstallId();
  const session = getOrCreateSessionId();
  let sent = 0;

  for (const item of pending) {
    const payload = {
      type: 'telemetry' as const,
      appVersion: app.getVersion(),
      osVersion: process.getSystemVersion(),
      platform: `${process.platform}-${process.arch}`,
      name: item.name,
      installId,
      sessionId: session,
      occurredAt: item.occurredAt,
      ...(item.props ? { props: item.props } : {}),
    };

    try {
      const res = await fetchFn(ingestUrl(), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(SUBMIT_TIMEOUT_MS),
      });

      if (!res.ok) {
        logWarn(`telemetry submit: server responded ${res.status}`);
        continue;
      }
      sent++;
    } catch (err) {
      logWarn(`telemetry submit failed: ${err instanceof Error ? err.constructor.name : String(err)}`);
    }
  }

  return { sent };
}

/**
 * Opt-out: empties the pending queue and best-effort deletes the install-id
 * file so turning it back on later starts with a fresh anonymous identity.
 */
export function clearTelemetryState(): void {
  queue = [];
  try {
    fs.unlinkSync(installIdPath());
  } catch {
    // Best-effort — nothing left to clean up if the file never existed.
  }
}
