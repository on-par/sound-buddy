import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { changeScope } from './ci-change-scope.mjs';

const SCRIPT = fileURLToPath(new URL('./ci-change-scope.mjs', import.meta.url));

describe('changeScope', () => {
  it.each([
    ['only Markdown', ['README.md', 'assets/whats-new.md'], { docsOnly: true, skipMacos: true }],
    ['only site/', ['site/src/pages/index.astro'], { docsOnly: false, skipMacos: true }],
    ['only worker/', ['worker/src/index.ts'], { docsOnly: false, skipMacos: true }],
    ['site/, worker/ and Markdown', ['site/a.ts', 'worker/b.ts', 'TESTS.md'], { docsOnly: false, skipMacos: true }],
    ['worker/ plus app code', ['worker/b.ts', 'app/electron/main.ts'], { docsOnly: false, skipMacos: false }],
    ['a shared package', ['packages/license-policy/src/index.ts'], { docsOnly: false, skipMacos: false }],
    ['the workflow itself', ['.github/workflows/ci.yml'], { docsOnly: false, skipMacos: false }],
    ['a nested folder named site', ['app/site/x.ts'], { docsOnly: false, skipMacos: false }],
    ['a sibling with the same prefix', ['worker-tools/x.ts'], { docsOnly: false, skipMacos: false }],
    ['no files', [], { docsOnly: false, skipMacos: false }],
  ])('%s', (_name, files, expected) => {
    expect(changeScope(files)).toEqual(expected);
  });
});

describe('ci-change-scope CLI', () => {
  let dir;
  let base;
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  const commit = () => {
    git('add', '-A');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'x');
  };
  const run = (env) => {
    const output = path.join(dir, '.git', 'gh-output');
    writeFileSync(output, '');
    const result = spawnSync(process.execPath, [SCRIPT], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, GITHUB_OUTPUT: output, EVENT_NAME: 'pull_request', BASE_SHA: base, ...env },
    });
    return { status: result.status, output: readFileSync(output, 'utf8') };
  };

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'ci-change-scope-'));
    git('init', '-q');
    mkdirSync(path.join(dir, 'app'));
    writeFileSync(path.join(dir, 'app', 'code.ts'), 'export const value = 1;\n');
    commit();
    base = git('rev-parse', 'HEAD');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('writes both outputs for a worker-only pull request', () => {
    mkdirSync(path.join(dir, 'worker'));
    writeFileSync(path.join(dir, 'worker', 'a.ts'), 'x\n');
    commit();
    expect(run()).toEqual({ status: 0, output: 'docs_only=false\nskip_macos=true\n' });
  });

  it('counts app code renamed into worker/ as an app change', () => {
    mkdirSync(path.join(dir, 'worker'));
    git('mv', 'app/code.ts', 'worker/code.ts');
    commit();
    expect(run()).toEqual({ status: 0, output: 'docs_only=false\nskip_macos=false\n' });
  });

  it('never skips on a push', () => {
    expect(run({ EVENT_NAME: 'push', BASE_SHA: '' })).toEqual({
      status: 0,
      output: 'docs_only=false\nskip_macos=false\n',
    });
  });

  it('fails without writing outputs when the base commit is unknown', () => {
    const result = run({ BASE_SHA: '0'.repeat(40) });
    expect(result.status).not.toBe(0);
    expect(result.output).toBe('');
  });
});
