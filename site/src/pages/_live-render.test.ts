import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { findGlobalPrivacyClaims } from '../lib/packaging-copy';
import { check404Page, checkRedirects } from '../../scripts/lib/routing-invariants.mjs';
import { checkNoIosMarketing } from '../../scripts/lib/no-ios-marketing-invariants.mjs';

const STALE_AI_CLAIMS = /Ollama|AI analyst|(?<!no )API key|AI you already have/i;
const FREE_TIER_CLAIMS = /uploads a month|Browser Lite|href="\/browser|Start free|Try it free|free in your browser|\$0|free account/i;
const STRETCHED_CLAIMS = /forever|Two months free|every channel, every week|5 GB|18 ch\b/i;

function metaDescription(html: string): string {
  return html.match(/<meta name="description" content="([^"]*)"/)?.[1] ?? '';
}

it('renders all live checkout links and only shipped features', () => {
  const root = fileURLToPath(new URL('../..', import.meta.url));
  const outDir = 'dist-live-render-test';
  try {
    execFileSync(process.execPath, ['node_modules/astro/bin/astro.mjs', 'build', '--outDir', outDir], {
      cwd: root,
      env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('PUBLIC_'))),
      stdio: 'pipe',
    });
    const html = readFileSync(`${root}/${outDir}/index.html`, 'utf8');
    // Founding stays on the live Payment Link from .env.production until the
    // follow-up PR switches it to the Worker route (ADR 0170), so the site
    // works whether or not the new Worker is deployed yet.
    expect(html).toMatch(/<a\b[^>]*href="https:\/\/buy\.stripe\.com\/eVq28refH1f46VadbYawo00"[^>]*>\s*Buy Founding Lifetime/);
    expect(html).not.toContain('soundbuddy.online/api/stripe/founding-checkout');
    expect(html).toMatch(/<a\b[^>]*href="https:\/\/buy\.stripe\.com\/aFacN52wZe1Q2EUc7Uawo03"[^>]*>\s*Buy Pro Monthly/);
    expect(html).toMatch(/<a\b[^>]*href="https:\/\/buy\.stripe\.com\/eVqdR93B39LA1AQfk6awo04"[^>]*>\s*Buy Pro Annual/);
    // One button style for the one purchase action, and one shared SVG check.
    const buyLinks = html.match(/<a\b[^>]*>\s*Buy [^<]+<\/a>/g) ?? [];
    expect(buyLinks).toHaveLength(3);
    for (const link of buyLinks) expect(link).toContain('btn-primary');
    const featureRows = html.match(/<ul class="tier-features"[\s\S]*?<\/ul>/g)?.join('').match(/<li\b[\s\S]*?<\/li>/g) ?? [];
    expect(featureRows.length).toBeGreaterThan(0);
    for (const row of featureRows) expect(row).toContain('class="check-icon"');
    expect(html).not.toMatch(/[✓→]/);
    expect(html).not.toMatch(/multitrack|8 to 32 channels|32-channel capture|per-strip stems|virtual soundcheck|AI analyst|channel groups|\brigs\b/i);
    expect(html).not.toMatch(STALE_AI_CLAIMS);
    expect(html).not.toMatch(FREE_TIER_CLAIMS);
    expect(html).not.toMatch(STRETCHED_CLAIMS);
    // #1836: the report-card section shows a real app capture, visibly
    // captioned, in place of the hand-built sample card.
    expect(html).not.toContain('aria-label="Sample report card"');
    expect(html).toMatch(/id="report-card"[\s\S]*?<figure\b[\s\S]*?<img\b[\s\S]*?<figcaption[^>]*>[^<]+<\/figcaption>/);
    expect(metaDescription(html).length).toBeGreaterThan(40);
    expect(metaDescription(html)).not.toMatch(/locally|full workflow|browser/i);

    // Apps only: there is no built /browser page — the path 301s home.
    expect(existsSync(`${root}/${outDir}/browser/index.html`)).toBe(false);
    expect(existsSync(`${root}/${outDir}/browser.html`)).toBe(false);
    const redirects = readFileSync(`${root}/${outDir}/_redirects`, 'utf8');
    expect(redirects).toMatch(/^\/browser\s+\/\s+301\s*$/m);
    expect(redirects).toMatch(/^\/browser\/\s+\/\s+301\s*$/m);

    const privacy = readFileSync(`${root}/${outDir}/privacy/index.html`, 'utf8');
    expect(findGlobalPrivacyClaims(metaDescription(privacy))).toEqual([]);
    expect(privacy).not.toMatch(/local-first/i);
    expect(privacy).not.toMatch(STALE_AI_CLAIMS);
    expect(privacy).not.toMatch(FREE_TIER_CLAIMS);

    const terms = readFileSync(`${root}/${outDir}/terms/index.html`, 'utf8');
    expect(terms).toContain('Sound Buddy: the Mac app and the iPhone/iPad app, made by On PAR Dev');
    expect(terms).toMatch(/The Mac app is free to download and starts with a 14-day Pro trial\.\s+Pro features need a license\s+key\./);
    expect(terms).not.toMatch(/free to download and use on the free tier|Browser Lite/);
    expect(terms).not.toMatch(FREE_TIER_CLAIMS);

    expect(checkNoIosMarketing(html)).toEqual([]);
    expect(html).toContain('href="/support#install-walkthrough"');
    expect(html).not.toContain('href="mailto:support@soundbuddy.online">Support');

    const support = readFileSync(`${root}/${outDir}/support/index.html`, 'utf8');
    expect(support).toContain('href="mailto:support@soundbuddy.online"');
    expect(support).toContain('id="install-walkthrough"');
    expect(support).not.toMatch(STALE_AI_CLAIMS);
    expect(support).not.toMatch(FREE_TIER_CLAIMS);

    const notFound = readFileSync(`${root}/${outDir}/404.html`, 'utf8');
    const homeH1 = (html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/)?.[1] ?? '').replace(/<[^>]+>/g, '').trim();
    expect(homeH1.length).toBeGreaterThan(0);
    expect(check404Page(notFound, homeH1)).toEqual([]);
    expect(checkRedirects(readFileSync(`${root}/${outDir}/_redirects`, 'utf8'))).toEqual([]);
    expect(readFileSync(`${root}/${outDir}/robots.txt`, 'utf8')).toContain('User-agent: *');
  } finally {
    rmSync(`${root}/${outDir}`, { recursive: true, force: true });
  }
}, 60000);
