import { describe, expect, it } from "vitest";
import {
  computeUsageFunnel,
  weeklyUsageFunnels,
  FUNNEL_WINDOW_DAYS,
  type FunnelEvent,
} from "./usage-funnel";

const END = new Date("2026-11-30T00:00:00.000Z");
const IN_WINDOW = "2026-11-20T10:00:00.000Z";
const RATE_EPSILON = 1e-9;

let installCounter = 0;
function install(): string {
  installCounter += 1;
  return `00000000-0000-4000-8000-${String(installCounter).padStart(12, "0")}`;
}

function ev(
  installId: string,
  name: string,
  occurredAt: string,
  props?: Record<string, string | boolean>,
  receivedAt: string = IN_WINDOW,
): FunnelEvent {
  return { name, installId, occurredAt, receivedAt, ...(props ? { props } : {}) };
}

const H1 = "2026-11-20T10:00:00Z";
const H2 = "2026-11-20T11:00:00Z";
const H3 = "2026-11-20T12:00:00Z";

describe("computeUsageFunnel", () => {
  it("counts each step in distinct installs and computes step rates", () => {
    const a = install(); // active only
    const b = install(); // coached, no change
    const c = install(); // coached + same-band change
    const d = install(); // full funnel
    const events = [
      ev(a, "app_opened", H1),
      ev(a, "app_opened", H2),
      ev(b, "coaching_shown", H1, { category: "tonal", band: "bass" }),
      ev(c, "coaching_shown", H1, { category: "tonal", band: "mid" }),
      ev(c, "eq_change", H2, { band: "mid", source: "coaching" }),
      ev(d, "coaching_shown", H1, { category: "tonal", band: "high_mid" }),
      ev(d, "eq_change", H2, { band: "high_mid", source: "manual" }),
      ev(d, "eq_moved_toward_target", H3, { band: "high_mid", value: true }),
    ];

    const funnel = computeUsageFunnel(events, END);

    expect(funnel.activeInstalls).toBe(4);
    expect(funnel.coachingShown).toBe(3);
    expect(funnel.eqChangeSameBand).toBe(2);
    expect(funnel.movedTowardTarget).toBe(1);
    expect(funnel.rates.coachingShownOfActive).toBeCloseTo(3 / 4, 9);
    expect(funnel.rates.eqChangeOfCoached).toBeCloseTo(2 / 3, 9);
    expect(funnel.rates.movedOfChanged).toBeCloseTo(1 / 2, 9);
    expect(funnel.rates.movedOfActive).toBeCloseTo(1 / 4, 9);
    expect(funnel.windowDays).toBe(FUNNEL_WINDOW_DAYS);
    expect(funnel.windowEnd).toBe(END.toISOString());
    expect(funnel.windowStart).toBe("2026-11-02T00:00:00.000Z");
  });

  it("an eq_change on a different band than the coaching does not count", () => {
    const a = install();
    const funnel = computeUsageFunnel(
      [
        ev(a, "coaching_shown", H1, { category: "tonal", band: "bass" }),
        ev(a, "eq_change", H2, { band: "presence", source: "manual" }),
        ev(a, "eq_moved_toward_target", H3, { band: "presence", value: true }),
      ],
      END,
    );
    expect(funnel.coachingShown).toBe(1);
    expect(funnel.eqChangeSameBand).toBe(0);
    expect(funnel.movedTowardTarget).toBe(0);
  });

  it("an eq_change before the coaching was shown does not count; same hour does", () => {
    const early = install();
    const sameHour = install();
    const funnel = computeUsageFunnel(
      [
        ev(early, "eq_change", H1, { band: "mid", source: "manual" }),
        ev(early, "coaching_shown", H2, { category: "tonal", band: "mid" }),
        ev(sameHour, "coaching_shown", H2, { category: "tonal", band: "mid" }),
        ev(sameHour, "eq_change", H2, { band: "mid", source: "coaching" }),
      ],
      END,
    );
    expect(funnel.coachingShown).toBe(2);
    expect(funnel.eqChangeSameBand).toBe(1);
  });

  it("moved_toward_target=false, or one before the qualifying change, does not count", () => {
    const notToward = install();
    const beforeChange = install();
    const funnel = computeUsageFunnel(
      [
        ev(notToward, "coaching_shown", H1, { category: "tonal", band: "mid" }),
        ev(notToward, "eq_change", H2, { band: "mid", source: "coaching" }),
        ev(notToward, "eq_moved_toward_target", H3, { band: "mid", value: false }),
        ev(beforeChange, "coaching_shown", H1, { category: "tonal", band: "mid" }),
        ev(beforeChange, "eq_moved_toward_target", H1, { band: "mid", value: true }),
        ev(beforeChange, "eq_change", H2, { band: "mid", source: "coaching" }),
      ],
      END,
    );
    expect(funnel.eqChangeSameBand).toBe(2);
    expect(funnel.movedTowardTarget).toBe(0);
  });

  it("a broadband (clipping) coaching card counts as coached but never matches an EQ band", () => {
    const a = install();
    const funnel = computeUsageFunnel(
      [
        ev(a, "coaching_shown", H1, { category: "clipping", band: "broadband" }),
        ev(a, "eq_change", H2, { band: "mid", source: "manual" }),
      ],
      END,
    );
    expect(funnel.coachingShown).toBe(1);
    expect(funnel.eqChangeSameBand).toBe(0);
  });

  it("only events received inside the trailing window count (start exclusive, end inclusive)", () => {
    const inside = install();
    const atEnd = install();
    const atStart = install();
    const after = install();
    const funnel = computeUsageFunnel(
      [
        ev(inside, "app_opened", H1),
        ev(atEnd, "app_opened", H1, undefined, END.toISOString()),
        ev(atStart, "app_opened", H1, undefined, "2026-11-02T00:00:00.000Z"),
        ev(after, "app_opened", H1, undefined, "2026-11-30T00:00:00.001Z"),
      ],
      END,
    );
    expect(funnel.activeInstalls).toBe(2);
  });

  it("an event received outside the window cannot complete a funnel step", () => {
    const a = install();
    const funnel = computeUsageFunnel(
      [
        ev(a, "coaching_shown", H1, { category: "tonal", band: "mid" }, "2026-10-01T00:00:00.000Z"),
        ev(a, "eq_change", H2, { band: "mid", source: "coaching" }),
      ],
      END,
    );
    expect(funnel.activeInstalls).toBe(1);
    expect(funnel.coachingShown).toBe(0);
  });

  it("no events → zero counts and null rates (never a divide-by-zero)", () => {
    const funnel = computeUsageFunnel([], END);
    expect(funnel.activeInstalls).toBe(0);
    expect(funnel.rates).toEqual({
      coachingShownOfActive: null,
      eqChangeOfCoached: null,
      movedOfChanged: null,
      movedOfActive: null,
    });
  });

  it("uses the earliest coaching per band when an install sees it more than once", () => {
    const a = install();
    const funnel = computeUsageFunnel(
      [
        ev(a, "coaching_shown", H3, { category: "tonal", band: "mid" }),
        ev(a, "coaching_shown", H1, { category: "tonal", band: "mid" }),
        ev(a, "coaching_shown", H3, { category: "tonal", band: "mid" }),
        ev(a, "eq_change", H2, { band: "mid", source: "manual" }),
      ],
      END,
    );
    expect(funnel.eqChangeSameBand).toBe(1);
  });

  it("an event missing its band prop is ignored for band matching", () => {
    const a = install();
    const funnel = computeUsageFunnel(
      [
        ev(a, "coaching_shown", H1, { category: "tonal", band: "mid" }),
        ev(a, "eq_change", H2),
      ],
      END,
    );
    expect(funnel.coachingShown).toBe(1);
    expect(funnel.eqChangeSameBand).toBe(0);
  });

  it("honors a custom window length", () => {
    const a = install();
    const funnel = computeUsageFunnel([ev(a, "app_opened", H1)], END, 7);
    expect(funnel.windowStart).toBe("2026-11-23T00:00:00.000Z");
    expect(funnel.activeInstalls).toBe(0);
  });
});

describe("weeklyUsageFunnels", () => {
  it("returns one trailing-window snapshot per week, newest first", () => {
    const a = install();
    const b = install();
    const events = [
      ev(a, "app_opened", H1, undefined, "2026-11-29T00:00:00.000Z"),
      ev(b, "app_opened", H1, undefined, "2026-11-01T00:00:00.000Z"),
    ];

    const weeks = weeklyUsageFunnels(events, END, 2);

    expect(weeks).toHaveLength(2);
    expect(weeks[0].windowEnd).toBe(END.toISOString());
    expect(weeks[0].activeInstalls).toBe(1);
    expect(weeks[1].windowEnd).toBe("2026-11-23T00:00:00.000Z");
    expect(weeks[1].activeInstalls).toBe(1);
    expect(Math.abs((weeks[1].rates.coachingShownOfActive ?? -1) - 0)).toBeLessThan(RATE_EPSILON);
  });
});
