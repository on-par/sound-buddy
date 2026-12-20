// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Thin IPC shim over electron/mix-engine.ts (#1936, ADR-0171): validate what
// the renderer sent, gate the render like virtual-soundcheck playback, and
// forward the helper's events on `mix-render-event`. All process handling
// lives in the injected runner.

import { app, ipcMain } from 'electron';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { log } from '../logger';
import { isEntitled } from '../license';
import { REPO_ROOT, childEnv } from './shared';
import { createMixEngineRunner, resolveMixEngineBin, type MixEngineRunner } from '../mix-engine';
import type { RenderMixNativeOpts } from './api';

/** A tail longer than this is almost certainly a mistake (it is silence). */
export const MAX_TAIL_SECONDS = 600;

export type RenderOptsVerdict = { ok: true; opts: RenderMixNativeOpts } | { ok: false; error: string };

const isAbs = (v: unknown): v is string => typeof v === 'string' && path.isAbsolute(v);

/** Never trust the renderer: absolute paths only, bounded tail. */
export function validateRenderOpts(raw: unknown): RenderOptsVerdict {
  const o = (raw ?? {}) as Record<string, unknown>;
  if (!isAbs(o.sessionDir)) return { ok: false, error: 'Pick a captured session folder to render.' };
  const opts: RenderMixNativeOpts = { sessionDir: o.sessionDir };
  if (o.mixPath !== undefined) {
    if (!isAbs(o.mixPath)) return { ok: false, error: 'The mix.json path must be absolute — re-save the mix from the Session tab.' };
    opts.mixPath = o.mixPath;
  }
  if (o.outDir !== undefined) {
    if (!isAbs(o.outDir)) return { ok: false, error: 'Pick an output folder for the render.' };
    opts.outDir = o.outDir;
  }
  if (o.tailSeconds !== undefined) {
    const t = o.tailSeconds;
    if (typeof t !== 'number' || !Number.isFinite(t) || t < 0 || t > MAX_TAIL_SECONDS) {
      return { ok: false, error: `The render tail must be 0–${MAX_TAIL_SECONDS} seconds.` };
    }
    opts.tailSeconds = t;
  }
  return { ok: true, opts };
}

export const mixEngineRunner: MixEngineRunner = createMixEngineRunner({
  spawn: (command, args) => spawn(command, args, { env: childEnv(), stdio: ['ignore', 'pipe', 'pipe'] }),
  resolveBin: () => resolveMixEngineBin({
    isPackaged: app?.isPackaged === true,
    resourcesPath: process.resourcesPath ?? '',
    repoRoot: REPO_ROOT,
    env: process.env,
    exists: fs.existsSync,
  }),
  log,
});

export function registerMixEngineHandlers(runner: MixEngineRunner = mixEngineRunner): void {
  ipcMain.handle('list-mix-plugins', async () => runner.listPlugins());

  ipcMain.handle('render-mix-native', async (event, raw: unknown) => {
    if (!isEntitled('virtual-soundcheck')) {
      return { success: false, error: 'Rendering a session mix requires a Pro license.' };
    }
    const verdict = validateRenderOpts(raw);
    if (!verdict.ok) return { success: false, error: verdict.error };
    const wc = event.sender;
    return runner.render(verdict.opts, (e) => {
      if (!wc.isDestroyed()) wc.send('mix-render-event', e);
    });
  });

  ipcMain.handle('cancel-render-mix-native', async () => runner.cancel());
}
