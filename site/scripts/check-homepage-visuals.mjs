// Guard the built homepage's visual hierarchy (#314, #1836): real, distinct
// app screenshots (no report-card mockup) above the fold, a social preview
// image, no link to the scrapped browser version, and buyer messaging
// (proof, pricing) ordered ahead of install instructions.
import { access, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { checkRequirementsAtCtas } from './lib/requirements-cta.mjs';

const indexPath = fileURLToPath(new URL('../dist/index.html', import.meta.url));
const html = await readFile(indexPath, 'utf8');

const problems = [];

// #1836: the page shows real app captures only — no hand-built report-card
// mockup — and every screenshot is a distinct file with its own alt text,
// inside a <figure>. Structural on purpose: no alt or caption wording is
// pinned here.
const MIN_SCREENSHOTS = 4; // hero, two proof cards, report-card showcase
const MIN_ALT_LENGTH = 40;
const STALE_SCREENSHOTS = ['report-card', 'live-capture', 'momentum'];
const OG_IMAGE_WIDTH = '1200';
const OG_IMAGE_HEIGHT = '630';

if (html.includes('aria-label="Sample report card"')) {
  problems.push('The hand-built sample report card mockup must not render — use a real app capture (#1836).');
}

const figures = html.match(/<figure\b[\s\S]*?<\/figure>/g) ?? [];
const imgTags = html.match(/<img\b[^>]*>/g) ?? [];
const attr = (tag, name) => tag.match(new RegExp(`\\s${name}="([^"]*)"`))?.[1] ?? '';
const fileOf = (src) => src.split('/').pop().split('?')[0];

const shots = imgTags.filter((tag) => /\.(webp|avif)$/.test(fileOf(attr(tag, 'src'))));
if (shots.length < MIN_SCREENSHOTS) {
  problems.push(`Expected at least ${MIN_SCREENSHOTS} WebP/AVIF app screenshots, found ${shots.length}.`);
}
for (const tag of imgTags) {
  const src = attr(tag, 'src');
  const file = fileOf(src);
  if (STALE_SCREENSHOTS.some((stale) => file.startsWith(stale))) {
    problems.push(`Stale screenshot still referenced: ${src}.`);
  }
  if (attr(tag, 'alt').trim().length < MIN_ALT_LENGTH) {
    problems.push(`Image ${src} needs alt text that describes the screen (at least ${MIN_ALT_LENGTH} characters).`);
  }
  if (!figures.some((figure) => figure.includes(tag))) {
    problems.push(`Image ${src} must sit inside a <figure>.`);
  }
}

// The hero and each proof card show a different screen.
const heroIdx = html.indexOf('class="hero');
const proofStart = html.indexOf('id="proof"');
const proofEnd = html.indexOf('id="how"');
if (heroIdx !== -1 && proofStart !== -1 && proofEnd !== -1) {
  const srcsIn = (chunk) => (chunk.match(/<img\b[^>]*>/g) ?? []).map((tag) => attr(tag, 'src'));
  const heroAndProof = [...srcsIn(html.slice(heroIdx, proofStart)), ...srcsIn(html.slice(proofStart, proofEnd))];
  if (heroAndProof.length === 0) {
    problems.push('Expected app screenshots in the hero and #proof sections.');
  }
  if (new Set(heroAndProof).size !== heroAndProof.length) {
    problems.push('The hero and the proof cards must each use a different screenshot.');
  }
  const alts = shots.map((tag) => attr(tag, 'alt'));
  const proofAlts = (html.slice(proofStart, proofEnd).match(/<img\b[^>]*>/g) ?? []).map((tag) => attr(tag, 'alt'));
  if (new Set(proofAlts).size !== proofAlts.length || alts.length === 0) {
    problems.push('Each proof-card screenshot needs its own alt text.');
  }
}

// Social preview (#1836): an absolute og:image with its size and alt text.
const meta = (key) =>
  html.match(new RegExp(`<meta (?:property|name)="${key}" content="([^"]*)"`))?.[1] ?? '';
const ogImage = meta('og:image');
if (!/^https:\/\/soundbuddy\.online\/.+\.(png|jpe?g)$/.test(ogImage)) {
  problems.push(`og:image must be an absolute https://soundbuddy.online/ PNG or JPEG URL, got "${ogImage}".`);
} else {
  const ogFile = fileURLToPath(new URL(`../dist${new URL(ogImage).pathname}`, import.meta.url));
  try {
    await access(ogFile);
  } catch {
    problems.push(`og:image points at ${ogImage}, but ${ogFile} is not in the build.`);
  }
}
if (meta('og:image:width') !== OG_IMAGE_WIDTH || meta('og:image:height') !== OG_IMAGE_HEIGHT) {
  problems.push(`og:image:width/height must be ${OG_IMAGE_WIDTH}x${OG_IMAGE_HEIGHT}.`);
}
if (!meta('og:image:alt').trim()) {
  problems.push('og:image:alt is missing.');
}
if (meta('twitter:card') && meta('twitter:image') !== ogImage) {
  problems.push('twitter:image must match og:image when a twitter:card is set.');
}
if (!/<link rel="canonical" href="https:\/\/soundbuddy\.online\//.test(html)) {
  problems.push('Expected an absolute canonical link.');
}

const proofIdx = html.indexOf('id="proof"');
const howIdx = html.indexOf('id="how"');
const pricingIdx = html.indexOf('id="pricing"');
const sysreqIdx = html.indexOf('System requirements');

if (proofIdx === -1) {
  problems.push('Expected an #proof "real app proof" section.');
}
if (howIdx === -1) {
  problems.push('Expected an #how section.');
}
if (pricingIdx === -1) {
  problems.push('Expected a #pricing section.');
}

if (/href="\/browser/.test(html)) {
  problems.push(
    'The homepage links to /browser, but there is no browser version — Sound Buddy is apps only (Mac/iOS) and /browser redirects home. Remove the link.',
  );
}

if (proofIdx !== -1 && pricingIdx !== -1 && !(proofIdx < pricingIdx)) {
  problems.push('#proof must render before #pricing (buyer story before purchase).');
}

if (proofIdx !== -1 && pricingIdx !== -1) {
  const proofSection = html.slice(proofIdx, pricingIdx === -1 ? undefined : pricingIdx);
  if (!/Shape your target/i.test(proofSection)) {
    problems.push('#proof section must include the EQ target feature.');
  }
}

if (sysreqIdx === -1) {
  problems.push('Expected a "System requirements" section.');
} else if (pricingIdx !== -1 && !(sysreqIdx > pricingIdx)) {
  problems.push('"System requirements" must render after #pricing (buyer messaging before install docs).');
}

problems.push(...checkRequirementsAtCtas(html));

if (problems.length) {
  console.error(`✖ ${problems.length} homepage visual invariant(s) broken:`);
  for (const p of problems) console.error('  ' + p);
  process.exit(1);
}

console.log('✓ Homepage hero/proof/pricing ordering, screenshot and og:image invariants hold.');
