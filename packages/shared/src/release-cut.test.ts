import { describe, expect, it } from 'vitest';
import {
  RELEASE_CUT_REFUSALS,
  evaluateMainCi,
  evaluateReleaseCutPreflight,
  parseReleaseCutArgs,
  releaseBranchName,
  type ReleaseCutState,
} from './release-cut.js';

const SHA = 'a'.repeat(40);
const GREEN_RUNS = [
  { workflowName: 'CI', status: 'completed', conclusion: 'success' },
  { workflowName: 'CodeQL', status: 'completed', conclusion: 'success' },
];

function state(overrides: Partial<ReleaseCutState> = {}): ReleaseCutState {
  return {
    version: '0.9.22',
    currentVersion: '0.9.21',
    porcelain: '',
    headSha: SHA,
    mainSha: SHA,
    tagExistsLocally: false,
    tagExistsOnOrigin: false,
    releaseBranchExistsOnOrigin: false,
    mainRuns: GREEN_RUNS,
    ...overrides,
  };
}

describe('parseReleaseCutArgs', () => {
  it('accepts an explicit x.y.z version', () => {
    expect(parseReleaseCutArgs(['0.9.22'])).toEqual({ ok: true, version: '0.9.22', dryRun: false });
  });

  it('accepts --dry-run in any position', () => {
    expect(parseReleaseCutArgs(['--dry-run', '1.2.3'])).toEqual({ ok: true, version: '1.2.3', dryRun: true });
  });

  it('strips a leading v', () => {
    expect(parseReleaseCutArgs(['v1.0.0'])).toEqual({ ok: true, version: '1.0.0', dryRun: false });
  });

  it('refuses a missing version', () => {
    expect(parseReleaseCutArgs(['--dry-run'])).toEqual({ ok: false, code: 'missing-version' });
  });

  it('refuses bump keywords and malformed versions', () => {
    for (const bad of ['patch', 'minor', '1.2', '1.2.3.4', '01.2.3', '1.2.3-beta']) {
      expect(parseReleaseCutArgs([bad])).toEqual({ ok: false, code: 'bad-version' });
    }
  });

  it('refuses unknown flags and extra positionals', () => {
    expect(parseReleaseCutArgs(['1.2.3', '--yes'])).toEqual({ ok: false, code: 'unknown-argument' });
    expect(parseReleaseCutArgs(['1.2.3', '1.2.4'])).toEqual({ ok: false, code: 'unknown-argument' });
  });
});

describe('evaluateMainCi', () => {
  it('is green when every run on the commit completed successfully or was skipped', () => {
    expect(evaluateMainCi([...GREEN_RUNS, { workflowName: 'iOS', status: 'completed', conclusion: 'skipped' }])).toBe('green');
  });

  it('is none when no run exists for the commit', () => {
    expect(evaluateMainCi([])).toBe('none');
  });

  it('is pending while any run is still in progress', () => {
    expect(evaluateMainCi([GREEN_RUNS[0], { workflowName: 'CodeQL', status: 'in_progress', conclusion: '' }])).toBe('pending');
  });

  it('is failed when any completed run did not succeed', () => {
    expect(evaluateMainCi([GREEN_RUNS[0], { workflowName: 'CodeQL', status: 'completed', conclusion: 'failure' }])).toBe('failed');
  });

  it('prefers failed over pending', () => {
    expect(
      evaluateMainCi([
        { workflowName: 'CI', status: 'completed', conclusion: 'cancelled' },
        { workflowName: 'CodeQL', status: 'queued', conclusion: '' },
      ]),
    ).toBe('failed');
  });
});

describe('evaluateReleaseCutPreflight', () => {
  it('passes a clean worktree at a green origin/main with a fresh, newer version', () => {
    expect(evaluateReleaseCutPreflight(state())).toEqual({ ok: true, refusals: [] });
  });

  it('refuses when the tag already exists locally or on origin', () => {
    expect(evaluateReleaseCutPreflight(state({ tagExistsLocally: true })).refusals).toEqual(['tag-exists']);
    expect(evaluateReleaseCutPreflight(state({ tagExistsOnOrigin: true })).refusals).toEqual(['tag-exists']);
  });

  it('refuses a dirty worktree, including a stray version bump', () => {
    expect(evaluateReleaseCutPreflight(state({ porcelain: ' M app/src/x.ts\n' })).refusals).toEqual(['dirty-worktree']);
    expect(evaluateReleaseCutPreflight(state({ porcelain: ' M app/package.json\n' })).refusals).toEqual(['dirty-worktree']);
  });

  it('refuses when HEAD is not origin/main', () => {
    expect(evaluateReleaseCutPreflight(state({ headSha: 'b'.repeat(40) })).refusals).toEqual(['head-not-origin-main']);
  });

  it('refuses unless CI on origin/main is green', () => {
    expect(evaluateReleaseCutPreflight(state({ mainRuns: [] })).refusals).toEqual(['main-ci-not-green']);
    expect(
      evaluateReleaseCutPreflight(state({ mainRuns: [{ workflowName: 'CI', status: 'in_progress', conclusion: '' }] })).refusals,
    ).toEqual(['main-ci-not-green']);
  });

  it('refuses a version that is not newer than the current one', () => {
    expect(evaluateReleaseCutPreflight(state({ version: '0.9.21' })).refusals).toEqual(['version-not-newer']);
    expect(evaluateReleaseCutPreflight(state({ version: '0.8.99' })).refusals).toEqual(['version-not-newer']);
  });

  it('refuses when the release/vX.Y.Z branch already exists on origin', () => {
    expect(evaluateReleaseCutPreflight(state({ releaseBranchExistsOnOrigin: true })).refusals).toEqual(['release-branch-exists']);
  });

  it('reports every refusal at once', () => {
    const verdict = evaluateReleaseCutPreflight(state({ tagExistsOnOrigin: true, porcelain: '?? x\n', mainRuns: [] }));
    expect(verdict.ok).toBe(false);
    expect(verdict.refusals).toEqual(['tag-exists', 'dirty-worktree', 'main-ci-not-green']);
  });

  it('has a refusal message for every code', () => {
    for (const code of ['tag-exists', 'dirty-worktree', 'head-not-origin-main', 'main-ci-not-green', 'version-not-newer', 'release-branch-exists', 'missing-version', 'bad-version', 'unknown-argument'] as const) {
      expect(RELEASE_CUT_REFUSALS[code].length).toBeGreaterThan(0);
    }
  });
});

describe('releaseBranchName', () => {
  it('names the bump branch release/vX.Y.Z', () => {
    expect(releaseBranchName('0.9.22')).toBe('release/v0.9.22');
  });
});
