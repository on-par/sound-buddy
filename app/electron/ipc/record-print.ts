// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Thin IPC shim for the Record take's processed print (ADR-0174). The take
// itself starts and stops through start-record-take / stop-record-take
// (record-take.ts drives the injected runner); this file holds the real
// runner and the two extra channels: set-record-print-mix (hot-swap the
// running print's mix) and load-record-print-mix (pick a mix.json for the
// next take). Everything testable lives in ../live-print.ts.

import { app, dialog, ipcMain } from 'electron';
import { spawn } from 'child_process';
import * as fs from 'fs';
import { log } from '../logger';
import { isEntitled } from '../license';
import { REPO_ROOT, childEnv } from './shared';
import { resolveMixEngineBin } from '../mix-engine';
import { checkPrintMix, createLivePrintRunner, type LivePrintRunner } from '../live-print';
import type { LoadRecordPrintMixResult, OperationResult } from './api';
import type { SessionMix } from '@sound-buddy/shared';

export const PRINT_NOT_ENTITLED_ERROR = 'Printing a processed mix requires a Pro license.';
export const PRINT_MIX_UNREADABLE_ERROR = 'That file is not a readable mix.json — pick a mix saved from the Session tab.';

export const livePrintRunner: LivePrintRunner = createLivePrintRunner({
  // stdin stays open: set-mix and stop lines are written to it.
  spawn: (command, args) => spawn(command, args, { env: childEnv(), stdio: ['pipe', 'pipe', 'pipe'] }),
  resolveBin: () => resolveMixEngineBin({
    isPackaged: app?.isPackaged === true,
    resourcesPath: process.resourcesPath ?? '',
    repoRoot: REPO_ROOT,
    env: process.env,
    exists: fs.existsSync,
  }),
  log,
});

/** Reads and checks a picked mix.json against the armed track count. */
export function loadPrintMixFile(path: string, trackCount: number, readFile: (p: string) => string): LoadRecordPrintMixResult {
  let raw: unknown;
  try {
    raw = JSON.parse(readFile(path));
  } catch {
    return { success: false, error: PRINT_MIX_UNREADABLE_ERROR };
  }
  const problem = checkPrintMix(raw, trackCount);
  return problem ? { success: false, error: problem } : { success: true, mix: raw as SessionMix, path };
}

export interface RecordPrintIpcDeps {
  runner: LivePrintRunner;
  pickFile: () => Promise<string | null>;
  readFile: (p: string) => string;
  entitled: () => boolean;
}

export function registerRecordPrintHandlers(deps: RecordPrintIpcDeps = {
  runner: livePrintRunner,
  /* c8 ignore next 4 -- the native file picker; loadPrintMixFile holds the logic */
  pickFile: async () => {
    const r = await dialog.showOpenDialog({ properties: ['openFile'], filters: [{ name: 'Session mix', extensions: ['json'] }] });
    return r.canceled ? null : r.filePaths[0] ?? null;
  },
  readFile: (p) => fs.readFileSync(p, 'utf8'),
  entitled: () => isEntitled('live-monitoring'),
}): void {
  ipcMain.handle('set-record-print-mix', async (_event, raw: unknown): Promise<OperationResult> => {
    if (!deps.entitled()) return { success: false, error: PRINT_NOT_ENTITLED_ERROR };
    const tracks = (raw as { tracks?: unknown } | null)?.tracks;
    const problem = checkPrintMix(raw, Array.isArray(tracks) ? tracks.length : 0);
    if (problem) return { success: false, error: problem };
    return deps.runner.setMix(raw as SessionMix);
  });

  ipcMain.handle('load-record-print-mix', async (_event, trackCount: unknown): Promise<LoadRecordPrintMixResult | null> => {
    if (!deps.entitled()) return { success: false, error: PRINT_NOT_ENTITLED_ERROR };
    const count = typeof trackCount === 'number' && Number.isInteger(trackCount) && trackCount >= 0 ? trackCount : 0;
    const picked = await deps.pickFile();
    if (!picked) return null;
    return loadPrintMixFile(picked, count, deps.readFile);
  });
}
