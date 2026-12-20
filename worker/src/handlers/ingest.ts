// `POST /api/ingest` handler (#475) — receiving side for feedback, crash, and
// telemetry events the desktop app submits for launch learning and support
// (epic:feedback). No app client wiring lands in this issue.
//
// SECURITY (normative): never log event bodies, messages, stacks, or KV
// values. Log outcomes only.

import { json } from "../http";
import type { Env } from "../index";
import { createFeedbackIssue, isFeedbackGitHubIssuesEnabled } from "../github-issues";
import { createLinearFeedbackIssue } from "../linear";
import { sendFeedbackReceipt } from "../feedback-receipt";
import { buildFeedbackAudioBodyText, checkFeedbackAudio, isFeedbackAudioKey } from "../feedback-audio";
import { TELEMETRY_EVENT_PROPS, validateUsageProps } from "../usage-signals";

const MAX_BODY_BYTES = 32 * 1024; // bound attacker-supplied body before JSON.parse
const RATE_LIMIT_WINDOW_SECONDS = 60;
const RATE_LIMIT_MAX_REQUESTS = 30; // per client IP per window
// #930/ADR-0164: feedback files a ticket (and can email a receipt), so it needs
// a stricter gate than the shared bucket. Its own key namespace keeps
// crash/telemetry unaffected.
const FEEDBACK_RATE_LIMIT_WINDOW_SECONDS = 60;
const FEEDBACK_RATE_LIMIT_MAX_REQUESTS = 1; // per client IP per window
const FEEDBACK_UNAVAILABLE_RETRY_AFTER_SECONDS = 60; // Retry-After on the 503 feedback_unavailable response
const MIN_FEEDBACK_MESSAGE_LENGTH = 10; // trimmed; rejects empty/whitespace/garbage
const EVENT_TTL_SECONDS = 90 * 24 * 60 * 60; // events self-expire from KV after 90 days
const MAX_MESSAGE_LENGTH = 4000; // feedback.message
const MAX_DIAGNOSTIC_LOG_LENGTH = 8192; // #931: opt-in log tail; app caps at 8000 post-redaction
const MAX_CRASH_MESSAGE_LENGTH = 2000; // crash.message
const MAX_STACK_LENGTH = 8000; // crash.stack
const MAX_SHORT_FIELD_LENGTH = 32; // appVersion, osVersion
const MAX_TELEMETRY_PROPS = 20;
const MAX_PROP_VALUE_LENGTH = 256;
const TELEMETRY_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
// #473: crash.recentEvents — a bounded ring buffer of recent safe app event
// names (never free text), same shape as telemetry.name.
const MAX_RECENT_EVENTS = 20;

// #474 + v0.9.18: the documented allowlist of desktop-app usage events and,
// per event, the exact props each may carry — owned by ../usage-signals.ts and
// kept field-for-field in sync with app/electron/telemetry.ts (drift-tested).
// A name can pass TELEMETRY_NAME_PATTERN and still be rejected here — the
// pattern only bounds shape, this allowlist bounds meaning.
const TELEMETRY_EVENT_NAMES = new Set(Object.keys(TELEMETRY_EVENT_PROPS));
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const COARSE_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:00:00Z$/;

// #472: feedback.category/contactEmail/platform — additive, backwards-compatible
// fields. contactEmail is a deliberate reply channel the user typed into a
// dedicated field, so it is validated (not deny-listed like `email`/`userEmail`).
const FEEDBACK_CATEGORIES = new Set(["bug", "idea", "question", "other"]);
const MAX_CONTACT_EMAIL_LENGTH = 254;
const CONTACT_EMAIL_PATTERN = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

export type IngestEventType = "feedback" | "crash" | "telemetry";

export type FeedbackCategory = "bug" | "idea" | "question" | "other";

export interface FeedbackEvent {
  type: "feedback";
  appVersion: string;
  osVersion?: string;
  message: string;
  category?: FeedbackCategory;
  contactEmail?: string;
  platform?: string;
  /** #931: opt-in, redacted, bounded tail of the local log file. */
  diagnosticLog?: string;
  /** R2 key `feedback/<uuid>/<name>` of a clip uploaded via
   * `POST /api/feedback/upload-url`. Must exist in FEEDBACK_AUDIO. */
  audioKey?: string;
}

export interface CrashEvent {
  type: "crash";
  appVersion: string;
  osVersion?: string;
  message: string;
  stack?: string;
  processType?: "main" | "renderer";
  /** e.g. "darwin-arm64" — same semantics as feedback.platform. */
  platform?: string;
  /** Current screen identifier, e.g. "screen.live". */
  route?: string;
  /** Recent safe app event names, oldest→newest, ≤ MAX_RECENT_EVENTS. */
  recentEvents?: string[];
}

export interface TelemetryEvent {
  type: "telemetry";
  appVersion: string;
  osVersion?: string;
  name: string;
  platform: string;
  installId: string;
  sessionId: string;
  occurredAt: string;
  value?: number;
  /** Allowlisted per event (../usage-signals.ts): closed enums and booleans only. */
  props?: Record<string, string | boolean>;
}

export type IngestEvent = FeedbackEvent | CrashEvent | TelemetryEvent;

/** Stored post-redaction, alongside a server-assigned receipt timestamp. */
export interface StoredIngestEvent {
  receivedAt: string;
  event: IngestEvent;
}

/** Keys that must never be accepted anywhere in the body (or `props`), even
 * when they'd otherwise pass an allowlist — checked before the allowlist so
 * the error is stable and specific. */
const SENSITIVE_FIELD_NAMES = new Set([
  "email",
  "userEmail",
  "ip",
  "ipAddress",
  "userId",
  "user",
  "username",
  "hostname",
  "licenseKey",
  "key",
  "path",
  "filePath",
]);

const ALLOWED_FIELDS: Record<IngestEventType, ReadonlySet<string>> = {
  feedback: new Set([
    "type",
    "appVersion",
    "osVersion",
    "message",
    "category",
    "contactEmail",
    "platform",
    "diagnosticLog",
    "audioKey",
  ]),
  crash: new Set([
    "type",
    "appVersion",
    "osVersion",
    "message",
    "stack",
    "processType",
    "platform",
    "route",
    "recentEvents",
  ]),
  telemetry: new Set([
    "type",
    "appVersion",
    "osVersion",
    "name",
    "platform",
    "installId",
    "sessionId",
    "occurredAt",
    "value",
    "props",
  ]),
};

type ValidationResult =
  | { ok: true; event: IngestEvent }
  | { ok: false; error: string; field?: string; status: number };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function findSensitiveField(body: Record<string, unknown>): string | undefined {
  for (const key of Object.keys(body)) {
    if (SENSITIVE_FIELD_NAMES.has(key)) return key;
  }
  if (isPlainObject(body.props)) {
    for (const key of Object.keys(body.props)) {
      if (SENSITIVE_FIELD_NAMES.has(key)) return key;
    }
  }
  return undefined;
}

function isShortField(value: unknown, required: boolean): boolean {
  if (value === undefined) return !required;
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_SHORT_FIELD_LENGTH &&
    !/\s/.test(value)
  );
}

function validateAppVersionAndOsVersion(
  body: Record<string, unknown>,
): { field: string } | undefined {
  if (!isShortField(body.appVersion, true)) return { field: "appVersion" };
  if (body.osVersion !== undefined && !isShortField(body.osVersion, false)) {
    return { field: "osVersion" };
  }
  return undefined;
}

function validateProps(props: unknown): boolean {
  if (props === undefined) return true;
  if (!isPlainObject(props)) return false;
  const entries = Object.entries(props);
  if (entries.length > MAX_TELEMETRY_PROPS) return false;
  for (const [key, value] of entries) {
    if (!TELEMETRY_NAME_PATTERN.test(key)) return false;
    if (typeof value === "string") {
      if (value.length > MAX_PROP_VALUE_LENGTH) return false;
    } else if (typeof value === "number") {
      if (!Number.isFinite(value)) return false;
    } else if (typeof value !== "boolean") {
      return false;
    }
  }
  return true;
}

/**
 * Explicit hand-rolled validation of an ingest event body: sensitive-field
 * deny list first (stable, specific error), then event type, then a per-type
 * key allowlist, then field-level rules. On success the event is rebuilt
 * field-by-field from the allowlist — the raw body is never spread into the
 * stored event.
 */
export function validateIngestEvent(body: unknown): ValidationResult {
  if (!isPlainObject(body)) {
    return { ok: false, error: "invalid_event", status: 400 };
  }

  const sensitiveField = findSensitiveField(body);
  if (sensitiveField) {
    return { ok: false, error: "sensitive_field", field: sensitiveField, status: 400 };
  }

  const type = body.type;
  if (type !== "feedback" && type !== "crash" && type !== "telemetry") {
    return { ok: false, error: "unknown_event_type", status: 400 };
  }

  const allowedKeys = ALLOWED_FIELDS[type];
  for (const key of Object.keys(body)) {
    if (!allowedKeys.has(key)) {
      return { ok: false, error: "unknown_field", field: key, status: 400 };
    }
  }

  const versionError = validateAppVersionAndOsVersion(body);
  if (versionError) {
    return { ok: false, error: "invalid_field", field: versionError.field, status: 400 };
  }
  const appVersion = body.appVersion as string;
  const osVersion = body.osVersion as string | undefined;

  if (type === "feedback") {
    const message = body.message;
    if (
      typeof message !== "string" ||
      message.trim().length < MIN_FEEDBACK_MESSAGE_LENGTH ||
      message.length > MAX_MESSAGE_LENGTH
    ) {
      return { ok: false, error: "invalid_field", field: "message", status: 400 };
    }
    const category = body.category;
    if (category !== undefined && !FEEDBACK_CATEGORIES.has(category as string)) {
      return { ok: false, error: "invalid_field", field: "category", status: 400 };
    }
    const contactEmail = body.contactEmail;
    if (
      contactEmail !== undefined &&
      (typeof contactEmail !== "string" ||
        contactEmail.length > MAX_CONTACT_EMAIL_LENGTH ||
        !CONTACT_EMAIL_PATTERN.test(contactEmail))
    ) {
      return { ok: false, error: "invalid_field", field: "contactEmail", status: 400 };
    }
    const platform = body.platform;
    if (platform !== undefined && !isShortField(platform, false)) {
      return { ok: false, error: "invalid_field", field: "platform", status: 400 };
    }
    const diagnosticLog = body.diagnosticLog;
    if (
      diagnosticLog !== undefined &&
      (typeof diagnosticLog !== "string" || diagnosticLog.length > MAX_DIAGNOSTIC_LOG_LENGTH)
    ) {
      return { ok: false, error: "invalid_field", field: "diagnosticLog", status: 400 };
    }
    const audioKey = body.audioKey;
    if (audioKey !== undefined && !isFeedbackAudioKey(audioKey)) {
      return { ok: false, error: "invalid_field", field: "audioKey", status: 400 };
    }
    return {
      ok: true,
      event: {
        type,
        appVersion,
        ...(osVersion ? { osVersion } : {}),
        message,
        ...(category !== undefined ? { category: category as FeedbackCategory } : {}),
        ...(contactEmail !== undefined ? { contactEmail: contactEmail as string } : {}),
        ...(platform !== undefined ? { platform: platform as string } : {}),
        ...(diagnosticLog !== undefined ? { diagnosticLog: diagnosticLog as string } : {}),
        ...(audioKey !== undefined ? { audioKey } : {}),
      },
    };
  }

  if (type === "crash") {
    const message = body.message;
    if (
      typeof message !== "string" ||
      !message ||
      message.length > MAX_CRASH_MESSAGE_LENGTH
    ) {
      return { ok: false, error: "invalid_field", field: "message", status: 400 };
    }
    const stack = body.stack;
    if (stack !== undefined && (typeof stack !== "string" || stack.length > MAX_STACK_LENGTH)) {
      return { ok: false, error: "invalid_field", field: "stack", status: 400 };
    }
    const processType = body.processType;
    if (
      processType !== undefined &&
      processType !== "main" &&
      processType !== "renderer"
    ) {
      return { ok: false, error: "invalid_field", field: "processType", status: 400 };
    }
    const platform = body.platform;
    if (platform !== undefined && !isShortField(platform, false)) {
      return { ok: false, error: "invalid_field", field: "platform", status: 400 };
    }
    const route = body.route;
    if (route !== undefined && (typeof route !== "string" || !TELEMETRY_NAME_PATTERN.test(route))) {
      return { ok: false, error: "invalid_field", field: "route", status: 400 };
    }
    const recentEvents = body.recentEvents;
    if (
      recentEvents !== undefined &&
      (!Array.isArray(recentEvents) ||
        recentEvents.length > MAX_RECENT_EVENTS ||
        !recentEvents.every((e) => typeof e === "string" && TELEMETRY_NAME_PATTERN.test(e)))
    ) {
      return { ok: false, error: "invalid_field", field: "recentEvents", status: 400 };
    }
    return {
      ok: true,
      event: {
        type,
        appVersion,
        ...(osVersion ? { osVersion } : {}),
        message,
        ...(stack !== undefined ? { stack: stack as string } : {}),
        ...(processType !== undefined ? { processType: processType as "main" | "renderer" } : {}),
        ...(platform !== undefined ? { platform: platform as string } : {}),
        ...(route !== undefined ? { route: route as string } : {}),
        ...(recentEvents !== undefined ? { recentEvents: recentEvents as string[] } : {}),
      },
    };
  }

  // type === "telemetry"
  const name = body.name;
  if (typeof name !== "string" || !TELEMETRY_NAME_PATTERN.test(name)) {
    return { ok: false, error: "invalid_field", field: "name", status: 400 };
  }
  if (!TELEMETRY_EVENT_NAMES.has(name)) {
    return { ok: false, error: "unknown_event_name", field: "name", status: 400 };
  }
  const platform = body.platform;
  if (!isShortField(platform, true)) {
    return { ok: false, error: "invalid_field", field: "platform", status: 400 };
  }
  const installId = body.installId;
  if (typeof installId !== "string" || !UUID_PATTERN.test(installId)) {
    return { ok: false, error: "invalid_field", field: "installId", status: 400 };
  }
  const sessionId = body.sessionId;
  if (typeof sessionId !== "string" || !UUID_PATTERN.test(sessionId)) {
    return { ok: false, error: "invalid_field", field: "sessionId", status: 400 };
  }
  const occurredAt = body.occurredAt;
  if (typeof occurredAt !== "string" || !COARSE_TIMESTAMP_PATTERN.test(occurredAt)) {
    return { ok: false, error: "invalid_field", field: "occurredAt", status: 400 };
  }
  const value = body.value;
  if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value))) {
    return { ok: false, error: "invalid_field", field: "value", status: 400 };
  }
  if (!validateProps(body.props)) {
    return { ok: false, error: "invalid_field", field: "props", status: 400 };
  }
  // Shape passed; now the per-event allowlist — unknown prop keys and
  // missing/out-of-enum values are rejected, never stored.
  const usageProps = validateUsageProps(name, body.props);
  if (!usageProps.ok) {
    return { ok: false, error: usageProps.error, field: usageProps.field, status: 400 };
  }
  return {
    ok: true,
    event: {
      type,
      appVersion,
      ...(osVersion ? { osVersion } : {}),
      name,
      platform: platform as string,
      installId,
      sessionId,
      occurredAt,
      ...(value !== undefined ? { value: value as number } : {}),
      ...(usageProps.props !== undefined ? { props: usageProps.props } : {}),
    },
  };
}

/** Redact PII from free-text: email addresses, signed license strings, macOS
 * home paths — in that order. */
export function redactText(input: string): string {
  return input
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[redacted-email]")
    .replace(/SB1\.[A-Za-z0-9_\-.]+/g, "[redacted-license]")
    .replace(/\/Users\/[^/\s]+/g, "/Users/[redacted]");
}

/** Returns a copy of `event` with `redactText` applied to `message`, `stack`,
 * and `diagnosticLog`. Telemetry passes through unchanged: its props are
 * closed enums and booleans (../usage-signals.ts), so there is no free text
 * to redact. */
export function redactIngestEvent(event: IngestEvent): IngestEvent {
  if (event.type === "feedback") {
    // contactEmail is a deliberately consented reply channel the user typed
    // into a dedicated field — it is NOT unintended PII like a stray email
    // caught inside free-text `message`, so it is passed through un-redacted
    // (into the private Linear ticket only — ADR-0164 keeps it out of KV),
    // unlike the deny-listed `email`/`userEmail` keys, which are rejected.
    return {
      ...event,
      message: redactText(event.message),
      ...(event.diagnosticLog !== undefined
        ? { diagnosticLog: redactText(event.diagnosticLog) }
        : {}),
    };
  }
  if (event.type === "crash") {
    return {
      ...event,
      message: redactText(event.message),
      ...(event.stack !== undefined ? { stack: redactText(event.stack) } : {}),
    };
  }
  return event;
}

/** Compact copy of a telemetry event's funnel-relevant fields, stored as the
 * KV key's metadata so the usage rollup (usage-funnel.ts) reads `list()` pages
 * only and never needs a per-event `get`. Holds nothing the stored event
 * doesn't already hold. */
export interface UsageEventMetadata {
  /** Event name. */
  n: string;
  /** Anonymous install id. */
  i: string;
  /** Client hour (`occurredAt`). */
  t: string;
  /** Allowlisted props, when the event carries any. */
  p?: Record<string, string | boolean>;
}

export function usageEventMetadata(event: TelemetryEvent): UsageEventMetadata {
  return {
    n: event.name,
    i: event.installId,
    t: event.occurredAt,
    ...(event.props !== undefined ? { p: event.props } : {}),
  };
}

/** Injectable seams so tests never depend on the wall clock or crypto RNG. */
export interface IngestDeps {
  now?: () => Date;
  randomId?: () => string;
  /** Injected into the Linear, Resend, and GitHub calls so tests never hit the network. */
  fetch?: typeof fetch;
}

/** Resolves `true` when the request is within the per-client-IP rate limit.
 * Best-effort (KV has no atomic CAS), not a security boundary — mirrors
 * `withinRateLimit` in license-refresh.ts. */
async function withinRateLimit(env: Env, ip: string): Promise<boolean> {
  const key = `rl:ingest:${ip}`;
  const current = await env.EVENTS_KV.get(key);
  const count = current ? Number.parseInt(current, 10) : 0;
  if (count >= RATE_LIMIT_MAX_REQUESTS) return false;
  await env.EVENTS_KV.put(key, String(count + 1), {
    expirationTtl: RATE_LIMIT_WINDOW_SECONDS,
  });
  return true;
}

/** Feedback-only bucket, stricter than the shared one because feedback files
 * a ticket and can send a receipt email. Same best-effort caveat as
 * `withinRateLimit`. */
async function withinFeedbackRateLimit(env: Env, ip: string): Promise<boolean> {
  const key = `rl:ingest:feedback:${ip}`;
  const current = await env.EVENTS_KV.get(key);
  const count = current ? Number.parseInt(current, 10) : 0;
  if (count >= FEEDBACK_RATE_LIMIT_MAX_REQUESTS) return false;
  await env.EVENTS_KV.put(key, String(count + 1), {
    expirationTtl: FEEDBACK_RATE_LIMIT_WINDOW_SECONDS,
  });
  return true;
}

/** ADR-0164: the reply address lives only in the private Linear ticket, so the
 * KV fallback copy of a feedback event is rebuilt without it. */
function withoutContactEmail(event: FeedbackEvent): FeedbackEvent {
  const { type, appVersion, osVersion, message, category, platform, diagnosticLog } = event;
  return {
    type,
    appVersion,
    ...(osVersion !== undefined ? { osVersion } : {}),
    message,
    ...(category !== undefined ? { category } : {}),
    ...(platform !== undefined ? { platform } : {}),
    ...(diagnosticLog !== undefined ? { diagnosticLog } : {}),
  };
}

/**
 * Handle `POST /api/ingest`: bound + parse the body, rate-limit per client
 * IP, validate against a per-type schema, redact PII, then route: feedback
 * files a private Linear ticket (ADR-0164) and returns its id/identifier;
 * feedback no destination accepted keeps a KV copy without its contactEmail
 * and returns 503 `feedback_unavailable` so the app can retry; crash and
 * telemetry are stored in `EVENTS_KV` with a bounded TTL. No auth — the app is an
 * unauthenticated client; bounds are body size + rate limit + strict schemas.
 */
export async function handleIngestEvent(
  request: Request,
  env: Env,
  _ctx: ExecutionContext,
  deps: IngestDeps = {},
): Promise<Response> {
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) {
    return json({ error: "payload_too_large" }, 413);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return json({ error: "invalid_json" }, 400);
  }

  const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
  if (!(await withinRateLimit(env, ip))) {
    return json({ error: "rate_limited" }, 429);
  }

  const validated = validateIngestEvent(parsed);
  if (!validated.ok) {
    return json(
      { error: validated.error, ...(validated.field ? { field: validated.field } : {}) },
      validated.status,
    );
  }

  if (validated.event.type === "feedback" && !(await withinFeedbackRateLimit(env, ip))) {
    return json({ error: "rate_limited" }, 429);
  }

  const event = redactIngestEvent(validated.event);
  const receivedAt = (deps.now ?? (() => new Date()))().toISOString();
  const id = (deps.randomId ?? (() => crypto.randomUUID()))();

  // Feedback audio: the clip must already be in the private bucket. Checked
  // before any issue is filed so a bad key never produces a half-submission.
  if (event.type === "feedback" && event.audioKey !== undefined) {
    const audio = await checkFeedbackAudio(env, event.audioKey);
    if (audio === "missing") {
      return json({ error: "audio_not_found", field: "audioKey" }, 400);
    }
    if (audio === "unavailable") {
      return json({ error: "audio_storage_unavailable" }, 503);
    }
  }

  if (event.type === "feedback") {
    // ADR-0164: the private Linear ticket is the system of record. The public
    // GitHub issue is opt-in behind FEEDBACK_GITHUB_ISSUES_ENABLED (default off).
    // An audio clip's presigned link and key go only into the private ticket;
    // the public issue builder never reads audioKey.
    const extraLines =
      event.audioKey !== undefined
        ? [await buildFeedbackAudioBodyText(env, event.audioKey, { now: deps.now })]
        : undefined;
    const [ticket, githubIssue] = await Promise.all([
      createLinearFeedbackIssue(env, { event, receivedAt, extraLines }, { fetch: deps.fetch }),
      isFeedbackGitHubIssuesEnabled(env)
        ? createFeedbackIssue(env, { event, receivedAt }, { fetch: deps.fetch })
        : Promise.resolve({ ok: false }),
    ]);

    if (ticket.ok && event.contactEmail !== undefined) {
      // Best-effort; a failed receipt is logged inside and never fails the request.
      await sendFeedbackReceipt(
        env,
        { to: event.contactEmail, ticketIdentifier: ticket.identifier },
        { fetch: deps.fetch },
      );
    }

    if (ticket.ok || githubIssue.ok) {
      return json(
        {
          status: "accepted",
          id,
          ...(ticket.ok ? { ticket: { id: ticket.id, identifier: ticket.identifier } } : {}),
        },
        202,
      );
    }
    // No destination accepted it (the callees logged why). Keep a KV copy
    // without the reply address, then 503 so the app keeps the note and the
    // user can retry. A retry may leave a duplicate copy; that is fine.
    try {
      await storeIngestEvent(env, event, receivedAt, id);
    } catch (err) {
      // Error name only: the message could echo the stored value.
      console.warn("feedback KV fallback write failed", {
        id,
        error: err instanceof Error ? err.name : "unknown",
      });
    }
    console.error("feedback_unavailable: no destination accepted the event", { id });
    return json({ error: "feedback_unavailable" }, 503, {
      "Retry-After": String(FEEDBACK_UNAVAILABLE_RETRY_AFTER_SECONDS),
    });
  }

  await storeIngestEvent(env, event, receivedAt, id);
  return json({ status: "accepted", id }, 202);
}

/** Writes one event to `EVENTS_KV` with the bounded TTL. Feedback is stored
 * without its contactEmail (ADR-0164); telemetry carries funnel metadata. */
async function storeIngestEvent(
  env: Env,
  event: IngestEvent,
  receivedAt: string,
  id: string,
): Promise<void> {
  const storedEvent = event.type === "feedback" ? withoutContactEmail(event) : event;
  await env.EVENTS_KV.put(
    `ingest:${event.type}:${receivedAt}:${id}`,
    JSON.stringify({ receivedAt, event: storedEvent } satisfies StoredIngestEvent),
    {
      expirationTtl: EVENT_TTL_SECONDS,
      ...(event.type === "telemetry" ? { metadata: usageEventMetadata(event) } : {}),
    },
  );
}
