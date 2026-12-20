import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FEEDBACK_UPLOAD_RATE_LIMIT_MAX_REQUESTS,
  handleDeleteFeedbackAudio,
  handleFeedbackUploadUrl,
  isFeedbackAdminAuthorized,
} from "./feedback-audio";
import { MAX_FEEDBACK_AUDIO_BYTES, UPLOAD_URL_TTL_SECONDS } from "../feedback-audio";
import type { Env } from "../index";

const UUID = "0b5f3c1e-8d2a-4f6b-9c3d-1a2b3c4d5e6f";
const NOW = new Date("2026-12-01T12:00:00Z");
const ADMIN_TOKEN = "test-admin-token";
const KEY = `feedback/${UUID}/take.wav`;

function makeKv(): { kv: KVNamespace; store: Map<string, string> } {
  const store = new Map<string, string>();
  const kv = {
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    put: vi.fn(async (key: string, value: string) => {
      store.set(key, value);
    }),
  } as unknown as KVNamespace;
  return { kv, store };
}

function makeBucket(keys: string[] = []): {
  bucket: R2Bucket;
  objects: Set<string>;
  deleteSpy: ReturnType<typeof vi.fn>;
} {
  const objects = new Set(keys);
  const deleteSpy = vi.fn(async (key: string) => {
    objects.delete(key);
  });
  const bucket = {
    head: vi.fn(async (key: string) => (objects.has(key) ? ({ key } as R2Object) : null)),
    delete: deleteSpy,
  } as unknown as R2Bucket;
  return { bucket, objects, deleteSpy };
}

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    LICENSE_KV: {} as KVNamespace,
    EVENTS_KV: makeKv().kv,
    WAITLIST_KV: {} as KVNamespace,
    FOUNDING_CAP: "300",
    FROM_EMAIL: "hello@example.test",
    SUPPORT_EMAIL: "support@example.test",
    CUSTOMER_PORTAL_URL: "https://portal.example.test",
    APP_ORIGIN: "https://example.test",
    STRIPE_WEBHOOK_SECRET: "whsec_unused",
    STRIPE_SECRET_KEY: "sk_test_unused",
    LICENSE_SIGNING_PRIVATE_KEY: "",
    RESEND_API_KEY: "re_test_unused",
    LICENSE_SIGNING_KID: "test-kid",
    LICENSE_PUBLIC_KEY: "",
    GITHUB_ISSUES_TOKEN: "",
    FEEDBACK_AUDIO: makeBucket().bucket,
    R2_ACCOUNT_ID: "acct123",
    R2_ACCESS_KEY_ID: "test-access-key-id",
    R2_SECRET_ACCESS_KEY: "test-secret-access-key",
    R2_FEEDBACK_BUCKET: "feedback-bucket",
    FEEDBACK_ADMIN_TOKEN: ADMIN_TOKEN,
    ...overrides,
  } satisfies Env;
}

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;
const deps = { now: () => NOW, randomId: () => UUID };

const validBody = { filename: "take.wav", contentType: "audio/wav", contentLength: 4096 };

const uploadRequest = (body: unknown, ip = "1.2.3.4"): Request =>
  new Request("https://sound-buddy-api.test/api/feedback/upload-url", {
    method: "POST",
    body: typeof body === "string" ? body : JSON.stringify(body),
    headers: { "CF-Connecting-IP": ip },
  });

const deleteRequest = (key: string | null, authorization?: string): Request => {
  const url = new URL("https://sound-buddy-api.test/api/feedback/audio");
  if (key !== null) url.searchParams.set("key", key);
  return new Request(url, {
    method: "DELETE",
    headers: authorization ? { Authorization: authorization } : {},
  });
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("handleFeedbackUploadUrl", () => {
  it("returns a 10-minute presigned PUT for a feedback/<uuid>/ key", async () => {
    const res = await handleFeedbackUploadUrl(uploadRequest(validBody), makeEnv(), ctx, deps);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      key: string;
      uploadUrl: string;
      method: string;
      headers: Record<string, string>;
      expiresAt: string;
    };
    expect(body.key).toBe(KEY);
    expect(body.method).toBe("PUT");
    expect(body.headers).toEqual({ "content-type": "audio/wav", "content-length": "4096" });
    const url = new URL(body.uploadUrl);
    expect(url.pathname).toBe(`/feedback-bucket/${KEY}`);
    expect(Number(url.searchParams.get("X-Amz-Expires"))).toBe(UPLOAD_URL_TTL_SECONDS);
  });

  it("marks the response uncacheable (the URL is a short-lived credential)", async () => {
    const res = await handleFeedbackUploadUrl(uploadRequest(validBody), makeEnv(), ctx, deps);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("rejects a non-audio content type with 400", async () => {
    const res = await handleFeedbackUploadUrl(
      uploadRequest({ ...validBody, contentType: "application/pdf" }),
      makeEnv(),
      ctx,
      deps,
    );
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ field: "contentType" });
  });

  it("rejects a declared size over 200 MB with 413", async () => {
    const res = await handleFeedbackUploadUrl(
      uploadRequest({ ...validBody, contentLength: MAX_FEEDBACK_AUDIO_BYTES + 1 }),
      makeEnv(),
      ctx,
      deps,
    );
    expect(res.status).toBe(413);
  });

  it("rejects malformed JSON with 400", async () => {
    const res = await handleFeedbackUploadUrl(uploadRequest("{nope"), makeEnv(), ctx, deps);
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ error: "invalid_json" });
  });

  it("rejects an oversized request body with 413 before parsing", async () => {
    const res = await handleFeedbackUploadUrl(
      uploadRequest({ ...validBody, filename: "x".repeat(10_000) }),
      makeEnv(),
      ctx,
      deps,
    );
    expect(res.status).toBe(413);
  });

  it("rate-limits per client IP and leaves other IPs alone", async () => {
    const env = makeEnv();
    for (let i = 0; i < FEEDBACK_UPLOAD_RATE_LIMIT_MAX_REQUESTS; i++) {
      const ok = await handleFeedbackUploadUrl(uploadRequest(validBody), env, ctx, deps);
      expect(ok.status).toBe(200);
    }
    const limited = await handleFeedbackUploadUrl(uploadRequest(validBody), env, ctx, deps);
    expect(limited.status).toBe(429);
    const otherIp = await handleFeedbackUploadUrl(uploadRequest(validBody, "5.6.7.8"), env, ctx, deps);
    expect(otherIp.status).toBe(200);
  });

  it("returns 503 and logs only the missing var names when R2 signing is not configured", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await handleFeedbackUploadUrl(
      uploadRequest(validBody),
      makeEnv({ R2_SECRET_ACCESS_KEY: undefined }),
      ctx,
      deps,
    );
    expect(res.status).toBe(503);
    const logged = JSON.stringify(errorSpy.mock.calls);
    expect(logged).toContain("R2_SECRET_ACCESS_KEY");
    expect(logged).not.toContain("test-access-key-id");
  });

  it("returns 503 when the FEEDBACK_AUDIO binding is absent (uploads could never be attached)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await handleFeedbackUploadUrl(
      uploadRequest(validBody),
      makeEnv({ FEEDBACK_AUDIO: undefined }),
      ctx,
      deps,
    );
    expect(res.status).toBe(503);
  });

  it("rejects a non-object body with 400 and no field", async () => {
    const res = await handleFeedbackUploadUrl(uploadRequest([validBody]), makeEnv(), ctx, deps);
    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.error).toBe("invalid_request");
    expect(body).not.toHaveProperty("field");
  });

  it("rate-limits requests with no client IP header as one shared bucket", async () => {
    const env = makeEnv();
    const noIp = () =>
      new Request("https://sound-buddy-api.test/api/feedback/upload-url", {
        method: "POST",
        body: JSON.stringify(validBody),
      });
    for (let i = 0; i < FEEDBACK_UPLOAD_RATE_LIMIT_MAX_REQUESTS; i++) {
      expect((await handleFeedbackUploadUrl(noIp(), env, ctx, deps)).status).toBe(200);
    }
    expect((await handleFeedbackUploadUrl(noIp(), env, ctx, deps)).status).toBe(429);
  });

  it("works with the default clock and id source", async () => {
    const res = await handleFeedbackUploadUrl(uploadRequest(validBody), makeEnv(), ctx);
    expect(res.status).toBe(200);
  });
});

describe("isFeedbackAdminAuthorized", () => {
  it("accepts the matching bearer token", async () => {
    await expect(
      isFeedbackAdminAuthorized(deleteRequest(KEY, `Bearer ${ADMIN_TOKEN}`), makeEnv()),
    ).resolves.toBe(true);
  });

  it.each([undefined, "Bearer wrong", `Basic ${ADMIN_TOKEN}`, ADMIN_TOKEN])(
    "rejects authorization header %s",
    async (header) => {
      await expect(isFeedbackAdminAuthorized(deleteRequest(KEY, header), makeEnv())).resolves.toBe(
        false,
      );
    },
  );

  it("rejects everything when FEEDBACK_ADMIN_TOKEN is unset", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(
      isFeedbackAdminAuthorized(
        deleteRequest(KEY, "Bearer "),
        makeEnv({ FEEDBACK_ADMIN_TOKEN: undefined }),
      ),
    ).resolves.toBe(false);
  });
});

describe("handleDeleteFeedbackAudio", () => {
  it("deletes an existing clip by key with a valid admin token", async () => {
    const { bucket, objects } = makeBucket([KEY]);
    const res = await handleDeleteFeedbackAudio(
      deleteRequest(KEY, `Bearer ${ADMIN_TOKEN}`),
      makeEnv({ FEEDBACK_AUDIO: bucket }),
      ctx,
    );
    expect(res.status).toBe(200);
    expect(objects.has(KEY)).toBe(false);
  });

  it("401s without the admin token and deletes nothing", async () => {
    const { bucket, deleteSpy } = makeBucket([KEY]);
    const res = await handleDeleteFeedbackAudio(
      deleteRequest(KEY, "Bearer wrong"),
      makeEnv({ FEEDBACK_AUDIO: bucket }),
      ctx,
    );
    expect(res.status).toBe(401);
    expect(deleteSpy).not.toHaveBeenCalled();
  });

  it("refuses keys outside feedback/<uuid>/ so the admin path cannot delete other objects", async () => {
    const { bucket, deleteSpy } = makeBucket(["other/thing"]);
    for (const key of ["other/thing", "feedback/", `feedback/${UUID}/../x`, null]) {
      const res = await handleDeleteFeedbackAudio(
        deleteRequest(key, `Bearer ${ADMIN_TOKEN}`),
        makeEnv({ FEEDBACK_AUDIO: bucket }),
        ctx,
      );
      expect(res.status).toBe(400);
    }
    expect(deleteSpy).not.toHaveBeenCalled();
  });

  it("404s for a well-formed key that is not in the bucket", async () => {
    const res = await handleDeleteFeedbackAudio(
      deleteRequest(KEY, `Bearer ${ADMIN_TOKEN}`),
      makeEnv({ FEEDBACK_AUDIO: makeBucket().bucket }),
      ctx,
    );
    expect(res.status).toBe(404);
  });

  it("503s when the bucket binding is absent or the lookup fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const absent = await handleDeleteFeedbackAudio(
      deleteRequest(KEY, `Bearer ${ADMIN_TOKEN}`),
      makeEnv({ FEEDBACK_AUDIO: undefined }),
      ctx,
    );
    expect(absent.status).toBe(503);

    const failing = {
      head: vi.fn(async () => {
        throw new Error("r2 down");
      }),
    } as unknown as R2Bucket;
    const failed = await handleDeleteFeedbackAudio(
      deleteRequest(KEY, `Bearer ${ADMIN_TOKEN}`),
      makeEnv({ FEEDBACK_AUDIO: failing }),
      ctx,
    );
    expect(failed.status).toBe(503);
  });
});
