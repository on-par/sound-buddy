// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Loads the runtime SessionMix model (ADR-0168) from @sound-buddy/shared. The
// package ships ESM and the app's main process compiles CommonJS with zero
// node_modules in the packaged .app, so the shared package gains a CJS-only
// build of just mix-model.ts (packages/shared/tsconfig.cjs.json), shipped as
// Contents/Resources/shared and loaded through loadBundledCjs — the same
// pattern as ./scene-inspector-loader.ts and ./ipc/engine-loader.ts.

import { bundledResourceDir, loadBundledCjs } from './bundled-cjs-loader';

export type MixModelModule = typeof import('../../packages/shared/dist-cjs/mix-model');

export function mixModelDir(): string {
  return bundledResourceDir('shared');
}

export function loadMixModel(): MixModelModule {
  return loadBundledCjs<MixModelModule>('shared', 'mix-model.js');
}
