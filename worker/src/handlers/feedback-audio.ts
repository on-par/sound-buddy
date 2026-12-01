// Feedback audio HTTP handlers — thin wrappers over ../feedback-audio.ts.
//
//   POST   /api/feedback/upload-url  → presigned 10-minute R2 PUT (unauthenticated,
//                                      per-IP rate limited, audio/* only, ≤ 200 MB)
//   DELETE /api/feedback/audio?key=  → admin delete by key (FEEDBACK_ADMIN_TOKEN)
//
// SECURITY (normative): never log presigned URLs, tokens, or R2 secret values.
// Log outcomes and var NAMES only.

import { json } from "../http";
import { sha256Hex } from "../license-sign";
import {
  checkFeedbackAudio,
  createFeedbackUploadUrl,
  isFeedbackAudioKey,
  resolveR2Config,
  validateUploadUrlRequest,
  type FeedbackAudioDeps,
} from "../feedback-audio";
import type { Env } from "../index";

const MAX_BODY_BYTES = 4 * 1024; // {filename, contentType, contentLength} is tiny
const FEEDBACK_UPLOAD_RATE_LIMIT_WINDOW_SECONDS = 60;
// A little looser than the 1-per-minute feedback bucket so a failed upload can
// be retried, but still far below the shared 30-per-minute ingest bucket.
export const FEEDBACK_UPLOAD_RATE_LIMIT_MAX_REQUESTS = 3;
const BEARER_PREFIX = "Bearer ";
const NO_STORE = { "cache-control": "no-store" };

/** Best-effort per-IP limit in EVENTS_KV, same shape and caveat as ingest's
 * `withinRateLimit` (KV has no atomic CAS; not a security boundary). */
async function withinUploadRateLimit(env: Env, ip: string): Promise<boolean> {
  const key = `rl:feedback-upload:${ip}`;
  const current = await env.EVENTS_KV.get(key);
  const count = current ? Number.parseInt(current, 10) : 0;
  if (count >= FEEDBACK_UPLOAD_RATE_LIMIT_MAX_REQUESTS) return false;
  await env.EVENTS_KV.put(key, String(count + 1), {
    expirationTtl: FEEDBACK_UPLOAD_RATE_LIMIT_WINDOW_SECONDS,
  });
  return true;
}

/**
 * Handle `POST /api/feedback/upload-url`. The client then PUTs the clip
 * straight to R2 with the returned headers and passes `key` back as the
 * feedback event's `audioKey`. The Worker never handles audio bytes.
 */
export async function handleFeedbackUploadUrl(
  request: Request,
  env: Env,
  _ctx: ExecutionContext,
  deps: FeedbackAudioDeps = {},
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
  if (!(await withinUploadRateLimit(env, ip))) {
    return json({ error: "rate_limited" }, 429);
  }

  const validated = validateUploadUrlRequest(parsed);
  if (!validated.ok) {
    return json(
      { error: validated.error, ...(validated.field ? { field: validated.field } : {}) },
      validated.status,
    );
  }

  const resolved = resolveR2Config(env);
  if (!resolved.ok || !env.FEEDBACK_AUDIO) {
    const missing = [
      ...(resolved.ok ? [] : resolved.missing),
      ...(env.FEEDBACK_AUDIO ? [] : ["FEEDBACK_AUDIO (R2 binding)"]),
    ];
    console.error("feedback upload-url: audio uploads not configured", { missing });
    return json({ error: "audio_upload_unavailable" }, 503);
  }

  const upload = await createFeedbackUploadUrl(resolved.config, validated, deps);
  console.log("feedback upload-url issued");
  return json(upload, 200, NO_STORE);
}

/**
 * Shared-secret check for the feedback admin endpoint — same pattern as the
 * waitlist admin's `isAdminAuthorized` (SHA-256 digests compared, never the
 * raw token), with its own FEEDBACK_ADMIN_TOKEN. Unset token → always false.
 */
export async function isFeedbackAdminAuthorized(request: Request, env: Env): Promise<boolean> {
  if (!env.FEEDBACK_ADMIN_TOKEN) {
    console.error(
      "feedback admin: FEEDBACK_ADMIN_TOKEN not configured — set it with `wrangler secret put FEEDBACK_ADMIN_TOKEN`",
    );
    return false;
  }
  const header = request.headers.get("Authorization");
  if (!header || !header.startsWith(BEARER_PREFIX)) return false;
  const presented = header.slice(BEARER_PREFIX.length);
  return (await sha256Hex(presented)) === (await sha256Hex(env.FEEDBACK_ADMIN_TOKEN));
}

/** Handle `DELETE /api/feedback/audio?key=feedback/<uuid>/<name>` — for a
 * user's deletion request before the 30-day lifecycle rule would fire. */
export async function handleDeleteFeedbackAudio(
  request: Request,
  env: Env,
  _ctx: ExecutionContext,
): Promise<Response> {
  if (!(await isFeedbackAdminAuthorized(request, env))) {
    return json({ error: "unauthorized" }, 401);
  }

  const key = new URL(request.url).searchParams.get("key");
  if (!isFeedbackAudioKey(key)) {
    return json({ error: "invalid_field", field: "key" }, 400);
  }

  const status = await checkFeedbackAudio(env, key);
  if (status === "unavailable") {
    return json({ error: "audio_storage_unavailable" }, 503);
  }
  if (status === "missing") {
    return json({ error: "not_found" }, 404);
  }

  // checkFeedbackAudio returned "present", so the binding exists.
  await (env.FEEDBACK_AUDIO as R2Bucket).delete(key);
  console.log("feedback audio deleted by admin");
  return json({ status: "deleted" });
}
