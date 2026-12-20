import { describe, expect, it } from 'vitest';
import {
  MIX_ENGINE_BINARY,
  MIX_ENGINE_PACKAGE_DIR,
  MIX_ENGINE_SMOKE_PLUGIN,
  mixEngineBuildArgs,
  mixEngineBinPathArgs,
  mixEngineBuiltBinary,
  checkMixEngineListPlugins,
} from './mix-engine-build.js';

describe('sb-mix-engine build plan (#1936)', () => {
  it('pins the helper name and package location', () => {
    expect(MIX_ENGINE_BINARY).toBe('sb-mix-engine');
    expect(MIX_ENGINE_PACKAGE_DIR).toBe('native/mix-engine');
  });

  it('builds a release arm64 binary of just the helper product', () => {
    expect(mixEngineBuildArgs('/repo/native/mix-engine')).toEqual([
      'build', '-c', 'release', '--arch', 'arm64',
      '--package-path', '/repo/native/mix-engine', '--product', 'sb-mix-engine',
    ]);
  });

  it('asks SwiftPM for the product dir, since its layout differs between toolchains', () => {
    expect(mixEngineBinPathArgs('/p')).toEqual([...mixEngineBuildArgs('/p'), '--show-bin-path']);
  });

  it('joins the reported bin path with the product name', () => {
    expect(mixEngineBuiltBinary('/p/.build/arm64-apple-macosx/release\n')).toBe('/p/.build/arm64-apple-macosx/release/sb-mix-engine');
    expect(mixEngineBuiltBinary('/p/.build/out/Products/Release/')).toBe('/p/.build/out/Products/Release/sb-mix-engine');
    expect(mixEngineBuiltBinary('/p/r///\n')).toBe('/p/r/sb-mix-engine');
    // Linear-time trailing-slash strip: a pathological run of slashes stays fast (CodeQL js/polynomial-redos).
    expect(mixEngineBuiltBinary('/' + '/'.repeat(100_000) + 'x')).toBe('/' + '/'.repeat(100_000) + 'x/sb-mix-engine');
  });
});

describe('checkMixEngineListPlugins', () => {
  const line = (plugins: unknown) => JSON.stringify({ type: 'plugins', plugins });

  it('accepts a listing that includes an Apple built-in effect', () => {
    const out = line([{ componentId: MIX_ENGINE_SMOKE_PLUGIN, name: 'AUNBandEQ', manufacturer: 'Apple', hasCustomView: true }]);
    expect(checkMixEngineListPlugins(out)).toEqual({ ok: true, count: 1 });
  });

  it('rejects output that is not a plugins event', () => {
    expect(checkMixEngineListPlugins('')).toEqual({ ok: false, reason: expect.stringContaining('no output') });
    expect(checkMixEngineListPlugins('not json')).toEqual({ ok: false, reason: expect.stringContaining('not JSON') });
    expect(checkMixEngineListPlugins(JSON.stringify({ type: 'error', message: 'x' })))
      .toEqual({ ok: false, reason: expect.stringContaining('"error"') });
  });

  it('rejects a listing missing the Apple smoke plugin', () => {
    expect(checkMixEngineListPlugins(line([]))).toEqual({ ok: false, reason: expect.stringContaining(MIX_ENGINE_SMOKE_PLUGIN) });
    expect(checkMixEngineListPlugins(JSON.stringify({ type: 'plugins' })))
      .toEqual({ ok: false, reason: expect.stringContaining(MIX_ENGINE_SMOKE_PLUGIN) });
  });
});
