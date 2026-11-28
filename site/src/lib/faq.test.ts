import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { GUARANTEE_WINDOW_DAYS, REFUND_PATH } from './guarantee';
import { CORE_OBJECTION_IDS, FAQ_ENTRIES, FREE_TIER_FAQ_ENTRY, WAITLIST_FAQ_ENTRIES, WAITLIST_FAQ_IDS } from './faq';
import { FREE_TIER_LISTED } from './packaging-copy';

const indexAstroPath = fileURLToPath(new URL('../pages/index.astro', import.meta.url));
const indexAstroSource = readFileSync(indexAstroPath, 'utf8');
const supportAstroSource = readFileSync(fileURLToPath(new URL('../pages/support.astro', import.meta.url)), 'utf8');

function resolveHref(href: string) {
  if (href.startsWith('#')) return true;
  const [pathPart] = href.split('#');
  const pagePath = fileURLToPath(new URL(`../pages${pathPart}.astro`, import.meta.url));
  return existsSync(pagePath);
}

describe('FAQ_ENTRIES', () => {
  it('has exactly 7 entries while the Free tier is unlisted', () => {
    expect(FREE_TIER_LISTED).toBe(false);
    expect(FAQ_ENTRIES).toHaveLength(7);
  });

  it('every id is unique', () => {
    const ids = FAQ_ENTRIES.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('every entry has a non-empty question ending in "?" and at least one non-empty answer paragraph', () => {
    for (const entry of FAQ_ENTRIES) {
      expect(entry.question.length).toBeGreaterThan(0);
      expect(entry.question.endsWith('?')).toBe(true);
      expect(entry.answer.length).toBeGreaterThan(0);
      for (const paragraph of entry.answer) {
        expect(paragraph.length).toBeGreaterThan(0);
      }
    }
  });

  it('every link.href is an in-page anchor or a page that exists on disk', () => {
    for (const entry of FAQ_ENTRIES) {
      if (!entry.link) continue;
      expect(resolveHref(entry.link.href)).toBe(true);
    }
  });
});

describe('CORE_OBJECTION_IDS', () => {
  it('are the first three entries, in order', () => {
    expect(CORE_OBJECTION_IDS).toEqual(['privacy', 'unsigned-install', 'ai']);
    expect(FAQ_ENTRIES.slice(0, 3).map((e) => e.id)).toEqual([...CORE_OBJECTION_IDS]);
  });
});

describe('refund entry', () => {
  it("derives from GUARANTEE_WINDOW_DAYS and REFUND_PATH, so it can't drift", () => {
    const refund = FAQ_ENTRIES.find((e) => e.id === 'refund');
    expect(refund).toBeDefined();
    expect(refund!.answer.join(' ')).toContain(`${GUARANTEE_WINDOW_DAYS}-day`);
    expect(refund!.link?.href).toBe(REFUND_PATH);
  });
});

describe('install entry (signed, #1234)', () => {
  it('mentions Developer ID and notarized, never Gatekeeper/Open Anyway/xattr, and links to /support#install-walkthrough', () => {
    const entry = FAQ_ENTRIES.find((e) => e.id === 'unsigned-install');
    expect(entry).toBeDefined();
    const text = entry!.answer.join(' ');
    expect(text).toContain('Developer ID');
    expect(text).toContain('notarized');
    expect(text).not.toMatch(/Open Anyway|Gatekeeper|xattr/);
    expect(entry!.link?.href).toBe('/support#install-walkthrough');
  });
});

describe('ai entry', () => {
  it('asks whether Sound Buddy uses AI and answers that the engine computes every number', () => {
    const entry = FAQ_ENTRIES.find((e) => e.id === 'ai');
    expect(entry).toBeDefined();
    expect(entry!.question).toBe('Does Sound Buddy use AI?');
    const text = entry!.answer.join(' ');
    expect(text.startsWith('No. Every grade and metric is computed by the analysis engine.')).toBe(true);
    expect(text).toContain('off by default');
  });

  it('no longer mentions Ollama, an API key, or an AI narrative', () => {
    const entry = FAQ_ENTRIES.find((e) => e.id === 'ai')!;
    const text = [entry.question, ...entry.answer].join(' ');
    expect(text).not.toMatch(/Ollama|API key|narrative/i);
  });
});

describe('Free tier is unlisted until prod sign-in works (#1833, #1834)', () => {
  it('keeps the free-tier entry out of FAQ_ENTRIES', () => {
    expect(FAQ_ENTRIES.some((e) => e.id === 'free-tier')).toBe(false);
  });

  it('keeps the free-tier copy restorable behind FREE_TIER_LISTED', () => {
    expect(FREE_TIER_FAQ_ENTRY.id).toBe('free-tier');
    expect(FREE_TIER_FAQ_ENTRY.answer.join(' ')).toContain('5 recordings a month');
  });

  it('no listed entry mentions the Free tier, uploads, or our server', () => {
    for (const entry of FAQ_ENTRIES) {
      const text = [entry.question, ...entry.answer].join(' ');
      expect(text).not.toMatch(/\bFree\b|uploads? a month|up to \d+ a month|our server|free account/);
    }
  });
});

describe('requirements entry', () => {
  it('drops the unmeasured disk-size line', () => {
    const text = FAQ_ENTRIES.find((e) => e.id === 'requirements')!.answer.join(' ');
    expect(text).toContain('Apple Silicon');
    expect(text).not.toMatch(/GB|disk/i);
  });
});

describe('offline entry', () => {
  it('scopes "never expires" to Founding and says subscription keys renew online', () => {
    const text = FAQ_ENTRIES.find((e) => e.id === 'offline')!.answer.join(' ');
    expect(text).toContain("The Mac app doesn't need an account.");
    expect(text).toContain('Founding licenses work offline and never expire.');
    expect(text).toContain('Monthly and annual keys renew over the internet and lapse if you stop paying.');
    expect(text).not.toContain('a paid license key is checked offline and never expires');
  });
});

describe('index.astro anchors referenced by the FAQ', () => {
  it('#pricing and #faq exist in the source, and the walkthrough link points at /support', () => {
    expect(indexAstroSource).toContain('id="pricing"');
    expect(indexAstroSource).toContain('id="faq"');
    expect(indexAstroSource).toContain('href="/support#install-walkthrough"');
    expect(indexAstroSource).not.toContain('id="install-walkthrough"');
  });

  it('the moved #install-walkthrough lives on /support', () => {
    expect(supportAstroSource).toContain('id="install-walkthrough"');
  });
});

describe('copy-drift guard', () => {
  it('index.astro imports FAQ content from the lib module instead of hardcoding it', () => {
    expect(indexAstroSource).toContain("from '../lib/faq'");
  });

  it('index.astro does not hardcode FAQ question copy', () => {
    expect(indexAstroSource).not.toContain("Is my church's audio really private?");
    expect(indexAstroSource).not.toContain('Is the app signed by Apple?');
  });

  it('index.astro walkthrough copy no longer instructs a Gatekeeper override', () => {
    expect(indexAstroSource).not.toMatch(/Open Anyway|xattr -dr/);
  });
});

describe('WAITLIST_FAQ_IDS', () => {
  it('is cost, privacy, launch-timing, in order', () => {
    expect(WAITLIST_FAQ_IDS).toEqual(['cost', 'privacy', 'launch-timing']);
  });
});

describe('WAITLIST_FAQ_ENTRIES', () => {
  it('has exactly 3 entries matching WAITLIST_FAQ_IDS, in order', () => {
    expect(WAITLIST_FAQ_ENTRIES).toHaveLength(3);
    expect(WAITLIST_FAQ_ENTRIES.map((e) => e.id)).toEqual([...WAITLIST_FAQ_IDS]);
  });

  it('every entry has a non-empty question ending in "?" and at least one non-empty answer paragraph', () => {
    for (const entry of WAITLIST_FAQ_ENTRIES) {
      expect(entry.question.length).toBeGreaterThan(0);
      expect(entry.question.endsWith('?')).toBe(true);
      expect(entry.answer.length).toBeGreaterThan(0);
      for (const paragraph of entry.answer) {
        expect(paragraph.length).toBeGreaterThan(0);
      }
    }
  });

  it('states the current prices and trial', () => {
    const text = WAITLIST_FAQ_ENTRIES.find((e) => e.id === 'cost')!.answer.join(' ');
    for (const phrase of ['$199', '10 churches', '$9/month', '$79/year', '14-day']) expect(text).toContain(phrase);
  });

  it('drops the Free-in-the-browser line from the cost answer', () => {
    const text = WAITLIST_FAQ_ENTRIES.find((e) => e.id === 'cost')!.answer.join(' ');
    expect(text).not.toMatch(/Free runs in the browser|free in the browser/i);
  });
});
