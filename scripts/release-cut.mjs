#!/usr/bin/env node
//
// One-call release: `npm run release -- 0.9.22` (add `--dry-run` to stop after
// preflight). Runs from any linked git worktree.
//
//   1. preflight: explicit x.y.z, tag not taken, clean worktree, HEAD ==
//      origin/main, CI on origin/main green (packages/shared/src/release-cut.ts)
//   2. bump app/package.json (+lock), commit "release: vX.Y.Z" (hooks run),
//      tag vX.Y.Z, push ONLY the tag
//   3. watch the release.yml run for the tag (fails loudly)
//   4. verify /download + latest.json via scripts/release-smoke.mjs
//   5. push the bump commit to release/vX.Y.Z and open a PR so main catches up
//
// It never pushes to main and never merges. gh must already be authenticated.

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SOURCE_REPO = 'on-par/sound-buddy';
const RELEASE_WORKFLOW = 'release.yml';
const MAIN_BRANCH = 'main';
const RUN_LOOKUP_ATTEMPTS = 40; // 40 × 15s = 10 minutes for the tag push to register a run
const RUN_LOOKUP_INTERVAL_MS = 15_000;
const SMOKE_ATTEMPTS = 10; // 10 × 30s — the site/CDN can lag the promote step briefly
const SMOKE_INTERVAL_MS = 30_000;

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const APP = join(ROOT, 'app');

const say = (msg) => console.log(`\x1b[1;34m==>\x1b[0m ${msg}`);
const die = (msg) => {
  console.error(`\x1b[1;31merror:\x1b[0m ${msg}`);
  process.exit(1);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Run a command; returns { status, stdout }. `inherit` streams output (hooks, gh run watch). */
function run(cmd, args, { cwd = ROOT, inherit = false } = {}) {
  const res = spawnSync(cmd, args, { cwd, encoding: 'utf8', stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'] });
  return { status: res.status ?? 1, stdout: (res.stdout ?? '').trim() };
}

/** Run a command that must succeed; on failure print one line with the step id + exit code. */
function must(id, cmd, args, opts) {
  const res = run(cmd, args, opts);
  if (res.status !== 0) die(`${id} failed (exit ${res.status})`);
  return res.stdout;
}

/** Parse JSON from gh; on bad output warn with the id and return the fallback. */
function parseJson(id, text, fallback) {
  try {
    return JSON.parse(text);
  } catch {
    console.warn(`warn: ${id} returned unparsable JSON (length ${text.length})`);
    return fallback;
  }
}

/** `git ls-remote --exit-code` exits 2 when the ref is absent; any other failure must stop the release. */
const LS_REMOTE_NOT_FOUND = 2;
function remoteRefExists(id, ref) {
  const res = run('git', ['ls-remote', '--exit-code', 'origin', ref]);
  if (res.status === 0) return true;
  if (res.status === LS_REMOTE_NOT_FOUND) return false;
  return die(`${id} failed (exit ${res.status}) — check network access and git auth for origin, then retry`);
}

// ── Build the shared logic and load it ───────────────────────────────────────
must('build packages/shared', 'npm', ['run', 'build', '-w', '@sound-buddy/shared']);
const shared = await import(join(ROOT, 'packages/shared/dist/index.js'));
const { parseReleaseCutArgs, evaluateReleaseCutPreflight, evaluateMainCi, releaseBranchName, RELEASE_CUT_REFUSALS } = shared;

const args = parseReleaseCutArgs(process.argv.slice(2));
if (!args.ok) die(`${args.code}: ${RELEASE_CUT_REFUSALS[args.code]}`);
const { version, dryRun } = args;
const tag = `v${version}`;
const branch = releaseBranchName(version);

// ── Preflight ────────────────────────────────────────────────────────────────
say(`Preflight for ${tag}${dryRun ? ' (dry run)' : ''}`);
must('gh auth status', 'gh', ['auth', 'status']);
must('git fetch origin main + tags', 'git', ['fetch', '-q', '--tags', 'origin', MAIN_BRANCH]);

const mainSha = must('resolve origin/main', 'git', ['rev-parse', `origin/${MAIN_BRANCH}`]);
const headSha = must('resolve HEAD', 'git', ['rev-parse', 'HEAD']);
const mainPkg = must('read origin/main app/package.json', 'git', ['show', `origin/${MAIN_BRANCH}:app/package.json`]);
const currentVersion = parseJson('origin/main app/package.json', mainPkg, {}).version;
if (typeof currentVersion !== 'string') die('origin/main app/package.json has no readable version — fix it on main, then retry');
const mainRunsJson = must('gh run list (origin/main)', 'gh', [
  'run', 'list', '-R', SOURCE_REPO, '--commit', mainSha, '--json', 'workflowName,status,conclusion',
]);
const mainRuns = parseJson('gh run list (origin/main)', mainRunsJson, []);

const state = {
  version,
  currentVersion,
  porcelain: must('git status', 'git', ['status', '--porcelain']),
  headSha,
  mainSha,
  tagExistsLocally: run('git', ['rev-parse', '-q', '--verify', `refs/tags/${tag}`]).status === 0,
  tagExistsOnOrigin: remoteRefExists('git ls-remote (tag)', `refs/tags/${tag}`),
  releaseBranchExistsOnOrigin: remoteRefExists('git ls-remote (release branch)', `refs/heads/${branch}`),
  mainRuns,
};
const verdict = evaluateReleaseCutPreflight(state);
if (!verdict.ok) {
  for (const code of verdict.refusals) console.error(`  ${code}: ${RELEASE_CUT_REFUSALS[code]}`);
  die(`refusing to release ${tag} (main CI: ${evaluateMainCi(mainRuns)})`);
}
say(`OK: ${currentVersion} → ${version}, origin/main ${mainSha.slice(0, 12)} is green`);

if (dryRun) {
  say('Dry run — would: bump app/package.json, commit, tag, push tag only, watch release.yml,');
  say(`verify /download + latest.json, push ${branch} and open PR "release: ${tag}". Stopping.`);
  process.exit(0);
}

// ── Bump, commit, tag, push the tag only ─────────────────────────────────────
say(`Bumping app/package.json to ${version}`);
must('npm version', 'npm', ['version', version, '--no-git-tag-version'], { cwd: APP });
must('git add', 'git', ['add', 'app/package.json', 'app/package-lock.json']);
must('git commit', 'git', ['commit', '-m', `release: ${tag}`], { inherit: true });
must('git tag', 'git', ['tag', tag]);
const commitVersion = JSON.parse(readFileSync(join(APP, 'package.json'), 'utf8')).version;
if (commitVersion !== version) die(`version check failed: app/package.json is ${commitVersion}, expected ${version}`);
must('git push tag', 'git', ['push', 'origin', `refs/tags/${tag}`]);
say(`Pushed ${tag}`);

// ── Watch the release workflow ───────────────────────────────────────────────
say(`Waiting for the ${RELEASE_WORKFLOW} run for ${tag} (build + notarization typically 15-40 minutes)`);
let runInfo = null;
for (let attempt = 1; attempt <= RUN_LOOKUP_ATTEMPTS && !runInfo; attempt++) {
  const res = run('gh', ['run', 'list', '-R', SOURCE_REPO, '--workflow', RELEASE_WORKFLOW, '--branch', tag, '--limit', '1', '--json', 'databaseId,url']);
  if (res.status !== 0) console.warn(`warn: gh run list (${tag}) exit ${res.status}, retrying`);
  else runInfo = parseJson(`gh run list (${tag})`, res.stdout, [])[0] ?? null;
  if (!runInfo) await sleep(RUN_LOOKUP_INTERVAL_MS);
}
if (!runInfo) die(`no ${RELEASE_WORKFLOW} run appeared for ${tag} — check https://github.com/${SOURCE_REPO}/actions/workflows/${RELEASE_WORKFLOW}`);
say(`CI run: ${runInfo.url}`);
const watch = run('gh', ['run', 'watch', String(runInfo.databaseId), '-R', SOURCE_REPO, '--exit-status'], { inherit: true });
if (watch.status !== 0) {
  die(`release run failed (exit ${watch.status}): ${runInfo.url} — inspect: gh run view ${runInfo.databaseId} -R ${SOURCE_REPO} --log-failed. The bump commit is local only; re-cut with the next version after fixing.`);
}

// ── Verify /download → dmg and latest.json → version ─────────────────────────
say('Verifying soundbuddy.online/download and latest.json');
let smokeOk = false;
for (let attempt = 1; attempt <= SMOKE_ATTEMPTS && !smokeOk; attempt++) {
  const smoke = run('node', [join(ROOT, 'scripts/release-smoke.mjs'), tag], { inherit: true });
  smokeOk = smoke.status === 0;
  if (!smokeOk) {
    console.warn(`warn: release-smoke ${tag} attempt ${attempt}/${SMOKE_ATTEMPTS} exit ${smoke.status}`);
    if (attempt < SMOKE_ATTEMPTS) await sleep(SMOKE_INTERVAL_MS);
  }
}
if (!smokeOk) die(`published ${tag} but the release channel check never passed — run: npm run smoke:release -- ${tag}`);

// ── Land the version bump on main via a PR (never push to main) ──────────────
say(`Pushing the bump commit to ${branch} and opening a PR`);
must('git push release branch', 'git', ['push', 'origin', `HEAD:refs/heads/${branch}`]);
const prUrl = must('gh pr create', 'gh', [
  'pr', 'create', '-R', SOURCE_REPO, '--base', MAIN_BRANCH, '--head', branch,
  '--title', `release: ${tag}`,
  '--body', `Version bump for ${tag}, which is already tagged, built, and published. Merge so main catches up.`,
]);
say(`Done — ${tag} is live. Bump PR: ${prUrl}`);
