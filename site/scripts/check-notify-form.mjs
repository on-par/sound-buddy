import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const distRoot = fileURLToPath(new URL('../dist/', import.meta.url));
const WAITLIST_PATH = '/api/waitlist';
const VIEWPORT = { width: 390, height: 844 };
const STATUS_TIMEOUT_MS = 5000;
const LOCAL_ONLY_DIRECTIVES = /;\s*upgrade-insecure-requests/;

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

let headersText;
try {
  headersText = await readFile(join(distRoot, '_headers'), 'utf8');
} catch {
  console.error(`✖ ${join(distRoot, '_headers')} does not exist. Run \`npm run build\` first.`);
  process.exit(1);
}
const csp = headersText.match(/Content-Security-Policy:\s*([^\n]+)/)?.[1]?.trim();
if (!csp || !/form-action 'self'/.test(csp) || !/connect-src 'self'/.test(csp)) {
  console.error("✖ dist/_headers CSP must keep form-action 'self' and connect-src 'self' — the notify form relies on both.");
  process.exit(1);
}
const localCsp = csp.replace(LOCAL_ONLY_DIRECTIVES, '');

function fileFor(urlPath) {
  const clean = decodeURIComponent(urlPath.split('?')[0]);
  const resolved = join(distRoot, clean);
  return clean.endsWith('/') || extname(resolved) === '' ? join(resolved, 'index.html') : resolved;
}

const server = createServer((req, res) => {
  const filePath = fileFor(req.url ?? '/');
  const stream = createReadStream(filePath);
  stream.on('error', () => {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  });
  stream.on('open', () => {
    res.writeHead(200, {
      'Content-Type': CONTENT_TYPES[extname(filePath)] ?? 'application/octet-stream',
      'Content-Security-Policy': localCsp,
    });
    stream.pipe(res);
  });
});

await new Promise((resolve) => server.listen(0, resolve));
const baseUrl = `http://localhost:${server.address().port}`;

const SCENARIOS = [
  {
    name: 'success',
    email: 'tech@grace.org',
    church: 'Grace Chapel',
    respond: { status: 200, body: { status: 'ok' } },
    expectState: 'success',
    expectText: /TestFlight beta/,
    expectPayload: { email: 'tech@grace.org', churchName: 'Grace Chapel' },
  },
  {
    name: 'invalid email (worker 400)',
    email: 'a@b',
    church: '',
    respond: { status: 400, body: { error: 'invalid_field', field: 'email' } },
    expectState: 'error',
    expectText: /doesn't look right/,
    expectPayload: { email: 'a@b' },
  },
  {
    name: 'rate limited (worker 429)',
    email: 'tech@grace.org',
    church: '',
    respond: { status: 429, body: { error: 'rate_limited' } },
    expectState: 'error',
    expectText: /Wait a minute/,
    expectPayload: { email: 'tech@grace.org' },
  },
  {
    name: 'network failure',
    email: 'tech@grace.org',
    church: '',
    respond: 'abort',
    expectState: 'error',
    expectText: /support@soundbuddy\.online/,
    expectPayload: { email: 'tech@grace.org' },
  },
];

const problems = [];
let browser;

try {
  let chromium;
  try {
    ({ chromium } = await import('playwright'));
  } catch (err) {
    console.error(`✖ Failed to load playwright (${err.message}). Run \`npm install\` in site/ first.`);
    process.exit(1);
  }
  try {
    browser = await chromium.launch();
  } catch (err) {
    console.error(`✖ Failed to launch headless Chromium (${err.message}). Run \`npx playwright install chromium\`.`);
    process.exit(1);
  }

  const page = await browser.newPage({ viewport: VIEWPORT });
  const cspViolations = [];
  page.on('console', (msg) => {
    if (/Content Security Policy/i.test(msg.text())) cspViolations.push(msg.text());
  });
  page.on('pageerror', (err) => problems.push(`page error: ${err.message}`));

  const requests = [];
  let nextResponse = null;
  await page.route(`**${WAITLIST_PATH}`, async (route) => {
    const req = route.request();
    requests.push({ method: req.method(), url: new URL(req.url()), contentType: req.headers()['content-type'], body: req.postData() });
    if (nextResponse === 'abort') return route.abort();
    return route.fulfill({
      status: nextResponse.status,
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify(nextResponse.body),
    });
  });

  await page.goto(`${baseUrl}/`, { waitUntil: 'load' });
  const form = page.locator('#ios [data-notify-form]');
  if ((await form.count()) !== 1) {
    problems.push('Expected exactly one Get notified form inside #ios on the homepage.');
  } else {
    const status = form.locator('[data-notify-status]');
    const email = form.locator('#notify-email');
    const church = form.locator('#notify-church');
    const submit = form.getByRole('button', { name: 'Get notified' });

    await email.fill('not-an-email');
    await submit.click();
    const blocked = await email.evaluate((el) => !el.checkValidity());
    if (!blocked || requests.length !== 0) {
      problems.push('A malformed email ("not-an-email") must be stopped by the browser before any request reaches /api/waitlist.');
    }

    for (const scenario of SCENARIOS) {
      nextResponse = scenario.respond;
      const before = requests.length;
      await status.evaluate((el) => {
        el.textContent = '';
        delete el.dataset.state;
      });
      await email.fill(scenario.email);
      await church.fill(scenario.church);
      await submit.click();
      try {
        await page.waitForFunction(
          (el) => el.textContent.trim().length > 0,
          await status.elementHandle(),
          { timeout: STATUS_TIMEOUT_MS },
        );
      } catch {
        problems.push(`[${scenario.name}] no status message appeared within ${STATUS_TIMEOUT_MS}ms.`);
        continue;
      }
      const text = (await status.textContent()) ?? '';
      const state = await status.getAttribute('data-state');
      const req = requests[before];
      if (!req) {
        problems.push(`[${scenario.name}] the form never called ${WAITLIST_PATH}.`);
        continue;
      }
      if (req.method !== 'POST' || req.url.pathname !== WAITLIST_PATH || req.url.origin !== baseUrl) {
        problems.push(`[${scenario.name}] expected a same-origin POST ${WAITLIST_PATH}, got ${req.method} ${req.url.href}.`);
      }
      if (!/application\/json/.test(req.contentType ?? '')) {
        problems.push(`[${scenario.name}] request Content-Type must be application/json, got "${req.contentType}".`);
      }
      if (JSON.stringify(JSON.parse(req.body ?? 'null')) !== JSON.stringify(scenario.expectPayload)) {
        problems.push(`[${scenario.name}] payload ${req.body} !== ${JSON.stringify(scenario.expectPayload)} (only email and churchName are allowed).`);
      }
      if (state !== scenario.expectState || !scenario.expectText.test(text)) {
        problems.push(`[${scenario.name}] status "${text}" (state=${state}) — expected state=${scenario.expectState} matching ${scenario.expectText}.`);
      }
    }
  }

  if (cspViolations.length) {
    problems.push(`CSP violations while using the form: ${cspViolations.slice(0, 3).join(' | ')}`);
  }
} finally {
  if (browser) await browser.close();
  await new Promise((resolve) => server.close(resolve));
}

if (problems.length) {
  console.error(`✖ ${problems.length} Get notified form problem(s):`);
  for (const p of problems) console.error('  ' + p);
  process.exit(1);
}

console.log(
  `✓ #ios Get notified form posts JSON to ${WAITLIST_PATH} under the production CSP: success, invalid email (browser + worker 400), rate limit (429) and network failure all render the right message.`,
);
