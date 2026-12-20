// AWS Signature Version 4 query-string presigning on Web Crypto (#feedback
// audio upload). Used to mint short-lived R2 S3-API URLs: R2 speaks the S3 API
// with region "auto". Hand-rolled because the Worker deliberately targets Web
// Crypto with no Node compat shim, and no existing dependency signs SigV4.
//
// SECURITY (normative): never log the secret access key, a derived signing
// key, or a presigned URL — a presigned URL is a bearer credential until it
// expires.

const ALGORITHM = "AWS4-HMAC-SHA256";
const SERVICE = "s3";
const TERMINATOR = "aws4_request";
// Presigned S3 URLs never sign the body; the client streams it after signing.
const UNSIGNED_PAYLOAD = "UNSIGNED-PAYLOAD";
const MIN_EXPIRES_SECONDS = 1;
const MAX_EXPIRES_SECONDS = 7 * 24 * 60 * 60; // SigV4 hard limit for presigned URLs

export interface PresignParams {
  method: string;
  /** Bare host, e.g. `<account>.r2.cloudflarestorage.com`. */
  host: string;
  /** Unencoded absolute path, e.g. `/bucket/feedback/<uuid>/take.wav`. */
  path: string;
  /** `auto` for R2. */
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  now: Date;
  expiresSeconds: number;
  /**
   * Headers the client must send verbatim (beyond `host`). Signing them means
   * the storage service rejects a request whose values differ — this is how
   * the upload URL pins content-type and content-length.
   */
  signedHeaders?: Record<string, string>;
}

const encoder = new TextEncoder();

function toHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function sha256Hex(input: string): Promise<string> {
  return toHex(await crypto.subtle.digest("SHA-256", encoder.encode(input)));
}

async function hmac(key: ArrayBuffer | Uint8Array, data: string): Promise<ArrayBuffer> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    key,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(data));
}

/** RFC 3986 encoding as SigV4 requires: encodeURIComponent plus `!'()*`. */
function rfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/** Encode an S3 object path segment-by-segment, keeping `/` separators. S3
 * (unlike other services) does not double-encode the canonical URI. */
export function encodeS3Path(path: string): string {
  return path.split("/").map(rfc3986).join("/");
}

/** `20130524T000000Z` */
function amzDate(now: Date): string {
  return now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

/**
 * Build a SigV4 query-string presigned URL. Pure apart from Web Crypto: the
 * clock is a parameter, so output is deterministic for a given input.
 */
export async function presignS3Url(params: PresignParams): Promise<string> {
  const { method, host, region, accessKeyId, secretAccessKey, now, expiresSeconds } = params;
  if (
    !Number.isInteger(expiresSeconds) ||
    expiresSeconds < MIN_EXPIRES_SECONDS ||
    expiresSeconds > MAX_EXPIRES_SECONDS
  ) {
    throw new Error(
      `presignS3Url: expiresSeconds must be an integer between ${MIN_EXPIRES_SECONDS} and ${MAX_EXPIRES_SECONDS}; got ${expiresSeconds}`,
    );
  }

  const timestamp = amzDate(now);
  const dateStamp = timestamp.slice(0, 8);
  const scope = `${dateStamp}/${region}/${SERVICE}/${TERMINATOR}`;

  const headers = new Map<string, string>([["host", host]]);
  for (const [name, value] of Object.entries(params.signedHeaders ?? {})) {
    headers.set(name.toLowerCase(), value.trim());
  }
  const headerNames = [...headers.keys()].sort();
  const signedHeaderList = headerNames.join(";");
  const canonicalHeaders = headerNames.map((name) => `${name}:${headers.get(name)}\n`).join("");

  const query: Array<[string, string]> = [
    ["X-Amz-Algorithm", ALGORITHM],
    ["X-Amz-Credential", `${accessKeyId}/${scope}`],
    ["X-Amz-Date", timestamp],
    ["X-Amz-Expires", String(expiresSeconds)],
    ["X-Amz-SignedHeaders", signedHeaderList],
  ];
  // SigV4 wants pairs in byte order of their names. Default sort compares
  // UTF-16 code units (byte order for these ASCII names), and sorting whole
  // `name=value` strings is equivalent because no name is a prefix of another.
  const canonicalQuery = query
    .map(([k, v]) => `${rfc3986(k)}=${rfc3986(v)}`)
    .sort()
    .join("&");

  const canonicalPath = encodeS3Path(params.path);
  const canonicalRequest = [
    method.toUpperCase(),
    canonicalPath,
    canonicalQuery,
    canonicalHeaders,
    signedHeaderList,
    UNSIGNED_PAYLOAD,
  ].join("\n");

  const stringToSign = [ALGORITHM, timestamp, scope, await sha256Hex(canonicalRequest)].join("\n");

  const kDate = await hmac(encoder.encode(`AWS4${secretAccessKey}`), dateStamp);
  const kRegion = await hmac(kDate, region);
  const kService = await hmac(kRegion, SERVICE);
  const kSigning = await hmac(kService, TERMINATOR);
  const signature = toHex(await hmac(kSigning, stringToSign));

  return `https://${host}${canonicalPath}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}
