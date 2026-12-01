import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import {
  checkFoundingCheckoutConfig as checkConfig,
  FOUNDING_CHECKOUT_ENV_VAR,
  FOUNDING_CHECKOUT_ROUTE_URL,
} from './founding-checkout-config.mjs';
import { PLACEHOLDER_FOUNDING_URL } from './live-parity.mjs';

const checkFoundingCheckoutConfig = (env) => checkConfig({ PUBLIC_PRO_MONTHLY_CHECKOUT_URL: 'https://buy.stripe.com/test_monthly', PUBLIC_PRO_ANNUAL_CHECKOUT_URL: 'https://buy.stripe.com/test_annual', ...env });

describe('checkFoundingCheckoutConfig', () => {
  it('passes in waitlist mode (unset) regardless of the URL', () => {
    expect(checkFoundingCheckoutConfig({})).toEqual([]);
  });

  it('passes in waitlist mode (explicit "waitlist") regardless of the URL', () => {
    expect(checkFoundingCheckoutConfig({ PUBLIC_SITE_MODE: 'waitlist' })).toEqual([]);
  });

  it('passes for an unrecognized mode value (same fail-safe rule as resolveSiteMode)', () => {
    expect(checkFoundingCheckoutConfig({ PUBLIC_SITE_MODE: '  garbage ' })).toEqual([]);
  });

  it('flags a missing PUBLIC_FOUNDING_CHECKOUT_URL in live mode', () => {
    const problems = checkFoundingCheckoutConfig({ PUBLIC_SITE_MODE: 'live' });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(FOUNDING_CHECKOUT_ENV_VAR);
    expect(problems[0]).toContain('worker/docs/live-provisioning.md §8');
  });

  it('flags an empty-string PUBLIC_FOUNDING_CHECKOUT_URL in live mode', () => {
    const problems = checkFoundingCheckoutConfig({ PUBLIC_SITE_MODE: 'live', PUBLIC_FOUNDING_CHECKOUT_URL: '' });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(FOUNDING_CHECKOUT_ENV_VAR);
  });

  it('flags a whitespace-only PUBLIC_FOUNDING_CHECKOUT_URL in live mode', () => {
    const problems = checkFoundingCheckoutConfig({ PUBLIC_SITE_MODE: 'live', PUBLIC_FOUNDING_CHECKOUT_URL: '   ' });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(FOUNDING_CHECKOUT_ENV_VAR);
  });

  it('flags the placeholder URL in live mode', () => {
    const problems = checkFoundingCheckoutConfig({
      PUBLIC_SITE_MODE: 'live',
      PUBLIC_FOUNDING_CHECKOUT_URL: PLACEHOLDER_FOUNDING_URL,
    });
    expect(problems).toHaveLength(1);
    expect(problems[0].toLowerCase()).toContain('placeholder');
  });

  it('flags an http (non-https) Payment Link', () => {
    const value = 'http://buy.stripe.com/abc';
    const problems = checkFoundingCheckoutConfig({ PUBLIC_SITE_MODE: 'live', PUBLIC_FOUNDING_CHECKOUT_URL: value });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(FOUNDING_CHECKOUT_ENV_VAR);
  });

  it('flags a non-Stripe host', () => {
    const value = 'https://example.com/pay';
    const problems = checkFoundingCheckoutConfig({ PUBLIC_SITE_MODE: 'live', PUBLIC_FOUNDING_CHECKOUT_URL: value });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(FOUNDING_CHECKOUT_ENV_VAR);
  });

  it('flags a URL carrying credentials', () => {
    const value = 'https://user:pw@buy.stripe.com/abc';
    const problems = checkFoundingCheckoutConfig({ PUBLIC_SITE_MODE: 'live', PUBLIC_FOUNDING_CHECKOUT_URL: value });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(FOUNDING_CHECKOUT_ENV_VAR);
  });

  it('flags an unparseable URL', () => {
    const value = 'not a url';
    const problems = checkFoundingCheckoutConfig({ PUBLIC_SITE_MODE: 'live', PUBLIC_FOUNDING_CHECKOUT_URL: value });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(FOUNDING_CHECKOUT_ENV_VAR);
  });

  it('passes for the Worker founding-checkout route (trimmed)', () => {
    const problems = checkFoundingCheckoutConfig({
      PUBLIC_SITE_MODE: 'live',
      PUBLIC_FOUNDING_CHECKOUT_URL: ` ${FOUNDING_CHECKOUT_ROUTE_URL} `,
    });
    expect(problems).toEqual([]);
  });

  it('the route is the Worker endpoint on the production origin', () => {
    expect(FOUNDING_CHECKOUT_ROUTE_URL).toBe('https://soundbuddy.online/api/stripe/founding-checkout');
  });

  it('flags a live Founding Payment Link: Stripe\'s link limit must not cap Founding, our count does', () => {
    const problems = checkFoundingCheckoutConfig({
      PUBLIC_SITE_MODE: 'live',
      PUBLIC_FOUNDING_CHECKOUT_URL: 'https://buy.stripe.com/eVq28refH1f46VadbYawo00',
    });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(FOUNDING_CHECKOUT_ENV_VAR);
    expect(problems[0]).toContain(FOUNDING_CHECKOUT_ROUTE_URL);
  });

  for (const value of [
    'http://soundbuddy.online/api/stripe/founding-checkout',
    'https://evil.example/api/stripe/founding-checkout',
    'https://soundbuddy.online/api/stripe/founding-count',
    'https://soundbuddy.online/api/stripe/founding-checkout?x=1',
    'https://user:pw@soundbuddy.online/api/stripe/founding-checkout',
    '/api/stripe/founding-checkout',
  ]) {
    it(`flags a near-miss of the route: ${value}`, () => {
      const problems = checkFoundingCheckoutConfig({ PUBLIC_SITE_MODE: 'live', PUBLIC_FOUNDING_CHECKOUT_URL: value });
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain(FOUNDING_CHECKOUT_ENV_VAR);
    });
  }

  it('the committed production env points Founding at the route and passes the live check', () => {
    const envPath = fileURLToPath(new URL('../../.env.production', import.meta.url));
    const env = parseEnv(readFileSync(envPath, 'utf8'));
    expect(env.PUBLIC_FOUNDING_CHECKOUT_URL).toBe(FOUNDING_CHECKOUT_ROUTE_URL);
    expect(checkConfig(env)).toEqual([]);
  });

  it('passes for a test-mode buy.stripe.com link (AC1 + CI need test links to pass)', () => {
    const problems = checkFoundingCheckoutConfig({
      PUBLIC_SITE_MODE: 'live',
      PUBLIC_FOUNDING_CHECKOUT_URL: 'https://buy.stripe.com/test_abc',
    });
    expect(problems).toEqual([]);
  });

  it('treats padded mode (" live ") as live', () => {
    const problems = checkFoundingCheckoutConfig({ PUBLIC_SITE_MODE: ' live ' });
    expect(problems).toHaveLength(1);
  });
});
describe('Pro checkout preflight', () => {
  const valid = { PUBLIC_SITE_MODE: 'live', PUBLIC_FOUNDING_CHECKOUT_URL: 'https://buy.stripe.com/test_founding', PUBLIC_PRO_MONTHLY_CHECKOUT_URL: 'https://buy.stripe.com/test_monthly', PUBLIC_PRO_ANNUAL_CHECKOUT_URL: 'https://buy.stripe.com/test_annual' };
  for (const [key, placeholder] of [['PUBLIC_PRO_MONTHLY_CHECKOUT_URL', 'https://buy.stripe.com/sound-buddy-pro-monthly'], ['PUBLIC_PRO_ANNUAL_CHECKOUT_URL', 'https://buy.stripe.com/sound-buddy-pro-annual']]) {
    for (const value of [undefined, placeholder, 'https://example.com/pay']) {
      it(`rejects ${key} = ${value}`, () => {
        expect(checkFoundingCheckoutConfig({ ...valid, [key]: value }).join(' ')).toContain(key);
      });
    }
  }
  it('accepts test links', () => expect(checkFoundingCheckoutConfig(valid)).toEqual([]));
});
