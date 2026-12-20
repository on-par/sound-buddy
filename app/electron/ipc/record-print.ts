// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Thin IPC shim for the Record take's processed print (ADR-0174). The take
// itself starts and stops through start-record-take / stop-record-take
// (record-take.ts drives the injected runner); this file holds the real
// runner and one extra channel, set-record-print-mix, which hot-swaps the
// running print's mix. Picking a mix reuses the Session mixer's
// load-session-mix (ADR-0173). Everything testable lives in ../live-print.ts.

import { app, ipcMain } from 'electron';
import { spawn } from 'child_process';
import * as fs from 'fs';
import { log } from '../logger';
import { isEntitled } from '../license';
import { REPO_ROOT, childEnv } from './shared';
import { resolveMixEngineBin } from '../mix-engine';
import { checkPrintMix, createLivePrintRunner, type LivePrintRunner } from '../live-print';
import type { OperationResult, SessionMixDto } from './api';

export const PRINT_NOT_ENTITLED_ERROR = 'Printing a processed mix requires a Pro license.';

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

export interface RecordPrintIpcDeps {
  runner: LivePrintRunner;
  entitled: () => boolean;
}

export function registerRecordPrintHandlers(deps: RecordPrintIpcDeps = {
  runner: livePrintRunner,
  entitled: () => isEntitled('live-monitoring'),
}): void {
  ipcMain.handle('set-record-print-mix', async (_event, raw: unknown): Promise<OperationResult> => {
    if (!deps.entitled()) return { success: false, error: PRINT_NOT_ENTITLED_ERROR };
    const tracks = (raw as { tracks?: unknown } | null)?.tracks;
    const problem = checkPrintMix(raw, Array.isArray(tracks) ? tracks.length : 0);
    if (problem) return { success: false, error: problem };
    return deps.runner.setMix(raw as SessionMixDto);
  });
}
