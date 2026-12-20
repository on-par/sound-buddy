import { describe, expect, it, vi } from "vitest";
import {
  AUDIO_LINK_TTL_SECONDS,
  buildFeedbackAudioBodyText,
  checkFeedbackAudio,
  createFeedbackUploadUrl,
  FEEDBACK_AUDIO_PREFIX,
  isFeedbackAudioKey,
  MAX_FEEDBACK_AUDIO_BYTES,
  resolveR2Config,
  sanitizeAudioFilename,
  UPLOAD_URL_TTL_SECONDS,
  validateUploadUrlRequest,
  type FeedbackAudioEnv,
} from "./feedback-audio";

const UUID = "0b5f3c1e-8d2a-4f6b-9c3d-1a2b3c4d5e6f";
const NOW = new Date("2026-12-01T12:00:00Z");
const R2_VARS = {
  R2_ACCOUNT_ID: "acct123",
  R2_ACCESS_KEY_ID: "test-access-key-id",
  R2_SECRET_ACCESS_KEY: "test-secret-access-key",
  R2_FEEDBACK_BUCKET: "feedback-bucket",
};

/** Minimal in-memory R2 stand-in: only the methods the module calls. */
function fakeBucket(keys: string[] = []): R2Bucket & { head: ReturnType<typeof vi.fn> } {
  const store = new Set(keys);
  return {
    head: vi.fn(async (key: string) => (store.has(key) ? ({ key } as R2Object) : null)),
  } as unknown as R2Bucket & { head: ReturnType<typeof vi.fn> };
}

function firstUrl(text: string): URL {
  const match = text.match(/https:\/\/[^\s)>\]]+/);
  if (!match) throw new Error("no URL in text");
  return new URL(match[0]);
}

describe("sanitizeAudioFilename", () => {
  it("keeps a plain safe filename unchanged", () => {
    expect(sanitizeAudioFilename("sunday-take_2.wav")).toBe("sunday-take_2.wav");
  });

  it("drops any directory part so a client cannot choose a key path", () => {
    expect(sanitizeAudioFilename("../../etc/passwd.wav")).toBe("passwd.wav");
    expect(sanitizeAudioFilename("C:\\Users\\pat\\take.wav")).toBe("take.wav");
  });

  it("replaces unsafe runs with a single dash and strips accents", () => {
    expect(sanitizeAudioFilename("Café  Mix (final)!.mp3")).toBe("Cafe-Mix-final-.mp3");
  });

  it("does not allow a leading dot or dash (no hidden or flag-like names)", () => {
    expect(sanitizeAudioFilename("..hidden.wav")).toBe("hidden.wav");
    expect(sanitizeAudioFilename("--x.wav")).toBe("x.wav");
  });

  it("falls back to a fixed name when nothing safe is left", () => {
    expect(sanitizeAudioFilename("////")).toBe("audio");
    expect(sanitizeAudioFilename("🎵🎵")).toBe("audio");
  });

  it("bounds the length but keeps the extension", () => {
    const out = sanitizeAudioFilename(`${"a".repeat(300)}.flac`);
    expect(out.length).toBeLessThanOrEqual(100);
    expect(out.endsWith(".flac")).toBe(true);
  });

  it("always yields a name that forms a valid feedback key", () => {
    for (const name of ["x", "../a b.wav", "", "🎵", `${"b".repeat(500)}`]) {
      expect(isFeedbackAudioKey(`${FEEDBACK_AUDIO_PREFIX}${UUID}/${sanitizeAudioFilename(name)}`)).toBe(
        true,
      );
    }
  });
});

describe("isFeedbackAudioKey", () => {
  it("accepts feedback/<uuid>/<sanitized name>", () => {
    expect(isFeedbackAudioKey(`feedback/${UUID}/take.wav`)).toBe(true);
  });

  it.each([
    ["non-string", 42],
    ["wrong prefix", `other/${UUID}/take.wav`],
    ["not a uuid", "feedback/abc/take.wav"],
    ["uppercase uuid", `feedback/${UUID.toUpperCase()}/take.wav`],
    ["missing name", `feedback/${UUID}/`],
    ["nested path", `feedback/${UUID}/a/take.wav`],
    ["traversal", `feedback/${UUID}/../x`],
    ["unsanitized name", `feedback/${UUID}/a b.wav`],
    ["too long", `feedback/${UUID}/${"a".repeat(101)}`],
  ])("rejects %s", (_label, key) => {
    expect(isFeedbackAudioKey(key)).toBe(false);
  });
});

describe("validateUploadUrlRequest", () => {
  const valid = { filename: "take.wav", contentType: "audio/wav", contentLength: 1024 };

  it("accepts an audio upload within the size limit and normalizes the type", () => {
    expect(validateUploadUrlRequest({ ...valid, contentType: " Audio/WAV " })).toEqual({
      ok: true,
      filename: "take.wav",
      contentType: "audio/wav",
      contentLength: 1024,
    });
  });

  it("accepts exactly the maximum size", () => {
    const res = validateUploadUrlRequest({ ...valid, contentLength: MAX_FEEDBACK_AUDIO_BYTES });
    expect(res.ok).toBe(true);
  });

  it.each([undefined, 7, null])("rejects a missing or non-string content type (%s) with 400", (contentType) => {
    const res = validateUploadUrlRequest({ ...valid, contentType });
    expect(res).toMatchObject({ ok: false, status: 400, field: "contentType" });
  });

  it.each(["video/mp4", "application/octet-stream", "text/plain", "audio/", "audio/wav; codecs=1", "audiox/wav"])(
    "rejects non-audio content type %s with 400",
    (contentType) => {
      const res = validateUploadUrlRequest({ ...valid, contentType });
      expect(res).toMatchObject({ ok: false, status: 400, field: "contentType" });
    },
  );

  it("rejects a body larger than the limit with 413", () => {
    const res = validateUploadUrlRequest({ ...valid, contentLength: MAX_FEEDBACK_AUDIO_BYTES + 1 });
    expect(res).toMatchObject({ ok: false, status: 413, field: "contentLength" });
  });

  it.each([0, -1, 1.5, "1024", Number.NaN])("rejects contentLength %s", (contentLength) => {
    const res = validateUploadUrlRequest({ ...valid, contentLength });
    expect(res).toMatchObject({ ok: false, status: 400, field: "contentLength" });
  });

  it.each([undefined, "", 7, "x".repeat(256)])("rejects filename %s", (filename) => {
    const res = validateUploadUrlRequest({ ...valid, filename });
    expect(res).toMatchObject({ ok: false, status: 400, field: "filename" });
  });

  it("rejects unknown fields and non-objects", () => {
    expect(validateUploadUrlRequest({ ...valid, bucket: "x" })).toMatchObject({
      ok: false,
      status: 400,
      field: "bucket",
    });
    expect(validateUploadUrlRequest([valid])).toMatchObject({ ok: false, status: 400 });
    expect(validateUploadUrlRequest(null)).toMatchObject({ ok: false, status: 400 });
  });
});

describe("resolveR2Config", () => {
  it("returns the config when all four R2 vars are set", () => {
    expect(resolveR2Config(R2_VARS)).toEqual({
      ok: true,
      config: {
        accountId: "acct123",
        accessKeyId: "test-access-key-id",
        secretAccessKey: "test-secret-access-key",
        bucket: "feedback-bucket",
      },
    });
  });

  it("names every missing var (names only) so the operator knows what to set", () => {
    const res = resolveR2Config({ R2_ACCOUNT_ID: "acct123", R2_SECRET_ACCESS_KEY: "" });
    expect(res).toEqual({
      ok: false,
      missing: ["R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_FEEDBACK_BUCKET"],
    });
  });
});

describe("createFeedbackUploadUrl", () => {
  const config = {
    accountId: "acct123",
    accessKeyId: "test-access-key-id",
    secretAccessKey: "test-secret-access-key",
    bucket: "feedback-bucket",
  };
  const request = { filename: "My Take.wav", contentType: "audio/wav", contentLength: 2048 };

  it("mints a PUT URL for feedback/<uuid>/<sanitized name> on the R2 S3 endpoint", async () => {
    const res = await createFeedbackUploadUrl(config, request, {
      now: () => NOW,
      randomId: () => UUID,
    });
    expect(res.key).toBe(`feedback/${UUID}/My-Take.wav`);
    expect(res.method).toBe("PUT");
    const url = new URL(res.uploadUrl);
    expect(url.host).toBe("acct123.r2.cloudflarestorage.com");
    expect(url.pathname).toBe(`/feedback-bucket/${res.key}`);
    expect(url.searchParams.get("X-Amz-Credential")).toMatch(
      /^test-access-key-id\/20261201\/auto\/s3\/aws4_request$/,
    );
  });

  it("expires in ten minutes and says so", async () => {
    const res = await createFeedbackUploadUrl(config, request, {
      now: () => NOW,
      randomId: () => UUID,
    });
    expect(Number(new URL(res.uploadUrl).searchParams.get("X-Amz-Expires"))).toBe(
      UPLOAD_URL_TTL_SECONDS,
    );
    expect(UPLOAD_URL_TTL_SECONDS).toBe(600);
    expect(Date.parse(res.expiresAt) - NOW.getTime()).toBe(UPLOAD_URL_TTL_SECONDS * 1000);
  });

  it("signs content-type and content-length and tells the client to send them", async () => {
    const res = await createFeedbackUploadUrl(config, request, {
      now: () => NOW,
      randomId: () => UUID,
    });
    expect(new URL(res.uploadUrl).searchParams.get("X-Amz-SignedHeaders")).toBe(
      "content-length;content-type;host",
    );
    expect(res.headers).toEqual({ "content-type": "audio/wav", "content-length": "2048" });
  });

  it("never leaks the secret access key into the URL", async () => {
    const res = await createFeedbackUploadUrl(config, request, {
      now: () => NOW,
      randomId: () => UUID,
    });
    expect(res.uploadUrl).not.toContain(config.secretAccessKey);
  });

  it("uses a fresh random id per upload by default", async () => {
    const a = await createFeedbackUploadUrl(config, request);
    const b = await createFeedbackUploadUrl(config, request);
    expect(isFeedbackAudioKey(a.key)).toBe(true);
    expect(a.key).not.toBe(b.key);
  });
});

describe("checkFeedbackAudio", () => {
  const key = `feedback/${UUID}/take.wav`;

  it("reports present when the object exists in the bucket", async () => {
    const bucket = fakeBucket([key]);
    await expect(checkFeedbackAudio({ FEEDBACK_AUDIO: bucket }, key)).resolves.toBe("present");
    expect(bucket.head).toHaveBeenCalledWith(key);
  });

  it("reports missing when the object does not exist", async () => {
    await expect(checkFeedbackAudio({ FEEDBACK_AUDIO: fakeBucket() }, key)).resolves.toBe("missing");
  });

  it("reports unavailable when the bucket binding is absent", async () => {
    await expect(checkFeedbackAudio({}, key)).resolves.toBe("unavailable");
  });

  it("reports unavailable when the bucket lookup throws", async () => {
    const bucket = {
      head: vi.fn(async () => {
        throw new Error("r2 down");
      }),
    } as unknown as R2Bucket;
    await expect(checkFeedbackAudio({ FEEDBACK_AUDIO: bucket }, key)).resolves.toBe("unavailable");
  });
});

describe("buildFeedbackAudioBodyText", () => {
  const key = `feedback/${UUID}/take.wav`;
  const env: FeedbackAudioEnv = { ...R2_VARS };

  it("embeds a presigned GET link to exactly this object", async () => {
    const text = await buildFeedbackAudioBodyText(env, key, { now: () => NOW });
    const url = firstUrl(text);
    expect(url.host).toBe("acct123.r2.cloudflarestorage.com");
    expect(url.pathname).toBe(`/feedback-bucket/${key}`);
    expect(url.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
  });

  it("makes the link short-lived (bounded by the link TTL, at most a day)", async () => {
    const text = await buildFeedbackAudioBodyText(env, key, { now: () => NOW });
    const expires = Number(firstUrl(text).searchParams.get("X-Amz-Expires"));
    expect(expires).toBe(AUDIO_LINK_TTL_SECONDS);
    expect(expires).toBeLessThanOrEqual(24 * 60 * 60);
  });

  it("signs a GET, not the upload PUT", async () => {
    const getText = await buildFeedbackAudioBodyText(env, key, { now: () => NOW });
    const put = await createFeedbackUploadUrl(
      resolveR2ConfigOrThrow(),
      { filename: "take.wav", contentType: "audio/wav", contentLength: 1 },
      { now: () => NOW, randomId: () => UUID },
    );
    expect(firstUrl(getText).searchParams.get("X-Amz-SignedHeaders")).toBe("host");
    expect(firstUrl(getText).searchParams.get("X-Amz-Signature")).not.toBe(
      new URL(put.uploadUrl).searchParams.get("X-Amz-Signature"),
    );
  });

  it("includes the object key so an admin can delete it later", async () => {
    const text = await buildFeedbackAudioBodyText(env, key, { now: () => NOW });
    expect(text).toContain(key);
  });

  it("includes the link expiry time so a reader knows when it stops working", async () => {
    const text = await buildFeedbackAudioBodyText(env, key, { now: () => NOW });
    expect(text).toContain(new Date(NOW.getTime() + AUDIO_LINK_TTL_SECONDS * 1000).toISOString());
  });

  it("still names the key, with no link, when R2 signing is not configured", async () => {
    const text = await buildFeedbackAudioBodyText({}, key, { now: () => NOW });
    expect(text).toContain(key);
    expect(text).not.toMatch(/https:\/\//);
  });

  it("refuses to build a link for a key outside feedback/<uuid>/", async () => {
    await expect(buildFeedbackAudioBodyText(env, "secrets/x.wav", { now: () => NOW })).rejects.toThrow(
      /feedback\/<uuid>\//,
    );
  });

  it("defaults to the wall clock when no clock is injected", async () => {
    const text = await buildFeedbackAudioBodyText(env, key);
    expect(firstUrl(text).searchParams.get("X-Amz-Date")).toMatch(/^\d{8}T\d{6}Z$/);
  });
});

function resolveR2ConfigOrThrow() {
  const res = resolveR2Config(R2_VARS);
  if (!res.ok) throw new Error("fixture misconfigured");
  return res.config;
}
