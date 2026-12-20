import { describe, expect, it, vi } from "vitest";
import {
  buildLinearFeedbackIssue,
  createLinearFeedbackIssue,
  LINEAR_FEEDBACK_LABEL_NAME,
  LINEAR_GRAPHQL_URL,
  LINEAR_TRIAGE_STATE_NAME,
  pickIntakeIds,
  type LinearIntakeLookup,
} from "./linear";
import { buildFeedbackTitle } from "./feedback-format";
import type { FeedbackEvent } from "./handlers/ingest";
import type { Env } from "./index";

const TEAM_ID = "team-abc";
const API_KEY = "linear-test-key-not-real";
const RECEIVED_AT = "2026-12-01T12:00:00.000Z";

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
    RESEND_API_KEY: "re_test_unused",
    LICENSE_SIGNING_KID: "test-kid",
    LICENSE_PUBLIC_KEY: "",
    GITHUB_ISSUES_TOKEN: "",
    LINEAR_API_KEY: API_KEY,
    LINEAR_TEAM_ID: TEAM_ID,
    ...overrides,
  } satisfies Env;
}

const fullEvent: FeedbackEvent = {
  type: "feedback",
  appVersion: "1.2.3",
  osVersion: "15.1",
  message: "the EQ panel freezes when I switch channels",
  category: "bug",
  platform: "darwin-arm64",
  contactEmail: "pat@example.test",
  diagnosticLog: "line 1\nline 2 with /Users/[redacted]/x",
};

const minimalEvent: FeedbackEvent = {
  type: "feedback",
  appVersion: "1.2.3",
  message: "please add a dark mode toggle",
};

const lookup = (overrides: Partial<LinearIntakeLookup> = {}): LinearIntakeLookup => ({
  team: {
    id: TEAM_ID,
    states: {
      nodes: [
        { id: "state-backlog", name: "Backlog" },
        { id: "state-triage", name: LINEAR_TRIAGE_STATE_NAME },
      ],
    },
  },
  issueLabels: {
    nodes: [{ id: "label-team", name: LINEAR_FEEDBACK_LABEL_NAME, team: { id: TEAM_ID } }],
  },
  ...overrides,
});

interface GraphqlCall {
  url: string;
  headers: Record<string, string>;
  body: { query: string; variables: Record<string, unknown> };
}

/** Fake Linear: answers the id lookup with `lookupData` and the create mutation
 * with `createResponse`, recording every call. A request carrying
 * `variables.input` is the create mutation; anything else is the lookup. */
function makeLinearFetch(
  options: {
    lookupResponse?: () => Response;
    createResponse?: () => Response;
  } = {},
): { fetch: typeof fetch; calls: GraphqlCall[] } {
  const calls: GraphqlCall[] = [];
  const lookupResponse =
    options.lookupResponse ?? (() => Response.json({ data: lookup() }, { status: 200 }));
  const createResponse =
    options.createResponse ??
    (() =>
      Response.json(
        {
          data: {
            issueCreate: {
              success: true,
              issue: { id: "issue-uuid-1", identifier: "SB-123" },
            },
          },
        },
        { status: 200 },
      ));
  const impl = vi.fn(async (url: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string) as GraphqlCall["body"];
    calls.push({ url, headers: init.headers as Record<string, string>, body });
    return body.variables.input !== undefined ? createResponse() : lookupResponse();
  });
  return { fetch: impl as unknown as typeof fetch, calls };
}

describe("buildLinearFeedbackIssue", () => {
  it("carries the message, category, versions, platform, receivedAt, diagnostic log, and reply address", () => {
    const { description } = buildLinearFeedbackIssue(fullEvent, RECEIVED_AT);

    expect(description).toContain(fullEvent.message);
    expect(description).toContain(fullEvent.category);
    expect(description).toContain(fullEvent.appVersion);
    expect(description).toContain(fullEvent.osVersion);
    expect(description).toContain(fullEvent.platform);
    expect(description).toContain(RECEIVED_AT);
    expect(description).toContain(fullEvent.diagnosticLog);
    expect(description).toContain(fullEvent.contactEmail);
  });

  it("titles the ticket with the shared feedback title", () => {
    expect(buildLinearFeedbackIssue(fullEvent, RECEIVED_AT).title).toBe(buildFeedbackTitle(fullEvent));
  });

  it("omits the optional fields that were not sent", () => {
    const withAll = buildLinearFeedbackIssue({ ...minimalEvent, osVersion: "15.1", platform: "darwin-arm64" }, RECEIVED_AT);
    const { description } = buildLinearFeedbackIssue(minimalEvent, RECEIVED_AT);

    expect(description).not.toContain("15.1");
    expect(description).not.toContain("darwin-arm64");
    expect(description.split("\n").length).toBeLessThan(withAll.description.split("\n").length);
    expect(description).not.toContain("@");
  });

  it("fences the message so a backtick run inside it cannot close the block", () => {
    const message = "look ``` here ```` and @someone [link](https://x.test)";
    const { description } = buildLinearFeedbackIssue({ ...minimalEvent, message }, RECEIVED_AT);
    const lines = description.split("\n");
    const messageLine = lines.indexOf(message);

    expect(messageLine).toBeGreaterThan(0);
    const fence = lines[messageLine - 1]!;
    expect(fence).toMatch(/^`{5,}$/);
    expect(lines[messageLine + 1]).toBe(fence);
  });

  it("appends caller-supplied extra lines after the diagnostic log (seam for later attachments)", () => {
    const extraLines = ["### Audio", "https://example.test/clip-42"];
    const { description } = buildLinearFeedbackIssue(fullEvent, RECEIVED_AT, { extraLines });

    const logAt = description.indexOf(fullEvent.diagnosticLog!);
    const headingAt = description.indexOf(extraLines[0]!);
    const linkAt = description.indexOf(extraLines[1]!);
    expect(logAt).toBeGreaterThan(-1);
    expect(headingAt).toBeGreaterThan(logAt);
    expect(linkAt).toBeGreaterThan(headingAt);
  });

  it("no extra lines leaves the description identical to the default", () => {
    expect(buildLinearFeedbackIssue(fullEvent, RECEIVED_AT, { extraLines: [] }).description).toBe(
      buildLinearFeedbackIssue(fullEvent, RECEIVED_AT).description,
    );
  });
});

describe("pickIntakeIds", () => {
  it("returns the team's label and Triage state ids", () => {
    expect(pickIntakeIds(lookup(), TEAM_ID)).toEqual({
      ok: true,
      labelId: "label-team",
      stateId: "state-triage",
    });
  });

  it("matches the state name case-insensitively", () => {
    const result = pickIntakeIds(
      lookup({
        team: {
          id: TEAM_ID,
          states: { nodes: [{ id: "state-t", name: LINEAR_TRIAGE_STATE_NAME.toUpperCase() }] },
        },
      }),
      TEAM_ID,
    );
    expect(result).toMatchObject({ ok: true, stateId: "state-t" });
  });

  it("prefers the team's own label over a workspace-wide label of the same name", () => {
    const result = pickIntakeIds(
      lookup({
        issueLabels: {
          nodes: [
            { id: "label-workspace", name: LINEAR_FEEDBACK_LABEL_NAME, team: null },
            { id: "label-team", name: LINEAR_FEEDBACK_LABEL_NAME, team: { id: TEAM_ID } },
          ],
        },
      }),
      TEAM_ID,
    );
    expect(result).toMatchObject({ ok: true, labelId: "label-team" });
  });

  it("falls back to a workspace-wide label and ignores another team's label", () => {
    const result = pickIntakeIds(
      lookup({
        issueLabels: {
          nodes: [
            { id: "label-other-team", name: LINEAR_FEEDBACK_LABEL_NAME, team: { id: "team-other" } },
            { id: "label-workspace", name: LINEAR_FEEDBACK_LABEL_NAME, team: null },
          ],
        },
      }),
      TEAM_ID,
    );
    expect(result).toMatchObject({ ok: true, labelId: "label-workspace" });
  });

  it("reports a missing team", () => {
    expect(pickIntakeIds(lookup({ team: null }), TEAM_ID)).toEqual({ ok: false, missing: "team" });
  });

  it("reports a missing label when only another team has it", () => {
    const result = pickIntakeIds(
      lookup({
        issueLabels: {
          nodes: [{ id: "x", name: LINEAR_FEEDBACK_LABEL_NAME, team: { id: "team-other" } }],
        },
      }),
      TEAM_ID,
    );
    expect(result).toEqual({ ok: false, missing: "label" });
  });

  it("reports a missing Triage state", () => {
    const result = pickIntakeIds(
      lookup({ team: { id: TEAM_ID, states: { nodes: [{ id: "s", name: "Backlog" }] } } }),
      TEAM_ID,
    );
    expect(result).toEqual({ ok: false, missing: "state" });
  });
});

describe("createLinearFeedbackIssue", () => {
  it("resolves ids by name, creates the issue in Triage with the label, and returns id + identifier", async () => {
    const linear = makeLinearFetch();

    const result = await createLinearFeedbackIssue(
      makeEnv(),
      { event: fullEvent, receivedAt: RECEIVED_AT },
      { fetch: linear.fetch },
    );

    expect(result).toEqual({ ok: true, id: "issue-uuid-1", identifier: "SB-123" });
    expect(linear.calls).toHaveLength(2);
    for (const call of linear.calls) {
      expect(call.url).toBe(LINEAR_GRAPHQL_URL);
      expect(call.headers.Authorization).toBe(API_KEY);
    }
    const [lookupCall, createCall] = linear.calls;
    expect(lookupCall!.body.variables).toMatchObject({
      teamId: TEAM_ID,
      labelName: LINEAR_FEEDBACK_LABEL_NAME,
    });
    const expected = buildLinearFeedbackIssue(fullEvent, RECEIVED_AT);
    expect(createCall!.body.variables.input).toEqual({
      teamId: TEAM_ID,
      title: expected.title,
      description: expected.description,
      labelIds: ["label-team"],
      stateId: "state-triage",
    });
  });

  it("passes extra body lines through to the issue description", async () => {
    const linear = makeLinearFetch();

    await createLinearFeedbackIssue(
      makeEnv(),
      { event: minimalEvent, receivedAt: RECEIVED_AT, extraLines: ["extra-seam-line"] },
      { fetch: linear.fetch },
    );

    const input = linear.calls[1]!.body.variables.input as { description: string };
    expect(input.description).toContain("extra-seam-line");
  });

  it.each([
    ["LINEAR_API_KEY", { LINEAR_API_KEY: "" }],
    ["LINEAR_TEAM_ID", { LINEAR_TEAM_ID: undefined }],
  ])("unset %s returns { ok: false } without any network call", async (_name, overrides) => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const linear = makeLinearFetch();

    const result = await createLinearFeedbackIssue(
      makeEnv(overrides),
      { event: fullEvent, receivedAt: RECEIVED_AT },
      { fetch: linear.fetch },
    );

    expect(result).toEqual({ ok: false });
    expect(linear.calls).toHaveLength(0);
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("a non-2xx lookup returns { ok: false } and never creates an issue", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const linear = makeLinearFetch({ lookupResponse: () => new Response("", { status: 401 }) });

    const result = await createLinearFeedbackIssue(
      makeEnv(),
      { event: fullEvent, receivedAt: RECEIVED_AT },
      { fetch: linear.fetch },
    );

    expect(result).toEqual({ ok: false });
    expect(linear.calls).toHaveLength(1);
    errorSpy.mockRestore();
  });

  it("GraphQL errors on a 200 lookup return { ok: false }", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const linear = makeLinearFetch({
      lookupResponse: () => Response.json({ errors: [{ message: "bad" }] }, { status: 200 }),
    });

    const result = await createLinearFeedbackIssue(
      makeEnv(),
      { event: fullEvent, receivedAt: RECEIVED_AT },
      { fetch: linear.fetch },
    );

    expect(result).toEqual({ ok: false });
    expect(linear.calls).toHaveLength(1);
    errorSpy.mockRestore();
  });

  it("a missing label or state returns { ok: false } and never creates an issue", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const linear = makeLinearFetch({
      lookupResponse: () =>
        Response.json({ data: lookup({ issueLabels: { nodes: [] } }) }, { status: 200 }),
    });

    const result = await createLinearFeedbackIssue(
      makeEnv(),
      { event: fullEvent, receivedAt: RECEIVED_AT },
      { fetch: linear.fetch },
    );

    expect(result).toEqual({ ok: false });
    expect(linear.calls).toHaveLength(1);
    errorSpy.mockRestore();
  });

  it.each([
    ["success: false", () => Response.json({ data: { issueCreate: { success: false, issue: null } } })],
    ["a non-2xx create", () => new Response("", { status: 500 })],
    ["GraphQL errors on create", () => Response.json({ errors: [{ message: "nope" }] })],
    ["a non-JSON create body", () => new Response("<html>", { status: 200 })],
  ])("%s returns { ok: false }", async (_label, createResponse) => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const linear = makeLinearFetch({ createResponse });

    const result = await createLinearFeedbackIssue(
      makeEnv(),
      { event: fullEvent, receivedAt: RECEIVED_AT },
      { fetch: linear.fetch },
    );

    expect(result).toEqual({ ok: false });
    errorSpy.mockRestore();
  });

  it.each([
    [new DOMException("secret-bearing detail", "TimeoutError"), "TimeoutError"],
    ["secret-bearing detail", "unknown"],
  ])("a rejecting fetch (%s) returns { ok: false }, does not throw, and logs only the error name", async (thrown, errorName) => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const rejecting = vi.fn(async () => {
      throw thrown;
    }) as unknown as typeof fetch;

    const result = await createLinearFeedbackIssue(
      makeEnv(),
      { event: fullEvent, receivedAt: RECEIVED_AT },
      { fetch: rejecting },
    );

    expect(result).toEqual({ ok: false });
    expect(errorSpy).toHaveBeenCalledWith(expect.any(String), { error: errorName });
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain("secret-bearing detail");
    errorSpy.mockRestore();
  });

  it("never logs the message, reply address, or API key on success or failure", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await createLinearFeedbackIssue(
      makeEnv(),
      { event: fullEvent, receivedAt: RECEIVED_AT },
      { fetch: makeLinearFetch().fetch },
    );
    await createLinearFeedbackIssue(
      makeEnv(),
      { event: fullEvent, receivedAt: RECEIVED_AT },
      { fetch: makeLinearFetch({ createResponse: () => new Response("", { status: 500 }) }).fetch },
    );

    const logged = [...logSpy.mock.calls, ...errorSpy.mock.calls]
      .flat()
      .map((arg) => JSON.stringify(arg))
      .join("\n");
    expect(logged).not.toContain(fullEvent.message);
    expect(logged).not.toContain(fullEvent.contactEmail);
    expect(logged).not.toContain(API_KEY);
    logSpy.mockRestore();
    errorSpy.mockRestore();
  });
});
