export const REQUIRED_REDIRECTS = [
  { from: '/contact', to: '/support' },
  { from: '/help', to: '/support' },
  { from: '/waitlist', to: '/#ios' },
];

// The browser version was scrapped (2026-11-30, apps only). Old links to it
// must land on the homepage with a permanent redirect, never a 404 or a page.
export const BROWSER_REDIRECT_SOURCES = ['/browser', '/browser/'];
const BROWSER_REDIRECT_TARGET = '/';
const PERMANENT_REDIRECT_STATUS = 301;

export const MUST_404_PATHS = ['/about', '/faq', '/account', '/login'];

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const DEFAULT_REDIRECT_STATUS = 302;
const NOT_FOUND_HANDLING = '404-page';
const DOWNLOAD_PATH = '/download';
const WORKER_ONLY_PREFIXES = ['/api/', '/api', DOWNLOAD_PATH];
const CATCH_ALL_SOURCES = new Set(['/*', '*', '/:splat']);

export function parseJsonc(text) {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (ch === '\\') {
        out += next ?? '';
        i++;
      } else if (ch === '"') {
        inString = false;
      }
    } else if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (ch === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? text.length : end + 1;
    } else {
      out += ch;
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

export function checkWranglerAssets(jsoncText) {
  let config;
  try {
    config = parseJsonc(jsoncText);
  } catch (err) {
    return [`Could not parse wrangler.jsonc (${err.message}). Fix the JSONC syntax.`];
  }
  const problems = [];
  const assets = config?.assets ?? {};
  if (assets.not_found_handling !== NOT_FOUND_HANDLING) {
    problems.push(
      `wrangler.jsonc assets.not_found_handling is ${JSON.stringify(assets.not_found_handling)} — set it to "${NOT_FOUND_HANDLING}" so unknown paths get dist/404.html with HTTP 404, not the homepage with 200 (#1835).`,
    );
  }
  const workerFirst = Array.isArray(assets.run_worker_first) ? assets.run_worker_first : [];
  if (!workerFirst.includes(DOWNLOAD_PATH)) {
    problems.push(
      'wrangler.jsonc assets.run_worker_first must include "/download" — the Worker resolves it from latest.json (#502).',
    );
  }
  if (workerFirst.some((p) => String(p).startsWith('/api'))) {
    problems.push(
      'wrangler.jsonc assets.run_worker_first must not list /api paths — /api/* belongs to the API worker route (worker/wrangler.jsonc), not the site worker.',
    );
  }
  return problems;
}

export function parseRedirects(text) {
  const rules = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const [from, to, status] = line.split(/\s+/);
    rules.push({ from, to, status: status ? Number(status) : DEFAULT_REDIRECT_STATUS });
  }
  return rules;
}

function touchesWorkerRoute(path) {
  return WORKER_ONLY_PREFIXES.some((prefix) => path === prefix || path.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`));
}

export function checkRedirects(text) {
  const rules = parseRedirects(text);
  const problems = [];
  for (const { from, to } of REQUIRED_REDIRECTS) {
    const rule = rules.find((r) => r.from === from);
    if (!rule) {
      problems.push(`_redirects is missing "${from} ${to}" — add it to site/public/_redirects (#1835).`);
    } else if (rule.to !== to) {
      problems.push(`_redirects sends ${from} to "${rule.to}" — it must go to "${to}" (#1835).`);
    }
  }
  for (const rule of rules) {
    if (!REDIRECT_STATUSES.has(rule.status)) {
      problems.push(
        `_redirects rule "${rule.from} ${rule.to} ${rule.status}" has a non-redirect status — use a redirect status (301/302) so the path never serves content with 200 (#1835).`,
      );
    }
    if (MUST_404_PATHS.includes(rule.from)) {
      problems.push(`_redirects has a rule for ${rule.from}, which must return the 404 page — remove the rule (#1835).`);
    }
    if (CATCH_ALL_SOURCES.has(rule.from)) {
      problems.push(
        `_redirects has a catch-all "${rule.from}" rule — it would send unknown paths somewhere other than the 404 page. Remove it (#1835).`,
      );
    }
    if (touchesWorkerRoute(rule.from)) {
      problems.push(
        `_redirects has a rule for ${rule.from} — /api/* and /download are Worker routes and must not be redirected by the static assets layer.`,
      );
    }
  }
  return problems;
}

export function checkBrowserRedirect(text) {
  const rules = parseRedirects(text);
  const problems = [];
  for (const from of BROWSER_REDIRECT_SOURCES) {
    const rule = rules.find((r) => r.from === from);
    if (!rule) {
      problems.push(`_redirects is missing "${from} ${BROWSER_REDIRECT_TARGET} ${PERMANENT_REDIRECT_STATUS}" — add it to site/public/_redirects so old browser-version links go home.`);
    } else if (rule.to !== BROWSER_REDIRECT_TARGET || rule.status !== PERMANENT_REDIRECT_STATUS) {
      problems.push(`_redirects sends ${from} to "${rule.to}" with ${rule.status} — it must be "${BROWSER_REDIRECT_TARGET}" with ${PERMANENT_REDIRECT_STATUS}.`);
    }
  }
  return problems;
}

export function check404Page(html, homepageH1) {
  if (html === null) {
    return ['dist/404.html was not built — add site/src/pages/404.astro so Cloudflare\'s "404-page" handling has a page to serve (#1835).'];
  }
  const problems = [];
  if (homepageH1 && html.includes(homepageH1)) {
    problems.push('dist/404.html contains the homepage headline — unknown paths must not render the homepage (#1835).');
  }
  if (!/<meta name="robots" content="noindex"/.test(html)) {
    problems.push('dist/404.html must carry <meta name="robots" content="noindex"> so search engines drop dead URLs.');
  }
  if (!/<h1[^>]*>[^<]*not found/i.test(html)) {
    problems.push('dist/404.html must say "Page not found" in its <h1>.');
  }
  if (!html.includes('href="/"')) {
    problems.push('dist/404.html must link back home (href="/").');
  }
  if (!html.includes('href="/support"')) {
    problems.push('dist/404.html must link to /support.');
  }
  return problems;
}
