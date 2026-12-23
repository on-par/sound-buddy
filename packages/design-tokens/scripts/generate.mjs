// Writes the files each Buddy app copies in. Run: npm run generate -w @sound-buddy/design-tokens
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { TOKENS, renderCss, renderSwift } from '../dist/index.js';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const out = new URL('../generated/', import.meta.url);
mkdirSync(out, { recursive: true });
writeFileSync(new URL('buddy-tokens.css', out), renderCss(TOKENS, version));
writeFileSync(new URL('BuddyTokens.swift', out), renderSwift(TOKENS, version));
