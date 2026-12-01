// Feedback audio attachments in R2 — business logic for the upload URL, the
// audioKey shape/existence check, and the private download link that goes into
// a feedback ticket body. No HTTP handling here; see handlers/feedback-audio.ts.
//
// Privacy: audio only reaches R2 because the user chose to attach a clip to
// feedback. The bucket is never public. Every read goes through a short-lived
// presigned GET link, and a lifecycle rule deletes feedback/ after 30 days
// (worker/r2/feedback-audio-lifecycle.json).
//
// SECURITY (normative): never log R2 secret values, presigned URLs (they are
// bearer credentials until they expire), or object keys together with user
// content. Log outcomes only.

import type { Env } from "./index";
import { presignS3Url } from "./sigv4";

export const FEEDBACK_AUDIO_PREFIX = "feedback/";
export const UPLOAD_URL_TTL_SECONDS = 10 * 60;
export const MAX_FEEDBACK_AUDIO_BYTES = 200 * 1024 * 1024;
/** Lifetime of the download link put into a feedback ticket. Short on purpose:
 * the link is a bearer credential, and a triager can mint another. */
export const AUDIO_LINK_TTL_SECONDS = 24 * 60 * 60;

const R2_REGION = "auto"; // R2's S3 API ignores region but SigV4 needs one
const R2_HOST_SUFFIX = "r2.cloudflarestorage.com";
const MAX_FILENAME_INPUT_LENGTH = 255;
const MAX_SANITIZED_FILENAME_LENGTH = 100;
const MAX_EXTENSION_LENGTH = 10; // ".flac", ".aiff" … — longer is not an extension
const FALLBACK_FILENAME = "audio";
const AUDIO_CONTENT_TYPE_PATTERN = /^audio\/[a-z0-9][a-z0-9.+-]{0,63}$/;
const UUID_SEGMENT = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const FEEDBACK_AUDIO_KEY_PATTERN = new RegExp(
  `^feedback/${UUID_SEGMENT}/[A-Za-z0-9][A-Za-z0-9._-]{0,${MAX_SANITIZED_FILENAME_LENGTH - 1}}$`,
);
const UPLOAD_REQUEST_FIELDS = new Set(["filename", "contentType", "contentLength"]);

// --- Copy placeholders (Patrick must OK the wording; see report.md) ---------
// Text inserted into the private feedback ticket body next to the audio link.
export const FEEDBACK_AUDIO_SECTION_HEADING_PLACEHOLDER = "Audio clip";
export const FEEDBACK_AUDIO_LINK_LABEL_PLACEHOLDER = "Download audio (private link)";
export const FEEDBACK_AUDIO_LINK_EXPIRY_LABEL_PLACEHOLDER = "Link expires";
export const FEEDBACK_AUDIO_KEY_LABEL_PLACEHOLDER = "Storage key";
export const FEEDBACK_AUDIO_LINK_UNAVAILABLE_PLACEHOLDER =
  "Download link unavailable: set the R2 signing vars on the Worker, then mint a link for this key.";

/** The Env subset this module reads. All optional: unset means the feature is
 * off, and each entry point reports that instead of throwing. */
export type FeedbackAudioEnv = Partial<
  Pick<
    Env,
    | "FEEDBACK_AUDIO"
    | "R2_ACCOUNT_ID"
    | "R2_ACCESS_KEY_ID"
    | "R2_SECRET_ACCESS_KEY"
    | "R2_FEEDBACK_BUCKET"
  >
>;

export interface R2SigningConfig {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
}

export type R2ConfigResult = { ok: true; config: R2SigningConfig } | { ok: false; missing: string[] };

/** Read the four R2 S3-API vars. On failure, returns the missing var NAMES
 * (never values) so a log line can tell the operator what to set. */
export function resolveR2Config(env: FeedbackAudioEnv): R2ConfigResult {
  const entries = [
    ["R2_ACCOUNT_ID", env.R2_ACCOUNT_ID],
    ["R2_ACCESS_KEY_ID", env.R2_ACCESS_KEY_ID],
    ["R2_SECRET_ACCESS_KEY", env.R2_SECRET_ACCESS_KEY],
    ["R2_FEEDBACK_BUCKET", env.R2_FEEDBACK_BUCKET],
  ] as const;
  const missing = entries.filter(([, value]) => !value).map(([name]) => name);
  if (missing.length > 0) return { ok: false, missing };
  return {
    ok: true,
    config: {
      accountId: env.R2_ACCOUNT_ID as string,
      accessKeyId: env.R2_ACCESS_KEY_ID as string,
      secretAccessKey: env.R2_SECRET_ACCESS_KEY as string,
      bucket: env.R2_FEEDBACK_BUCKET as string,
    },
  };
}

/**
 * Reduce a client-supplied filename to a safe single key segment: drop any
 * directory part, strip accents and non-ASCII, collapse unsafe runs to `-`,
 * forbid a leading `.`/`-`, and cap the length while keeping the extension.
 */
export function sanitizeAudioFilename(name: string): string {
  const base = name.slice(Math.max(name.lastIndexOf("/"), name.lastIndexOf("\\")) + 1);
  let safe = base
    .normalize("NFKD")
    .replace(/[^\x20-\x7E]/g, "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[._-]+/, "");
  if (safe.length > MAX_SANITIZED_FILENAME_LENGTH) {
    const dot = safe.lastIndexOf(".");
    const ext = dot > 0 && safe.length - dot <= MAX_EXTENSION_LENGTH ? safe.slice(dot) : "";
    safe = safe.slice(0, MAX_SANITIZED_FILENAME_LENGTH - ext.length) + ext;
  }
  return safe.length > 0 ? safe : FALLBACK_FILENAME;
}

/** `feedback/<lowercase uuid>/<sanitized filename>` and nothing else. */
export function isFeedbackAudioKey(key: unknown): key is string {
  return typeof key === "string" && FEEDBACK_AUDIO_KEY_PATTERN.test(key);
}

export interface UploadUrlRequest {
  filename: string;
  contentType: string;
  contentLength: number;
}

export type UploadUrlValidation =
  | ({ ok: true } & UploadUrlRequest)
  | { ok: false; error: string; field?: string; status: number };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Hand-rolled validation in the style of `validateIngestEvent`: shape, key
 * allowlist, then per-field rules. Only `audio/*` types; at most 200 MB. */
export function validateUploadUrlRequest(body: unknown): UploadUrlValidation {
  if (!isPlainObject(body)) return { ok: false, error: "invalid_request", status: 400 };
  for (const key of Object.keys(body)) {
    if (!UPLOAD_REQUEST_FIELDS.has(key)) {
      return { ok: false, error: "unknown_field", field: key, status: 400 };
    }
  }

  const { filename, contentType, contentLength } = body;
  if (
    typeof filename !== "string" ||
    filename.length === 0 ||
    filename.length > MAX_FILENAME_INPUT_LENGTH
  ) {
    return { ok: false, error: "invalid_field", field: "filename", status: 400 };
  }

  const normalizedType = typeof contentType === "string" ? contentType.trim().toLowerCase() : "";
  if (!AUDIO_CONTENT_TYPE_PATTERN.test(normalizedType)) {
    return { ok: false, error: "unsupported_content_type", field: "contentType", status: 400 };
  }

  if (typeof contentLength !== "number" || !Number.isInteger(contentLength) || contentLength < 1) {
    return { ok: false, error: "invalid_field", field: "contentLength", status: 400 };
  }
  if (contentLength > MAX_FEEDBACK_AUDIO_BYTES) {
    return { ok: false, error: "payload_too_large", field: "contentLength", status: 413 };
  }

  return { ok: true, filename, contentType: normalizedType, contentLength };
}

/** Injectable seams so tests never depend on the wall clock or crypto RNG. */
export interface FeedbackAudioDeps {
  now?: () => Date;
  randomId?: () => string;
}

export interface FeedbackUploadUrl {
  key: string;
  uploadUrl: string;
  method: "PUT";
  /** Headers the client must send exactly; both are part of the signature. */
  headers: { "content-type": string; "content-length": string };
  expiresAt: string;
}

function r2Host(config: R2SigningConfig): string {
  return `${config.accountId}.${R2_HOST_SUFFIX}`;
}

/** Mint a 10-minute presigned PUT for a new `feedback/<uuid>/<name>` object,
 * pinned to the declared content-type and content-length. */
export async function createFeedbackUploadUrl(
  config: R2SigningConfig,
  request: UploadUrlRequest,
  deps: FeedbackAudioDeps = {},
): Promise<FeedbackUploadUrl> {
  const now = (deps.now ?? (() => new Date()))();
  const id = (deps.randomId ?? (() => crypto.randomUUID()))();
  const key = `${FEEDBACK_AUDIO_PREFIX}${id}/${sanitizeAudioFilename(request.filename)}`;
  const headers = {
    "content-type": request.contentType,
    "content-length": String(request.contentLength),
  };
  const uploadUrl = await presignS3Url({
    method: "PUT",
    host: r2Host(config),
    path: `/${config.bucket}/${key}`,
    region: R2_REGION,
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    now,
    expiresSeconds: UPLOAD_URL_TTL_SECONDS,
    signedHeaders: headers,
  });
  return {
    key,
    uploadUrl,
    method: "PUT",
    headers,
    expiresAt: new Date(now.getTime() + UPLOAD_URL_TTL_SECONDS * 1000).toISOString(),
  };
}

export type FeedbackAudioStatus = "present" | "missing" | "unavailable";

/** Does `key` exist in the FEEDBACK_AUDIO bucket? `unavailable` means the
 * binding is absent or R2 failed — a server problem, not a client one. */
export async function checkFeedbackAudio(
  env: FeedbackAudioEnv,
  key: string,
): Promise<FeedbackAudioStatus> {
  if (!env.FEEDBACK_AUDIO) {
    console.error("feedback audio: FEEDBACK_AUDIO R2 binding not configured");
    return "unavailable";
  }
  try {
    return (await env.FEEDBACK_AUDIO.head(key)) ? "present" : "missing";
  } catch {
    console.error("feedback audio: bucket lookup failed");
    return "unavailable";
  }
}

/**
 * Ready-to-insert Markdown for a feedback ticket body: a short-lived presigned
 * GET link to the clip, its expiry, and the storage key (for admin delete).
 * Never a public URL. Slice 1 (private Linear ticket) calls this and appends
 * the result to the ticket description. Throws only on a malformed key, which
 * callers have already validated with `isFeedbackAudioKey`.
 */
export async function buildFeedbackAudioBodyText(
  env: FeedbackAudioEnv,
  audioKey: string,
  deps: Pick<FeedbackAudioDeps, "now"> = {},
): Promise<string> {
  if (!isFeedbackAudioKey(audioKey)) {
    throw new Error("buildFeedbackAudioBodyText: audioKey must match feedback/<uuid>/<filename>");
  }
  const heading = `### ${FEEDBACK_AUDIO_SECTION_HEADING_PLACEHOLDER}`;
  const keyLine = `- ${FEEDBACK_AUDIO_KEY_LABEL_PLACEHOLDER}: \`${audioKey}\``;

  const resolved = resolveR2Config(env);
  if (!resolved.ok) {
    console.error("feedback audio: R2 signing vars missing", { missing: resolved.missing });
    return [heading, "", `- ${FEEDBACK_AUDIO_LINK_UNAVAILABLE_PLACEHOLDER}`, keyLine].join("\n");
  }

  const now = (deps.now ?? (() => new Date()))();
  const url = await presignS3Url({
    method: "GET",
    host: r2Host(resolved.config),
    path: `/${resolved.config.bucket}/${audioKey}`,
    region: R2_REGION,
    accessKeyId: resolved.config.accessKeyId,
    secretAccessKey: resolved.config.secretAccessKey,
    now,
    expiresSeconds: AUDIO_LINK_TTL_SECONDS,
  });
  const expiresAt = new Date(now.getTime() + AUDIO_LINK_TTL_SECONDS * 1000).toISOString();
  return [
    heading,
    "",
    `- [${FEEDBACK_AUDIO_LINK_LABEL_PLACEHOLDER}](${url})`,
    `- ${FEEDBACK_AUDIO_LINK_EXPIRY_LABEL_PLACEHOLDER}: ${expiresAt}`,
    keyLine,
  ].join("\n");
}
