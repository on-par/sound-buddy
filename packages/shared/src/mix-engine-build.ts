// Build-time plan for the native mix helper, sb-mix-engine (#1936, ADR-0171).
// Pure constants/predicates only — app/build/afterPack.js does the I/O: it runs
// `swift build` with these args, copies the product into
// Contents/Resources/bin (signed there with the rest of bin/), and gates the
// build on the copied helper actually listing an Apple built-in Audio Unit.

export const MIX_ENGINE_BINARY = 'sb-mix-engine';
/** Repo-relative Swift package directory. */
export const MIX_ENGINE_PACKAGE_DIR = 'native/mix-engine';
/** Apple Silicon only, like the rest of the app (electron-builder.yml mac.target). */
export const MIX_ENGINE_ARCH = 'arm64';
/** AUNBandEQ ships with every macOS, so a working helper always lists it. */
export const MIX_ENGINE_SMOKE_PLUGIN = 'aufx:nbeq:appl';

export function mixEngineBuildArgs(packageDir: string): string[] {
  return [
    'build', '-c', 'release', '--arch', MIX_ENGINE_ARCH,
    '--package-path', packageDir, '--product', MIX_ENGINE_BINARY,
  ];
}

/** Same build, printing the products directory. SwiftPM's layout differs
 *  between toolchains (`.build/arm64-apple-macosx/release` on Xcode 16,
 *  `.build/out/Products/Release` on newer ones), so ask instead of guessing. */
export function mixEngineBinPathArgs(packageDir: string): string[] {
  return [...mixEngineBuildArgs(packageDir), '--show-bin-path'];
}

/** The helper inside the directory `--show-bin-path` printed. */
export function mixEngineBuiltBinary(binPath: string): string {
  let dir = binPath.trim();
  // Strip trailing slashes with a loop, not /\/+$/ (polynomial ReDoS on long slash runs).
  while (dir.endsWith('/')) dir = dir.slice(0, -1);
  return `${dir}/${MIX_ENGINE_BINARY}`;
}

export type MixEngineSmokeVerdict = { ok: true; count: number } | { ok: false; reason: string };

/** Checks `sb-mix-engine list-plugins` stdout (one NDJSON `plugins` event). */
export function checkMixEngineListPlugins(stdout: string): MixEngineSmokeVerdict {
  const lines = stdout.trim().split('\n');
  const line = lines[lines.length - 1]; // split always yields ≥1 element
  if (!line) return { ok: false, reason: 'sb-mix-engine list-plugins printed no output' };
  let event: { type?: unknown; plugins?: unknown };
  try {
    event = JSON.parse(line) as typeof event;
  } catch {
    return { ok: false, reason: `sb-mix-engine list-plugins output is not JSON: ${line.slice(0, 200)}` };
  }
  if (event.type !== 'plugins') {
    return { ok: false, reason: `sb-mix-engine list-plugins sent a "${String(event.type)}" event: ${line.slice(0, 200)}` };
  }
  const plugins = Array.isArray(event.plugins) ? (event.plugins as Array<{ componentId?: unknown }>) : [];
  if (!plugins.some((p) => p.componentId === MIX_ENGINE_SMOKE_PLUGIN)) {
    return { ok: false, reason: `sb-mix-engine list-plugins did not list Apple's ${MIX_ENGINE_SMOKE_PLUGIN} (AUNBandEQ)` };
  }
  return { ok: true, count: plugins.length };
}
