import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  MUST_404_PATHS,
  REQUIRED_REDIRECTS,
  check404Page,
  checkBrowserRedirect,
  checkRedirects,
  checkWranglerAssets,
  parseJsonc,
  parseRedirects,
} from './routing-invariants.mjs';

const GOOD_WRANGLER = `{
  "$schema": "node_modules/wrangler/config-schema.json",
  // comment with a "quote" and // slashes
  "name": "sound-buddy",
  "main": "src/download-worker.ts",
  "assets": {
    "directory": "./dist",
    "not_found_handling": "404-page", /* block comment */
    "run_worker_first": ["/download"]
  }
}`;

const GOOD_REDIRECTS = `# deliberate redirects
/contact /support 301
/help    /support 301

/waitlist /#ios 302
`;

const GOOD_404 = `<html><head><meta name="robots" content="noindex"><title>Page not found — Sound Buddy</title></head>
<body><h1 class="legal-title">Page not found</h1><a href="/">Home</a><a href="/support">Support</a></body></html>`;

describe('parseJsonc', () => {
  it('strips line and block comments but keeps // inside strings', () => {
    expect(parseJsonc('{ "a": "x//y", // c\n "b": 1 /* d */ }')).toEqual({ a: 'x//y', b: 1 });
  });

  it('keeps escaped quotes inside strings', () => {
    expect(parseJsonc('{ "a": "say \\"hi\\" // not a comment" }')).toEqual({ a: 'say "hi" // not a comment' });
  });
});

describe('checkWranglerAssets', () => {
  it('passes a 404-page config that keeps /download on the worker', () => {
    expect(checkWranglerAssets(GOOD_WRANGLER)).toEqual([]);
  });

  it('flags the single-page-application fallback that served the homepage with 200', () => {
    const spa = GOOD_WRANGLER.replace('"404-page"', '"single-page-application"');
    expect(checkWranglerAssets(spa).join(' ')).toMatch(/404-page/);
  });

  it('flags a missing not_found_handling', () => {
    const none = GOOD_WRANGLER.replace('"not_found_handling": "404-page", /* block comment */', '');
    expect(checkWranglerAssets(none).join(' ')).toMatch(/not_found_handling/);
  });

  it('flags /download no longer running on the worker first', () => {
    const noDownload = GOOD_WRANGLER.replace('["/download"]', '[]');
    expect(checkWranglerAssets(noDownload).join(' ')).toMatch(/\/download/);
  });

  it('flags a worker-first rule that would capture /api/* on the site worker', () => {
    const api = GOOD_WRANGLER.replace('["/download"]', '["/download", "/api/*"]');
    expect(checkWranglerAssets(api).join(' ')).toMatch(/\/api/);
  });

  it('flags unparseable JSONC', () => {
    expect(checkWranglerAssets('{ nope').join(' ')).toMatch(/parse/i);
  });
});

describe('parseRedirects', () => {
  it('reads source, destination and status, skipping blanks and comments', () => {
    expect(parseRedirects(GOOD_REDIRECTS)).toEqual([
      { from: '/contact', to: '/support', status: 301 },
      { from: '/help', to: '/support', status: 301 },
      { from: '/waitlist', to: '/#ios', status: 302 },
    ]);
  });

  it('defaults a missing status to 302, like Cloudflare', () => {
    expect(parseRedirects('/a /b')).toEqual([{ from: '/a', to: '/b', status: 302 }]);
  });
});

describe('checkBrowserRedirect', () => {
  it('passes when /browser and /browser/ both 301 home', () => {
    expect(checkBrowserRedirect('/browser / 301\n/browser/ / 301')).toEqual([]);
  });

  it('flags a missing rule for either form of the path', () => {
    expect(checkBrowserRedirect('')).toHaveLength(2);
    expect(checkBrowserRedirect('/browser / 301').join(' ')).toMatch(/"\/browser\/ /);
  });

  it('flags a temporary redirect or a wrong target', () => {
    expect(checkBrowserRedirect('/browser / 302\n/browser/ / 301')).toHaveLength(1);
    expect(checkBrowserRedirect('/browser /support 301\n/browser/ / 301')).toHaveLength(1);
  });

  it('the shipped _redirects sends the scrapped browser path home without tripping the other redirect rules', () => {
    const shipped = readFileSync(fileURLToPath(new URL('../../public/_redirects', import.meta.url)), 'utf8');
    expect(checkBrowserRedirect(shipped)).toEqual([]);
    expect(checkRedirects(shipped)).toEqual([]);
  });
});

describe('checkRedirects', () => {
  it('passes the three deliberate redirects', () => {
    expect(checkRedirects(GOOD_REDIRECTS)).toEqual([]);
  });

  it('pins the required redirects and the paths that must 404', () => {
    expect(REQUIRED_REDIRECTS).toEqual([
      { from: '/contact', to: '/support' },
      { from: '/help', to: '/support' },
      { from: '/waitlist', to: '/#ios' },
    ]);
    expect(MUST_404_PATHS).toEqual(['/about', '/faq', '/account', '/login']);
  });

  it('flags a missing required redirect', () => {
    expect(checkRedirects('/contact /support 301\n/waitlist /#ios 302').join(' ')).toMatch(/\/help/);
  });

  it('flags a required redirect pointing at the wrong place', () => {
    expect(checkRedirects(GOOD_REDIRECTS.replace('/help    /support', '/help /')).join(' ')).toMatch(/\/help/);
  });

  it('flags a 200 rewrite, which would serve content instead of redirecting', () => {
    expect(checkRedirects(GOOD_REDIRECTS.replace('/contact /support 301', '/contact /support 200')).join(' ')).toMatch(/redirect status/);
  });

  it('flags a rule that would stop /about from returning 404', () => {
    expect(checkRedirects(`${GOOD_REDIRECTS}/about /support 301\n`).join(' ')).toMatch(/\/about/);
  });

  it('flags a catch-all that would send unknown paths to the homepage', () => {
    expect(checkRedirects(`${GOOD_REDIRECTS}/* / 200\n`).join(' ')).toMatch(/catch-all/);
  });

  it('flags any rule that touches /api/ or /download', () => {
    expect(checkRedirects(`${GOOD_REDIRECTS}/api/* /support 301\n`).join(' ')).toMatch(/\/api/);
    expect(checkRedirects(`${GOOD_REDIRECTS}/download /support 301\n`).join(' ')).toMatch(/\/download/);
  });
});

describe('check404Page', () => {
  const homeH1 = "Unique homepage headline used only in this fixture.";

  it('passes a noindex page-not-found page that links home and to support', () => {
    expect(check404Page(GOOD_404, homeH1)).toEqual([]);
  });

  it('flags a missing 404.html', () => {
    expect(check404Page(null, homeH1).join(' ')).toMatch(/404\.html/);
  });

  it('flags a 404 page that is really the homepage', () => {
    expect(check404Page(`${GOOD_404}<h1>${homeH1}</h1>`, homeH1).join(' ')).toMatch(/homepage/);
  });

  it('flags a 404 page that search engines may index', () => {
    expect(check404Page(GOOD_404.replace('<meta name="robots" content="noindex">', ''), homeH1).join(' ')).toMatch(/noindex/);
  });

  it('flags a 404 page with no way home or to support', () => {
    const bare = GOOD_404.replace('<a href="/">Home</a>', '').replace('<a href="/support">Support</a>', '');
    const problems = check404Page(bare, homeH1).join(' ');
    expect(problems).toMatch(/href="\/"/);
    expect(problems).toMatch(/\/support/);
  });

  it('flags a 404 page without a page-not-found heading', () => {
    expect(check404Page(GOOD_404.replace('Page not found</h1>', 'Hello</h1>'), homeH1).join(' ')).toMatch(/not found/i);
  });
});
