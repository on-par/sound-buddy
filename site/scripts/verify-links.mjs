// Smoke-check the built site: walk dist/, assert the single page exists,
// and verify every internal <a href> resolves to a real file or in-page anchor.
// External links are out of scope (would need network + flake handling).
import { readFile, readdir } from 'node:fs/promises';
import { join, extname, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MUST_404_PATHS, check404Page, checkBrowserRedirect, checkRedirects, checkWranglerAssets } from './lib/routing-invariants.mjs';
import { checkNoIosMarketing } from './lib/no-ios-marketing-invariants.mjs';

const root = fileURLToPath(new URL('../dist/', import.meta.url));
const wranglerPath = fileURLToPath(new URL('../wrangler.jsonc', import.meta.url));
const SUPPORT_MAILTO = 'href="mailto:support@soundbuddy.online"';

async function readOrNull(path) {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

function fail(header, lines) {
  console.error(`✖ ${header}`);
  for (const line of lines) console.error('  ' + line);
  process.exit(1);
}

/** Recursively collect files under dir. */
async function walk(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(p)));
    else out.push(p);
  }
  return out;
}

/** Extract hrefs from anchor tags in an HTML string. */
function hrefs(html) {
  const out = [];
  const re = /<a\b[^>]*\shref="([^"]+)"/gi;
  let m;
  while ((m = re.exec(html))) out.push(m[1]);
  return out;
}

const files = await walk(root);
const htmlFiles = files.filter((f) => extname(f) === '.html');

if (htmlFiles.length === 0) {
  console.error(`✖ no HTML files found under ${root}`);
  process.exit(1);
}

// Build a set of "URL paths" the build produced, for internal-link resolution.
// Astro directory mode: /page/ -> dist/page/index.html; root -> dist/index.html.
// /download is a Worker route (wrangler.jsonc run_worker_first), not a static
// file, so it's seeded here to keep the internal-link walker from flagging it dead.
const paths = new Set(['/', '/download']);
for (const f of files) {
  let rel = f.slice(root.length).replace(/\\/g, '/');
  if (rel.endsWith('/index.html')) rel = rel.slice(0, -'index.html'.length) || '/';
  else if (rel.endsWith('.html')) rel = rel.slice(0, -'.html'.length);
  if (!rel.startsWith('/')) rel = '/' + rel;
  paths.add(rel);
}

const external = /^(https?:|mailto:|tel:|data:)/i;
const problems = [];

// Read each built page once and reuse the content across every check below.
const htmlByFile = new Map(
  await Promise.all(htmlFiles.map(async (file) => [file, await readFile(file, 'utf8')])),
);

for (const file of htmlFiles) {
  const html = htmlByFile.get(file);
  for (const raw of hrefs(html)) {
    if (external.test(raw)) continue;
    if (raw.startsWith('#')) continue; // in-page anchor
    const [pathPart] = raw.split('#');
    const normalized = normalize(pathPart) || '/';
    let p = normalized;
    if (!p.startsWith('/')) p = '/' + p;
    if (paths.has(p)) continue;
    // Some links may point at /folder that exists as /folder/ (trailing slash).
    if (paths.has(p.replace(/\/$/, '')) || paths.has(p + '/')) continue;
    problems.push(`${file.slice(root.length)}: dead internal link "${raw}"`);
  }
}

if (problems.length) {
  console.error(`✖ ${problems.length} dead internal link(s):`);
  for (const p of problems) console.error('  ' + p);
  process.exit(1);
}

// #502 — download CTAs must route through /download (which resolves the
// latest.json manifest at request time), never regress to the GitHub
// releases page directly.
const releasesPageCtaRe = /sound-buddy-releases\/releases\/latest(?!\/download\/)/;
for (const file of htmlFiles) {
  if (releasesPageCtaRe.test(htmlByFile.get(file))) {
    console.error(
      `✖ download CTA points at the GitHub releases page — CTAs must route through /download (stable release channel, #502)`,
    );
    process.exit(1);
  }
}

const indexHtml = htmlByFile.get(join(root, 'index.html'));
const homepageH1 = (indexHtml.match(/<h1[^>]*>([\s\S]*?)<\/h1>/)?.[1] ?? '').replace(/<[^>]+>/g, '').trim();
if (!indexHtml.includes('href="/download"')) {
  console.error('✖ index.html has no /download CTA — the stable download channel is not wired');
  process.exit(1);
}

// #556 — /record-your-service explains step 1 of the funnel but nothing linked to
// it. Every built page's footer must carry a link there so it's reachable from
// anywhere on the site (it links to itself via LegalLayout's own footer, which is
// fine and expected).
const missingGuideLink = [];
for (const file of htmlFiles) {
  if (!htmlByFile.get(file).includes('href="/record-your-service"')) {
    missingGuideLink.push(file.slice(root.length));
  }
}
if (missingGuideLink.length) {
  console.error(`✖ ${missingGuideLink.length} page(s) missing the recording-guide footer link:`);
  for (const f of missingGuideLink) {
    console.error(`  ${f}: add <a href="/record-your-service">Recording guide</a> to this page's footer nav`);
  }
  process.exit(1);
}

const htmlForPath = (p) => {
  const clean = p.replace(/\/$/, '') || '/';
  const candidates = clean === '/' ? ['index.html'] : [`${clean.slice(1)}/index.html`, `${clean.slice(1)}.html`];
  for (const c of candidates) {
    const html = htmlByFile.get(join(root, c));
    if (html !== undefined) return html;
  }
  return null;
};

const anchorProblems = [];
for (const file of htmlFiles) {
  for (const raw of hrefs(htmlByFile.get(file))) {
    if (external.test(raw) || raw.startsWith('#') || !raw.includes('#')) continue;
    const [pathPart, fragment] = raw.split('#');
    const target = htmlForPath(pathPart || '/');
    if (target !== null && fragment && !target.includes(`id="${fragment}"`)) {
      anchorProblems.push(`${file.slice(root.length)}: "${raw}" points at #${fragment}, which ${pathPart || '/'} does not define`);
    }
  }
}
if (anchorProblems.length) fail(`${anchorProblems.length} dead cross-page anchor(s):`, anchorProblems);

const missingSupportLink = htmlFiles
  .filter((file) => !htmlByFile.get(file).includes('href="/support"'))
  .map((file) => `${file.slice(root.length)}: add <a href="/support">Support</a> to this page's footer nav (#1835)`);
if (missingSupportLink.length) fail(`${missingSupportLink.length} page(s) missing the /support footer link:`, missingSupportLink);

const supportHtml = htmlForPath('/support');
const supportProblems = [];
if (supportHtml === null) {
  supportProblems.push('dist/support/index.html was not built — add site/src/pages/support.astro (#1835).');
} else {
  if (!supportHtml.includes(SUPPORT_MAILTO)) supportProblems.push('/support must keep the mailto:support@soundbuddy.online link (#1835).');
  if (!supportHtml.includes('id="install-walkthrough"')) supportProblems.push('/support must hold the moved #install-walkthrough section (#1835).');
  if (!supportHtml.includes('href="/refund"')) supportProblems.push('/support must link the refund policy (#1835).');
}
if (supportProblems.length) fail('/support page problems:', supportProblems);

const builtMust404 = MUST_404_PATHS.filter((p) => htmlForPath(p) !== null);
if (builtMust404.length) {
  fail('Paths that must return 404 have built pages:', builtMust404.map((p) => `${p}: remove the page so it falls through to dist/404.html (#1835)`));
}

const routingProblems = [
  ...checkWranglerAssets(await readFile(wranglerPath, 'utf8')),
  ...checkRedirects((await readOrNull(join(root, '_redirects'))) ?? ''),
  ...checkBrowserRedirect((await readOrNull(join(root, '_redirects'))) ?? ''),
  ...check404Page(await readOrNull(join(root, '404.html')), homepageH1),
];
if ((await readOrNull(join(root, 'robots.txt'))) === null) {
  routingProblems.push('dist/robots.txt is missing — keep site/public/robots.txt; with 404-page handling there is no homepage fallback for it.');
}
if (routingProblems.length) fail(`${routingProblems.length} routing problem(s):`, routingProblems);

const iosProblems = checkNoIosMarketing(indexHtml);
if (iosProblems.length) fail(`${iosProblems.length} iPhone/iPad marketing problem(s) on the homepage:`, iosProblems);

console.log(
  `✓ ${files.length} files, ${htmlFiles.length} page(s), internal links and cross-page anchors OK, /download CTA present, ` +
    'recording-guide and /support links on every page, real 404 + redirects configured, robots.txt present, no iPhone/iPad marketing on the homepage.',
);