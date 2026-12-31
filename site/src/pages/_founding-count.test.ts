import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const indexSrc = readFileSync(fileURLToPath(new URL('./index.astro', import.meta.url)), 'utf8');

describe('Founding live sold-count display (#1170)', () => {
  it('reserves the status line height so the async fill never shifts the layout', () => {
    expect(indexSrc).toContain('<p class="founding-remaining" data-founding-remaining></p>');
    expect(indexSrc).toMatch(/\.founding-remaining \{[^}]*min-height:/);
  });

  it('imports the founding-count lib', () => {
    expect(indexSrc).toContain("from '../lib/founding-count'");
  });

  it('fills the line through the tested loader, so failures are logged', () => {
    expect(indexSrc).toContain('loadFoundingLabel(fetch, console.warn)');
  });

  it('reads only the status from the response: no count field is referenced on the page', () => {
    const scriptStart = indexSrc.indexOf("from '../lib/founding-count'");
    const script = indexSrc.slice(scriptStart, indexSrc.indexOf('</script>', scriptStart));
    expect(script).not.toMatch(/\.(sold|cap|remaining)\b/);
    expect(script).not.toMatch(/\b(sold|remaining)\s*:/);
  });
});
