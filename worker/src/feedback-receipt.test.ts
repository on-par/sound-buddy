import { describe, expect, it, vi } from "vitest";
import {
  buildFeedbackReceiptEmail,
  isFeedbackReceiptEnabled,
  PLACEHOLDER_FEEDBACK_RECEIPT_FROM_NAME,
  RESEND_EMAILS_URL,
  sendFeedbackReceipt,
} from "./feedback-receipt";
import type { Env } from "./index";

const RESEND_KEY = "resend-test-key-not-real";
const CONTACT = "pat@example.test";
const TICKET = "SB-123";

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    LICENSE_KV: {} as KVNamespace,
    EVENTS_KV: {} as KVNamespace,
    WAITLIST_KV: {} as KVNamespace,
    FOUNDING_CAP: "300",
    FROM_EMAIL: "hello@example.test",
    SUPPORT_EMAIL: "support@example.test",
    CUSTOMER_PORTAL_URL: "https://portal.example.test",
    APP_ORIGIN: "https://example.test",
    STRIPE_WEBHOOK_SECRET: "whsec_unused",
    STRIPE_SECRET_KEY: "sk_test_unused",
    LICENSE_SIGNING_PRIVATE_KEY: "",
    RESEND_API_KEY: RESEND_KEY,
    LICENSE_SIGNING_KID: "test-kid",
    LICENSE_PUBLIC_KEY: "",
    GITHUB_ISSUES_TOKEN: "",
    // The send-path tests below exercise an enabled receipt; the gate's own
    // tests override this.
    FEEDBACK_RECEIPT_ENABLED: "true",
    ...overrides,
  } satisfies Env;
}

describe("buildFeedbackReceiptEmail", () => {
  it("puts the ticket identifier in the subject, text, and html", () => {
    const email = buildFeedbackReceiptEmail(TICKET);
    expect(email.subject).toContain(TICKET);
    expect(email.text).toContain(TICKET);
    expect(email.html).toContain(TICKET);
  });

  it("leaves no unfilled ticket token behind", () => {
    const email = buildFeedbackReceiptEmail(TICKET);
    for (const part of [email.subject, email.text, email.html]) {
      expect(part).not.toContain("{ticket}");
    }
  });

  it("HTML-escapes the identifier in the html part", () => {
    const email = buildFeedbackReceiptEmail("<b>SB-1</b>");
    expect(email.html).not.toContain("<b>SB-1</b>");
    expect(email.html).toContain("&lt;b&gt;SB-1&lt;/b&gt;");
  });

  it("is different for different tickets and identical for the same ticket", () => {
    expect(buildFeedbackReceiptEmail("SB-1")).toEqual(buildFeedbackReceiptEmail("SB-1"));
    expect(buildFeedbackReceiptEmail("SB-1").text).not.toBe(buildFeedbackReceiptEmail("SB-2").text);
  });
});

describe("isFeedbackReceiptEnabled", () => {
  it.each([
    ["unset", undefined],
    ["empty", ""],
    ["1", "1"],
    ["TRUE", "TRUE"],
    ["yes", "yes"],
    ["true with whitespace", " true "],
  ])("is off when FEEDBACK_RECEIPT_ENABLED is %s", (_label, value) => {
    expect(isFeedbackReceiptEnabled(makeEnv({ FEEDBACK_RECEIPT_ENABLED: value }))).toBe(false);
  });

  it('is on only for the exact value "true"', () => {
    expect(isFeedbackReceiptEnabled(makeEnv({ FEEDBACK_RECEIPT_ENABLED: "true" }))).toBe(true);
  });
});

describe("sendFeedbackReceipt", () => {
  it.each([
    ["unset", undefined],
    ["empty", ""],
  ])(
    "gate %s with RESEND_API_KEY set: returns { ok: false } with no network call and no error log",
    async (_label, value) => {
      const fetchSpy = vi.fn();
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      const result = await sendFeedbackReceipt(
        makeEnv({ FEEDBACK_RECEIPT_ENABLED: value, RESEND_API_KEY: RESEND_KEY }),
        { to: CONTACT, ticketIdentifier: TICKET },
        { fetch: fetchSpy as unknown as typeof fetch },
      );

      expect(result).toEqual({ ok: false });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("FEEDBACK_RECEIPT_ENABLED"));
      logSpy.mockRestore();
      errorSpy.mockRestore();
    },
  );

  it("POSTs the receipt to Resend from the support address to the reply address", async () => {
    const fetchSpy = vi.fn(async () => new Response("{}", { status: 200 }));
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const env = makeEnv();

    const result = await sendFeedbackReceipt(
      env,
      { to: CONTACT, ticketIdentifier: TICKET },
      { fetch: fetchSpy as unknown as typeof fetch },
    );

    expect(result).toEqual({ ok: true });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(RESEND_EMAILS_URL);
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${RESEND_KEY}`);
    const payload = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(payload.to).toEqual([CONTACT]);
    expect(payload.from).toContain(env.SUPPORT_EMAIL);
    expect(payload.from).toContain(PLACEHOLDER_FEEDBACK_RECEIPT_FROM_NAME);
    expect(payload).toMatchObject(buildFeedbackReceiptEmail(TICKET));
    logSpy.mockRestore();
  });

  it("unset RESEND_API_KEY returns { ok: false } without a network call", async () => {
    const fetchSpy = vi.fn();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await sendFeedbackReceipt(
      makeEnv({ RESEND_API_KEY: "" }),
      { to: CONTACT, ticketIdentifier: TICKET },
      { fetch: fetchSpy as unknown as typeof fetch },
    );

    expect(result).toEqual({ ok: false });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("a non-2xx response returns { ok: false } and logs the ticket and status", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchSpy = vi.fn(async () => new Response("", { status: 422 }));

    const result = await sendFeedbackReceipt(
      makeEnv(),
      { to: CONTACT, ticketIdentifier: TICKET },
      { fetch: fetchSpy as unknown as typeof fetch },
    );

    expect(result).toEqual({ ok: false });
    expect(errorSpy).toHaveBeenCalledWith(expect.any(String), { ticket: TICKET, status: 422 });
    errorSpy.mockRestore();
  });

  it.each([
    [new TypeError(`network down for ${CONTACT}`), "TypeError"],
    [`network down for ${CONTACT}`, "unknown"],
  ])("a rejecting fetch (%s) returns { ok: false }, does not throw, and logs the ticket and the error name only", async (thrown, errorName) => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchSpy = vi.fn(async () => {
      throw thrown;
    });

    const result = await sendFeedbackReceipt(
      makeEnv(),
      { to: CONTACT, ticketIdentifier: TICKET },
      { fetch: fetchSpy as unknown as typeof fetch },
    );

    expect(result).toEqual({ ok: false });
    expect(errorSpy).toHaveBeenCalledWith(expect.any(String), { ticket: TICKET, error: errorName });
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(CONTACT);
    errorSpy.mockRestore();
  });

  it("never logs the recipient address or the API key", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await sendFeedbackReceipt(
      makeEnv(),
      { to: CONTACT, ticketIdentifier: TICKET },
      { fetch: vi.fn(async () => new Response("{}", { status: 200 })) as unknown as typeof fetch },
    );
    await sendFeedbackReceipt(
      makeEnv(),
      { to: CONTACT, ticketIdentifier: TICKET },
      { fetch: vi.fn(async () => new Response("", { status: 500 })) as unknown as typeof fetch },
    );

    const logged = [...logSpy.mock.calls, ...errorSpy.mock.calls]
      .flat()
      .map((arg) => JSON.stringify(arg))
      .join("\n");
    expect(logged).not.toContain(CONTACT);
    expect(logged).not.toContain(RESEND_KEY);
    logSpy.mockRestore();
    errorSpy.mockRestore();
  });
});
