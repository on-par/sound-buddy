import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Exercises the pure-bash version helpers of probe-macos-floor.sh (#1840) by
// sourcing the script (its main() only runs when executed). The Mach-O walk
// itself needs otool/lipo/PlistBuddy and is proven by CI's macos-packaged job.
const SCRIPT = fileURLToPath(new URL('./probe-macos-floor.sh', import.meta.url));

function run(fn, ...args) {
  const r = spawnSync('bash', ['-c', `source "$0"; ${fn} "$@"`, SCRIPT, ...args], { encoding: 'utf8' });
  return { status: r.status, out: r.stdout.trim() };
}

describe('probe-macos-floor.sh version_cmp', () => {
  it.each([
    ['15.0', '15.0.0', '0'],
    ['15', '15.0.0', '0'],
    ['15.0.0', '15.0', '0'],
    ['14.0', '15.0', '-1'],
    ['15.1', '15.0.0', '1'],
    ['15.0.1', '15.0', '1'],
    ['26.0', '15.0', '1'],
    ['9.0', '10.0', '-1'],
    ['15.10', '15.9', '1'],
  ])('compares %s vs %s as %s', (a, b, want) => {
    expect(run('version_cmp', a, b)).toEqual({ status: 0, out: want });
  });

  it('rejects malformed versions', () => {
    expect(run('version_cmp', '15.x', '15.0').status).not.toBe(0);
    expect(run('version_cmp', '', '15.0').status).not.toBe(0);
  });
});

describe('probe-macos-floor.sh floor_verdict', () => {
  it('passes when the plist gate equals max(minos), treating 15.0 == 15.0.0', () => {
    const r = run('floor_verdict', '15.0', '15.0.0');
    expect(r.status).toBe(0);
    expect(r.out).toMatch(/^OK/);
  });

  it('passes with a warning when the plist gate is artificially above max(minos)', () => {
    const r = run('floor_verdict', '26.0', '15.0.0');
    expect(r.status).toBe(0);
    expect(r.out).toMatch(/ARTIFICIAL/);
  });

  it('fails when a bundled binary needs a newer macOS than the plist advertises', () => {
    const r = run('floor_verdict', '15.0', '26.0.0');
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/^FAIL/);
    expect(run('floor_verdict', '15.0', '15.0.1').status).toBe(1);
  });

  it('fails when the gate is unset, no minos was found, or a version is unparseable', () => {
    expect(run('floor_verdict', '(unset)', '15.0.0').status).toBe(1);
    expect(run('floor_verdict', '15.0', '').status).toBe(1);
    expect(run('floor_verdict', '15.0', 'garbage').status).toBe(1);
  });

  it('does not run main() (no bundle walk, no download) when sourced', () => {
    expect(execFileSync('bash', ['-c', 'source "$0"; echo sourced', SCRIPT], { encoding: 'utf8' }).trim()).toBe('sourced');
  });
});
