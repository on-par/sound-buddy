// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => '/tmp/sound-buddy-test' },
}));

import {
  SOUNDCHECK_IPC,
  SOUNDCHECK_MODE_ID,
  SOUNDCHECK_ROLES,
  SOUNDCHECK_STATE_CHANNEL,
  SOUNDCHECK_TAB_ISLAND_ID,
  SOUNDCHECK_VERDICTS,
  VIRTUAL_SOUNDCHECK_APPLY_SETTING,
  VIRTUAL_SOUNDCHECK_FLAG_ID,
} from './virtual-soundcheck-contract';
import { loadEngineSoundcheck } from './engine-loader';

describe('virtual soundcheck IPC contract', () => {
  it('pins every request channel and the push channel by name', () => {
    expect(Object.values(SOUNDCHECK_IPC)).toEqual([
      'start-soundcheck-session',
      'stop-soundcheck-session',
      'start-soundcheck-channel',
      'stop-soundcheck-channel',
      'arm-soundcheck-apply',
      'disarm-soundcheck-apply',
      'apply-soundcheck-step',
      'run-soundcheck-auto-mix',
      'revert-soundcheck-channel',
      'revert-soundcheck-session',
      'get-soundcheck-state',
    ]);
    expect(SOUNDCHECK_STATE_CHANNEL).toBe('soundcheck-state');
  });

  it('pins the flag, setting, mode and island ids', () => {
    expect(VIRTUAL_SOUNDCHECK_FLAG_ID).toBe('virtualSoundcheck');
    expect(VIRTUAL_SOUNDCHECK_APPLY_SETTING).toBe('virtualSoundcheckApplyEnabled');
    expect(SOUNDCHECK_MODE_ID).toBe('soundcheck');
    expect(SOUNDCHECK_TAB_ISLAND_ID).toBe(`tab-${SOUNDCHECK_MODE_ID}`);
  });

  it('has no imports, so preload and the renderer can both compile it', () => {
    const src = fs.readFileSync(path.join(__dirname, 'virtual-soundcheck-contract.ts'), 'utf8');
    expect(src).not.toMatch(/^\s*import\b|\brequire\(|\bfrom\s+['"]/m);
  });

  it('keeps its role and verdict ids equal to the engine ids', () => {
    const engine = loadEngineSoundcheck();
    expect(SOUNDCHECK_ROLES).toEqual(engine.SOUNDCHECK_ROLES);
    expect(SOUNDCHECK_VERDICTS).toEqual(engine.SOUNDCHECK_VERDICTS);
  });
});
