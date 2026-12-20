// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, vi } from 'vitest';
import * as path from 'path';

// Unpackaged electron: the loader resolves the dev fallback
// (packages/shared/dist-cjs) and loads the REAL, just-built CJS mix model.
vi.mock('electron', () => ({ app: { isPackaged: false } }));

import { loadMixModel, mixModelDir } from './mix-model-loader';
import { REPO_ROOT } from './ipc/shared';

describe('mix-model-loader', () => {
  it('resolves the shared dist-cjs build in dev', () => {
    expect(mixModelDir()).toBe(path.join(REPO_ROOT, 'packages', 'shared', 'dist-cjs'));
  });

  it('loads the runtime mix model the Python engine mirrors', () => {
    const mm = loadMixModel();
    const tracks = [{ id: 't1', kind: 'mono' as const }];
    const mix = mm.defaultSessionMix(tracks);
    expect(mm.validateSessionMix(mix, tracks)).toEqual([]);
    expect(mm.validateSessionMix({ version: 2 }, tracks)[0]).toMatch(/re-save the mix/);
    expect(mm.MIX_FILENAME).toBe('mix.json');
  });
});
