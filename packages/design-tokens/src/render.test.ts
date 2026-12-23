import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { renderCss, renderSwift } from './render.js';
import type { TokenSet } from './tokens.js';

const SAMPLE: TokenSet = {
  colors: { 'neutral-950': '#0B0C0F', 'gold-500': '#EBB93C' },
  tints: { 'gold-tint': { base: 'gold-500', opacity: 0.14 } },
  aliases: { 'bg-app': 'neutral-950' },
  radii: { 'radius-sm': 6 },
};

describe('renderCss', () => {
  const css = renderCss(SAMPLE, '1.2.3');

  it('writes every color, tint, alias and radius as a --buddy- property', () => {
    expect(css).toContain('--buddy-neutral-950: #0B0C0F;');
    expect(css).toContain('--buddy-gold-tint: rgba(235, 185, 60, 0.14);');
    expect(css).toContain('--buddy-bg-app: var(--buddy-neutral-950);');
    expect(css).toContain('--buddy-radius-sm: 6px;');
  });
});

describe('renderSwift', () => {
  const swift = renderSwift(SAMPLE, '1.2.3');

  it('writes colors as hex integers and aliases as references, in camel case', () => {
    expect(swift).toContain('public static let neutral950: UInt32 = 0x0B0C0F');
    expect(swift).toContain('public static let bgApp: UInt32 = neutral950');
    expect(swift).toContain('public static let radiusSm: CGFloat = 6');
  });

  it('writes a tint as its opacity, to apply to the base color', () => {
    expect(swift).toContain('public static let goldTintOpacity: Double = 0.14 // of gold500');
  });
});

describe('the first line', () => {
  it.each([
    ['css', renderCss(SAMPLE, '1.2.3')],
    ['swift', renderSwift(SAMPLE, '1.2.3')],
  ])('of the %s file names the version and the checksum of the rest', (_name, text) => {
    const newline = text.indexOf('\n');
    const checksum = createHash('sha256').update(text.slice(newline + 1)).digest('hex');
    expect(text.slice(0, newline)).toContain('buddy-design-tokens 1.2.3');
    expect(text.slice(0, newline)).toContain(`sha256:${checksum}`);
  });
});

describe('a broken token set', () => {
  it('is refused when a tint has no base color', () => {
    const broken = { ...SAMPLE, tints: { 'red-tint': { base: 'red-500', opacity: 0.1 } } };
    expect(() => renderCss(broken, '1.0.0')).toThrow('Token "red-tint" uses "red-500", which is not a color. Add it to colors');
  });

  it('is refused when an alias has no color', () => {
    const broken = { ...SAMPLE, aliases: { live: 'red-500' } };
    expect(() => renderSwift(broken, '1.0.0')).toThrow('Token "live" uses "red-500"');
  });
});
