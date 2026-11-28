import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { findGlobalPrivacyClaims } from '../lib/packaging-copy';
import { checkIosSectionInvariants, IOS_TESTFLIGHT_LINE } from '../../scripts/lib/ios-section-invariants.mjs';

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
const iosSrc = read('./IosSection.astro');
const waitlistSrc = read('./WaitlistHome.astro');
const indexSrc = read('../pages/index.astro');
const supportSrc = read('../pages/support.astro');
const notFoundSrc = read('../pages/404.astro');
const legalLayoutSrc = read('../layouts/LegalLayout.astro');
const browserSrc = read('../pages/browser.astro');
const refundSrc = read('../pages/refund.astro');
const guideSrc = read('../pages/record-your-service.astro');

const markup = (src: string) => src.split('<script>')[0].replace(/^---[\s\S]*?---/, '');
const consent = (src: string) => src.match(/<p class="waitlist-consent">([\s\S]*?)<\/p>/)?.[1].replace(/\s+/g, ' ').trim();

describe('IosSection markup passes the #ios guard (#1835 AC3)', () => {
  it('has the TestFlight line and no price, Pro, Stripe, App Store promise, date or armed feature', () => {
    expect(markup(iosSrc)).toContain(IOS_TESTFLIGHT_LINE);
    expect(checkIosSectionInvariants(markup(iosSrc))).toEqual([]);
  });

  it('lists Analyze, Mix and Agent and says the console link is beta and changes nothing', () => {
    for (const tab of ['<strong>Analyze</strong>', '<strong>Mix</strong>', '<strong>Agent</strong>']) {
      expect(iosSrc).toContain(tab);
    }
    expect(iosSrc).toMatch(/console link for the X32 and M32 is in beta/);
    expect(iosSrc).toMatch(/does not change anything on the desk/);
    expect(iosSrc).toMatch(/suggestion only/);
  });

  it('makes no global privacy claim', () => {
    expect(findGlobalPrivacyClaims(iosSrc)).toEqual([]);
  });
});

describe('Get notified form reuses the waitlist form contract (#1835 AC3)', () => {
  it('uses the exact consent copy of the existing waitlist form', () => {
    expect(consent(iosSrc)).toBeDefined();
    expect(consent(iosSrc)).toBe(consent(waitlistSrc));
  });

  it('submits through the shared submitWaitlist helper, so it POSTs to /api/waitlist', () => {
    expect(iosSrc).toContain("import { submitWaitlist } from '../lib/waitlist-form'");
    expect(iosSrc).toContain('submitWaitlist(fetch, email, churchName, form.dataset.successMessage)');
    expect(waitlistSrc).toContain('submitWaitlist(fetch, email, churchName)');
  });

  it('only has the two fields the endpoint accepts and no action attribute', () => {
    const names = [...iosSrc.matchAll(/\bname="([^"]+)"/g)].map((m) => m[1]);
    expect(names).toEqual(['email', 'churchName']);
    expect(iosSrc).not.toMatch(/<form[^>]*\baction=/);
  });

  it('avoids the waitlist-only markers the live-parity guard bans', () => {
    expect(iosSrc).not.toMatch(/data-waitlist|id="waitlist-email"|Join the waitlist|Coming soon\./);
  });
});

describe('the iOS section is placed outside pricing (#1835 AC3)', () => {
  it('renders on the live homepage before #pricing and in the waitlist homepage', () => {
    const iosIdx = indexSrc.indexOf('<IosSection />');
    expect(iosIdx).toBeGreaterThan(-1);
    expect(iosIdx).toBeLessThan(indexSrc.indexOf('id="pricing"'));
    expect(waitlistSrc).toContain('<IosSection />');
  });
});

describe('/support and footers (#1835 AC1)', () => {
  it('keeps the support mailto and holds the walkthrough, permissions, refund and licensing help', () => {
    expect(supportSrc).toContain("const SUPPORT_EMAIL = 'support@soundbuddy.online'");
    expect(supportSrc).toContain('href={`mailto:${SUPPORT_EMAIL}`}');
    for (const id of ['what-it-is', 'contact', 'install-walkthrough', 'microphone', 'local-network', 'refunds', 'licensing']) {
      expect(supportSrc).toContain(`id="${id}"`);
    }
    expect(supportSrc).toContain('href={REFUND_PATH}');
    expect(supportSrc).toMatch(/Privacy &amp; Security ▸ Microphone/);
    expect(supportSrc).toMatch(/Privacy &amp; Security ▸ Local Network/);
  });

  it('promises no response time and makes no global privacy claim', () => {
    expect(supportSrc).not.toMatch(/within \d+ (hours?|days?|business)|respond within|response time/i);
    expect(findGlobalPrivacyClaims(supportSrc)).toEqual([]);
  });

  it('does not mention prices or Stripe', () => {
    expect(markup(supportSrc)).not.toMatch(/\$\d|stripe/i);
  });

  it('is linked from every footer and from /refund and /record-your-service', () => {
    for (const src of [indexSrc, waitlistSrc, legalLayoutSrc, browserSrc]) {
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
