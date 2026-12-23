import { createHash } from 'node:crypto';
import type { TokenSet } from './tokens.js';

const NOTE = 'Generated in on-par/sound-buddy, packages/design-tokens. Do not edit: change the tokens there and copy the new file.';

/** Every tint and alias must point at a real color, or an app would silently draw nothing. */
function checkReferences(tokens: TokenSet): void {
  const uses = [
    ...Object.entries(tokens.tints).map(([name, tint]) => [name, tint.base]),
    ...Object.entries(tokens.aliases),
  ];
  for (const [name, color] of uses) {
    if (!(color in tokens.colors)) {
      throw new Error(`Token "${name}" uses "${color}", which is not a color. Add it to colors or fix the name.`);
    }
  }
}

/** The checksum lets each app notice a hand edit without reaching this repo. Secret scanners read "token" before a long value as a leaked key, so the label avoids it. */
function withHeader(version: string, body: string, comment: (text: string) => string): string {
  const checksum = createHash('sha256').update(body).digest('hex');
  return `${comment(`buddy-look ${version} sha256:${checksum}`)}\n${body}`;
}

function rgba(hex: string, opacity: number): string {
  const [r, g, b] = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16));
  return `rgba(${r}, ${g}, ${b}, ${opacity})`;
}

function camel(name: string): string {
  return name.replace(/-(\w)/g, (_, letter: string) => letter.toUpperCase());
}

export function renderCss(tokens: TokenSet, version: string): string {
  checkReferences(tokens);
  const lines = [
    ...Object.entries(tokens.colors).map(([name, hex]) => [name, hex]),
    ...Object.entries(tokens.tints).map(([name, tint]) => [name, rgba(tokens.colors[tint.base], tint.opacity)]),
    ...Object.entries(tokens.aliases).map(([name, color]) => [name, `var(--buddy-${color})`]),
    ...Object.entries(tokens.radii).map(([name, px]) => [name, `${px}px`]),
  ].map(([name, value]) => `  --buddy-${name}: ${value};`);
  const body = [`/* ${NOTE} */`, ':root {', ...lines, '}', ''].join('\n');
  return withHeader(version, body, (text) => `/* ${text} */`);
}

export function renderSwift(tokens: TokenSet, version: string): string {
  checkReferences(tokens);
  const lines = [
    ...Object.entries(tokens.colors).map(([name, hex]) => `${camel(name)}: UInt32 = 0x${hex.slice(1)}`),
    ...Object.entries(tokens.tints).map(
      ([name, tint]) => `${camel(name)}Opacity: Double = ${tint.opacity} // of ${camel(tint.base)}`,
    ),
    ...Object.entries(tokens.aliases).map(([name, color]) => `${camel(name)}: UInt32 = ${camel(color)}`),
    ...Object.entries(tokens.radii).map(([name, size]) => `${camel(name)}: CGFloat = ${size}`),
  ].map((line) => `    public static let ${line}`);
  const body = [`// ${NOTE}`, 'import CoreGraphics', '', 'public enum BuddyTokens {', ...lines, '}', ''].join('\n');
  return withHeader(version, body, (text) => `// ${text}`);
}
