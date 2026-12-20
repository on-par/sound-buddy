import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// /mac is the page the iOS app's Settings > About links to. App Store
// guidelines 3.1.1 / 3.1.3: a page linked from the iOS app may inform but
// must not sell or steer to a purchase. These are invariants on the page
// source, not pinned sentences.
const macPath = fileURLToPath(new URL('./mac.astro', import.meta.url));
const macSrc = existsSync(macPath) ? readFileSync(macPath, 'utf8') : '';
const body = macSrc.replace(/^---[\s\S]*?---/, '');

describe('/mac info page (iOS app link target)', () => {
  it('exists and uses the shared legal layout with a Mac eyebrow', () => {
    expect(macSrc).not.toBe('');
    expect(macSrc).toMatch(/import LegalLayout from '\.\.\/layouts\/LegalLayout\.astro'/);
    expect(macSrc).toMatch(/eyebrow="Mac"/);
  });

  it('links to support and never to the download page', () => {
    expect(macSrc).toMatch(/href="\/support"/);
    expect(macSrc).not.toMatch(/\/download/i);
  });

  it('has no checkout or Stripe link and no form', () => {
    expect(macSrc).not.toMatch(/stripe|checkout|buy\.stripe/i);
    expect(macSrc).not.toMatch(/<form\b|<input\b|<button\b/i);
  });

  it('shows no prices', () => {
    expect(body).not.toMatch(/\$\s?\d|\d+\s?(?:USD|dollars)|\/mo\b|\/yr\b|per (?:month|year)/i);
  });

  it('carries none of the purchase words', () => {
    // Prefix match catches plurals and inflections (licenses, subscription).
    for (const word of ['buy', 'license', 'unlock', 'trial', 'subscri', 'pricing', 'purchas']) {
      expect(body, word).not.toMatch(new RegExp(`\\b${word}`, 'i'));
    }
    // "Pro" as a whole word (not "process" or "provide").
    expect(body).not.toMatch(/\bpro\b/i);
  });

  it('states the hardware floor the Mac app really needs', () => {
    expect(body).toMatch(/Apple Silicon/i);
    expect(body).toMatch(/macOS 15/);
    expect(body).not.toMatch(/macOS 26\b|\bTahoe\b/);
  });
});
