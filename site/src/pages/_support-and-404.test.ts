import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { findGlobalPrivacyClaims } from '../lib/packaging-copy';
import { checkNoIosMarketing } from '../../scripts/lib/no-ios-marketing-invariants.mjs';

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
const waitlistSrc = read('../components/WaitlistHome.astro');
const indexSrc = read('./index.astro');
const supportSrc = read('./support.astro');
const notFoundSrc = read('./404.astro');
const legalLayoutSrc = read('../layouts/LegalLayout.astro');
const refundSrc = read('./refund.astro');
const guideSrc = read('./record-your-service.astro');

const markup = (src: string) => src.split('<script>')[0].replace(/^---[\s\S]*?---/, '');

describe('no iPhone and iPad marketing before the App Store release', () => {
  it('keeps the #ios section, its links, the notify form and TestFlight off the marketing pages', () => {
    for (const src of [indexSrc, waitlistSrc, notFoundSrc, supportSrc]) {
      expect(checkNoIosMarketing(markup(src))).toEqual([]);
      expect(src).not.toContain('IosSection');
    }
  });

  it('still helps people who already have the app on /support', () => {
    expect(supportSrc).toMatch(/Settings ▸ Send feedback/);
    expect(supportSrc).toContain('id="microphone"');
  });
});

describe('/support and footers (#1835 AC1)', () => {
  it('sets the footer meta line in sans on every page, so 13px text keeps the footer on one row', () => {
    for (const src of [indexSrc, waitlistSrc, legalLayoutSrc]) {
      expect(src).toMatch(/\.footer-meta \{[^}]*font-family: var\(--font-sans\)/);
    }
  });

  it('keeps the support mailto and holds the walkthrough, permissions, refund and licensing help', () => {
    expect(supportSrc).toContain("const SUPPORT_EMAIL = 'support@soundbuddy.online'");
    expect(supportSrc).toContain('href={`mailto:${SUPPORT_EMAIL}`}');
    for (const id of ['what-it-is', 'contact', 'install-walkthrough', 'microphone', 'refunds', 'licensing']) {
      expect(supportSrc).toContain(`id="${id}"`);
    }
    expect(supportSrc).toContain('href={REFUND_PATH}');
    expect(supportSrc).toMatch(/Privacy &amp; Security ▸ Microphone/);
  });

  it('describes no console link or Local Network permission for the iPhone and iPad app', () => {
    expect(supportSrc).not.toMatch(/console|X32|M32|local network/i);
    expect(supportSrc).not.toContain('id="local-network"');
  });

  it('promises no response time and makes no global privacy claim', () => {
    expect(supportSrc).not.toMatch(/within \d+ (hours?|days?|business)|respond within|response time/i);
    expect(findGlobalPrivacyClaims(supportSrc)).toEqual([]);
  });

  it('does not mention prices or Stripe', () => {
    expect(markup(supportSrc)).not.toMatch(/\$\d|stripe/i);
  });

  it('is linked from every footer and from /refund and /record-your-service', () => {
    for (const src of [indexSrc, waitlistSrc, legalLayoutSrc]) {
      expect(src).toContain('<a href="/support"');
    }
    expect(refundSrc).toContain('<a href="/support">Support page</a>');
    expect(guideSrc).toContain('<a href="/support">Support page</a>');
  });
});

describe('404 page (#1835 AC2)', () => {
  it('is noindex, has no last-updated line, and links home and to support', () => {
    expect(notFoundSrc).toContain('noindex');
    expect(notFoundSrc).not.toContain('updated=');
    expect(notFoundSrc).toContain('href="/"');
    expect(notFoundSrc).toContain('href="/support"');
    expect(legalLayoutSrc).toContain('{updated && <p class="legal-updated mono">Last updated {updated}</p>}');
  });
});
