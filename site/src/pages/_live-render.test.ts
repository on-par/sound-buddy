import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { findGlobalPrivacyClaims } from '../lib/packaging-copy';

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
    expect(html).toMatch(/<a\b[^>]*href="https:\/\/buy\.stripe\.com\/eVq28refH1f46VadbYawo00"[^>]*>\s*Become a Founding Member/);
    expect(html).toMatch(/<a\b[^>]*href="https:\/\/buy\.stripe\.com\/28EcN52wZ2j86Vab3Qawo02"[^>]*>\s*Buy Pro Monthly/);
    expect(html).toMatch(/<a\b[^>]*href="https:\/\/buy\.stripe\.com\/8x24gz6Nfe1Q1AQdbYawo01"[^>]*>\s*Buy Pro Annual/);
    expect(html).not.toMatch(/multitrack|8 to 32 channels|32-channel capture|per-strip stems|virtual soundcheck|AI analyst|channel groups|\brigs\b/i);
    expect(html).not.toMatch(STALE_AI_CLAIMS);
    expect(html).not.toMatch(FREE_TIER_CLAIMS);
    expect(html).not.toMatch(STRETCHED_CLAIMS);
    expect(html).toContain("The numbers don't need AI.");
    expect(html).toContain('stereo mix');
    expect(html).toMatch(/class="rc-sample[^"]*"[^>]*>Sample</);
    expect(metaDescription(html)).toContain('Use the Mac app at the desk for live listening and EQ curves.');
    expect(metaDescription(html)).not.toMatch(/locally|full workflow|browser/i);

    const browser = readFileSync(`${root}/${outDir}/browser/index.html`, 'utf8');
    expect(browser).toContain('<meta name="robots" content="noindex">');
    expect(browser).toContain('Browser Lite is paused.');
    expect(browser).not.toMatch(/data-auth-panel|data-browser-analyzer|Email me a code/);

    const privacy = readFileSync(`${root}/${outDir}/privacy/index.html`, 'utf8');
    expect(findGlobalPrivacyClaims(metaDescription(privacy))).toEqual([]);
    expect(privacy).not.toMatch(/local-first/i);
    expect(privacy).not.toMatch(STALE_AI_CLAIMS);
    expect(metaDescription(privacy)).not.toContain('Browser Lite');

    const terms = readFileSync(`${root}/${outDir}/terms/index.html`, 'utf8');
    expect(terms).toContain('Sound Buddy: the Mac app and the iPhone/iPad app, made by On PAR Dev');
    expect(terms).toMatch(/The Mac app is free to download and starts with a 14-day Pro trial\.\s+Pro features need a license\s+key\./);
    expect(terms).not.toMatch(/free to download and use on the free tier|Browser Lite/);
  } finally {
    rmSync(`${root}/${outDir}`, { recursive: true, force: true });
  }
}, 60000);
