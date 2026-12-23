import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { renderCss, renderSwift } from './render.js';
import { TOKENS } from './tokens.js';

const read = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');
const version = (JSON.parse(read('packages/design-tokens/package.json')) as { version: string }).version;

describe('the committed files', () => {
  it.each([
    ['BuddyTokens.swift', renderSwift(TOKENS, version)],
    ['buddy-tokens.css', renderCss(TOKENS, version)],
  ])('%s is current (run `npm run generate -w @sound-buddy/design-tokens` if not)', (name, expected) => {
    expect(read(`packages/design-tokens/generated/${name}`)).toBe(expected);
  });
});

/** Sound Buddy's Mac stylesheet is the reference look, so its literals must equal the shared ones. */
describe('the Mac app', () => {
  const css = read('app/renderer/src/styles/tokens.css');
  const declared = new Map([...css.matchAll(/--([\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));

  it.each(Object.entries(TOKENS.colors).filter(([name]) => !name.startsWith('eq-')))(
    'uses the shared --%s',
    (name, hex) => expect(declared.get(name)?.toUpperCase()).toBe(hex),
  );

  it.each(Object.entries(TOKENS.radii))('uses the shared --%s', (name, px) =>
    expect(declared.get(name)).toBe(`${px}px`),
  );

  it('gives the Mixer Console view no surface, text, accent or status colors of its own', () => {
    const consoleCss = read('app/renderer/src/styles/mixer-console.css');
    const roles = ['canvas', 'surface', 'surface2', 'surface3', 'text', 'text2', 'text3', 'accent', 'ready', 'warn', 'ink'];
    for (const role of roles) {
      expect(consoleCss, `--mxc-${role}`).toMatch(new RegExp(`--mxc-${role}:var\\(--[\\w-]+\\);`));
    }
  });
});

/** The iPhone and iPad app keeps its own Palette, checked against the shared colors. */
describe('the iPhone and iPad app', () => {
  const swift = read('apps/ios/SoundBuddy/Theme.swift');

  it.each([
    ['background', 'neutral-950'],
    ['surface', 'neutral-800'],
    ['accent', 'gold-500'],
    ['live', 'good-500'],
    ['error', 'issue-500'],
    ['secondaryText', 'neutral-300'],
    ['panel', 'neutral-900'],
    ['panel2', 'neutral-850'],
    ['surfaceRaised', 'neutral-750'],
    ['inset', 'neutral-1000'],
    ['goldText', 'gold-400'],
    ['onAccent', 'text-on-accent'],
    ['primaryText', 'neutral-100'],
    ['tertiaryText', 'neutral-400'],
    ['good', 'good-500'],
    ['goodText', 'good-text'],
    ['check', 'check-500'],
    ['checkText', 'check-text'],
    ['issue', 'issue-500'],
    ['issueText', 'issue-text'],
    ['info', 'azure-500'],
    ['targetLine', 'azure-400'],
  ])('Palette.%s is the shared %s', (name, token) => {
    const hex = new RegExp(`static let ${name} = hex\\(0x([0-9A-F]{6})\\)`).exec(swift)?.[1];
    expect(`#${hex}`).toBe(TOKENS.colors[token]);
  });
});
