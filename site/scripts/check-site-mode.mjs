// Build the site in both PUBLIC_SITE_MODE variants deterministically — CI's
// main build is live-only (ci.yml sets PUBLIC_SITE_MODE: live), so nothing
// else in the pipeline proves the waitlist-mode build works or that the two
// modes' nav trim matches the #601 acceptance criteria. Asserts:
//   - the legal pages (/terms, /privacy, /refund) build and stay reachable,
//     with their footer cross-linking all three policies, in BOTH modes
//   - the waitlist homepage has no Download/Pricing/#pricing links but keeps
//     Terms + Privacy
//   - the live homepage keeps Download, Pricing, and the legal links
//   - /browser is not a built page in either mode — the browser version was
//     scrapped (apps only) and the path 301s home via _redirects. /download
//     is a Worker route (wrangler.jsonc run_worker_first) with no
//     PUBLIC_SITE_MODE reference in worker/, so it needs no static build
//     assertion here.
import { spawnSync } from 'node:child_process';
import { readFile, rm, access } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { checkBrowserRedirect } from './lib/routing-invariants.mjs';
import {
  LEGAL_PAGE_PATHS,
  checkWaitlistHomeInvariants,
  checkLiveHomeInvariants,
  checkLegalPageInvariants,
} from './lib/site-mode-invariants.mjs';

const siteRoot = fileURLToPath(new URL('..', import.meta.url));
const MODES = [
  ['waitlist', 'dist-waitlist'],
  ['live', 'dist-live'],
];

const problems = [];

for (const [mode, outDir] of MODES) {
  const outDirAbs = fileURLToPath(new URL(`../${outDir}/`, import.meta.url));
  await rm(outDirAbs, { recursive: true, force: true });

  const result = spawnSync('npx', ['astro', 'build', '--outDir', outDir], {
    env: { ...process.env, PUBLIC_SITE_MODE: mode },
    stdio: 'inherit',
    cwd: siteRoot,
  });
  if (result.status !== 0) {
    console.error(
      `✖ astro build failed in ${mode} mode — run \`PUBLIC_SITE_MODE=${mode} npx astro build\` in site/ to reproduce`,
    );
    process.exit(1);
  }

  for (const path of LEGAL_PAGE_PATHS) {
    const filePath = `${outDirAbs}${path}/index.html`;
    try {
      await access(filePath);
    } catch {
      problems.push(`[${mode}] ${path} did not build in ${mode} mode — legal pages must stay reachable in both modes (#601).`);
      continue;
    }
    const html = await readFile(filePath, 'utf8');
    problems.push(...checkLegalPageInvariants(html, path).map((p) => `[${mode}] ${p}`));
  }

  let indexHtml;
  try {
    indexHtml = await readFile(`${outDirAbs}index.html`, 'utf8');
  } catch {
    problems.push(`[${mode}] index.html did not build in ${mode} mode — cannot verify homepage nav trim (#601).`);
    continue;
  }
  const homeProblems = mode === 'waitlist' ? checkWaitlistHomeInvariants(indexHtml) : checkLiveHomeInvariants(indexHtml);
  problems.push(...homeProblems.map((p) => `[${mode}] ${p}`));

  for (const built of ['browser/index.html', 'browser.html']) {
    try {
      await access(`${outDirAbs}${built}`);
      problems.push(`[${mode}] ${built} was built — there is no browser version; delete the page and let _redirects send /browser home.`);
    } catch {
      // not built — expected
    }
  }
  let redirects = '';
  try {
    redirects = await readFile(`${outDirAbs}_redirects`, 'utf8');
  } catch {
    // reported below as a missing rule
  }
  problems.push(...checkBrowserRedirect(redirects).map((p) => `[${mode}] ${p}`));
}

if (problems.length) {
  console.error(`✖ ${problems.length} site-mode invariant(s) broken:`);
  for (const p of problems) console.error('  ' + p);
  process.exit(1);
}

console.log('✓ site-mode invariants hold (waitlist + live)');
