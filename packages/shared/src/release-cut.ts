// One-call release decision logic (`npm run release -- X.Y.Z`). Pure functions
// only — scripts/release-cut.mjs gathers git/gh state, calls these, and acts.
// Unlike scripts/release.sh it runs from any linked worktree, requires an
// explicit version, pushes only the tag, and lands the version bump on main via
// a release/vX.Y.Z PR instead of pushing a branch to main.

import { isNewerVersion } from './release-smoke.js';
import { classifyWorkingTree } from './release-publish.js';

export type ReleaseCutArgError = 'missing-version' | 'bad-version' | 'unknown-argument';
export type ReleaseCutRefusal =
  | 'tag-exists'
  | 'dirty-worktree'
  | 'head-not-origin-main'
  | 'main-ci-not-green'
  | 'version-not-newer'
  | 'release-branch-exists';

/** Operator-facing text for each code; tests assert codes, not this copy. */
export const RELEASE_CUT_REFUSALS: Record<ReleaseCutArgError | ReleaseCutRefusal, string> = {
  'missing-version': 'pass the version to release, e.g. npm run release -- 0.9.22 (add --dry-run to preview)',
  'bad-version': 'the version must be plain x.y.z, e.g. 0.9.22',
  'unknown-argument': 'usage: npm run release -- <x.y.z> [--dry-run]',
  'tag-exists': 'that tag already exists locally or on origin — pick the next version',
  'dirty-worktree': 'the worktree has uncommitted changes — commit or discard them first',
  'head-not-origin-main': 'HEAD is not origin/main — run: git fetch origin && git switch --detach origin/main',
  'main-ci-not-green': 'CI on origin/main HEAD is not green yet — wait for it or fix main first',
  'version-not-newer': 'the version must be newer than app/package.json on origin/main',
  'release-branch-exists': 'the release/vX.Y.Z branch already exists on origin — delete it or pick the next version',
};

const LEADING_V = /^v/;
// Plain x.y.z with no leading zeros (stricter than SEMVER_PATTERN, which allows 01.2.3).
const RELEASE_VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const DRY_RUN_FLAG = '--dry-run';

export type ReleaseCutArgs = { ok: true; version: string; dryRun: boolean } | { ok: false; code: ReleaseCutArgError };

export function parseReleaseCutArgs(argv: readonly string[]): ReleaseCutArgs {
  let dryRun = false;
  const positional: string[] = [];
  for (const arg of argv) {
    if (arg === DRY_RUN_FLAG) dryRun = true;
    else if (arg.startsWith('-')) return { ok: false, code: 'unknown-argument' };
    else positional.push(arg);
  }
  if (positional.length === 0) return { ok: false, code: 'missing-version' };
  if (positional.length > 1) return { ok: false, code: 'unknown-argument' };
  const version = positional[0].replace(LEADING_V, '');
  if (!RELEASE_VERSION_PATTERN.test(version)) return { ok: false, code: 'bad-version' };
  return { ok: true, version, dryRun };
}

/** One entry of `gh run list --commit <sha> --json workflowName,status,conclusion`. */
export interface CommitRun {
  workflowName: string;
  status: string;
  conclusion: string;
}

export type MainCiState = 'green' | 'pending' | 'failed' | 'none';

const PASSING_CONCLUSIONS = new Set(['success', 'skipped', 'neutral']);
const COMPLETED_STATUS = 'completed';

export function evaluateMainCi(runs: readonly CommitRun[]): MainCiState {
  if (runs.length === 0) return 'none';
  const completed = runs.filter((r) => r.status === COMPLETED_STATUS);
  if (completed.some((r) => !PASSING_CONCLUSIONS.has(r.conclusion))) return 'failed';
  return completed.length === runs.length ? 'green' : 'pending';
}

export interface ReleaseCutState {
  version: string;
  /** app/package.json version on origin/main. */
  currentVersion: string;
  porcelain: string;
  headSha: string;
  mainSha: string;
  tagExistsLocally: boolean;
  tagExistsOnOrigin: boolean;
  releaseBranchExistsOnOrigin: boolean;
  mainRuns: readonly CommitRun[];
}

export interface ReleaseCutVerdict {
  ok: boolean;
  refusals: ReleaseCutRefusal[];
}

export function evaluateReleaseCutPreflight(state: ReleaseCutState): ReleaseCutVerdict {
  const refusals: ReleaseCutRefusal[] = [];
  if (state.tagExistsLocally || state.tagExistsOnOrigin) refusals.push('tag-exists');
  if (classifyWorkingTree(state.porcelain) !== 'clean') refusals.push('dirty-worktree');
  if (state.headSha !== state.mainSha) refusals.push('head-not-origin-main');
  if (evaluateMainCi(state.mainRuns) !== 'green') refusals.push('main-ci-not-green');
  if (!isNewerVersion(state.version, state.currentVersion)) refusals.push('version-not-newer');
  if (state.releaseBranchExistsOnOrigin) refusals.push('release-branch-exists');
  return { ok: refusals.length === 0, refusals };
}

export function releaseBranchName(version: string): string {
  return `release/v${version}`;
}
