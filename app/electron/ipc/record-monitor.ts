// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Monitoring the Record tab's track list (#1844): see that each armed input
// is live (meters), and, when the engineer turns Hear on, hear it (stream.py
// --monitor-out folds the armed inputs to stereo on the default output). One
// stream.py per armed device, on slots of their own. Never --session-dir or
// --record, so monitoring writes nothing, and never start-live or
// start-measurement, so the Analyze Listen / RTA stream is never stopped,
// replaced or retargeted. Recording (record-take.ts) runs its own processes
// next to these, so starting or stopping a take leaves monitoring alone.
// See docs/analyze-record-monitor-states.md.
// Behind the SOUND_BUDDY_FEATURES `record` flag (default off): with it off
// start-record-monitor refuses; stop-record-monitor stays a harmless no-op.

import { ipcMain } from 'electron';
import { log, logWarn, logError } from '../logger';
import { isEntitled } from '../license';
import { pythonBin, childEnv, STREAM_SCRIPT } from './shared';
import { ensureMicrophoneAccess } from './live-capture';
import { loadEngineParsers, loadEngineUtils } from './engine-loader';
import { createPythonStreamSlot, type PythonStreamSlot } from './python-stream';
import { groupInputsByDevice, appFeatureFlags, RECORD_FLAG_OFF_ERROR, type ArmedDeviceGroup } from './record-take';
import type { FeatureFlags } from '../feature-flags';
import type { RecordMonitorEvent, RecordMonitorLevel, StartRecordMonitorOpts } from './api';

export const NOT_ENTITLED_ERROR = 'Live monitoring requires a Pro license.';
const MIC_DENIED_ERROR =
  'Microphone access is not granted. Enable it in System Settings ▸ Privacy & Security ▸ Microphone, then try again.';
export const DIED_ERROR =
  'Monitoring stopped for a track. Check that the interface is connected, then remove the track and add it again.';

let running: PythonStreamSlot[] = [];
// Bumped by every start/stop so a start overtaken while it awaited the mic
// gate or the old processes' exit spawns nothing.
let generation = 0;

// One stream.py meter tick → the armed inputs' levels, matched by position
// (stream.py emits one channel entry per configured strip, in order).
export function levelsFromMeter(group: ArmedDeviceGroup, line: Record<string, unknown>): RecordMonitorLevel[] | null {
  if (line.type !== 'meter' || !Array.isArray(line.channels)) return null;
  const levels: RecordMonitorLevel[] = [];
  line.channels.forEach((ch: unknown, i: number) => {
    const input = group.inputs[i];
    const c = ch as { rms?: unknown; peak?: unknown; clipping?: unknown };
    if (!input || typeof c.rms !== 'number' || typeof c.peak !== 'number') return;
    levels.push({ device: group.device, channels: input.channels, rms: c.rms, peak: c.peak, clipping: c.clipping === true });
  });
  return levels;
}

function eventFromLine(group: ArmedDeviceGroup, line: Record<string, unknown>): RecordMonitorEvent | null {
  const levels = levelsFromMeter(group, line);
  if (levels) return { type: 'levels', levels };
  if (line.type === 'monitor') {
    return {
      type: 'hear',
      device: group.device,
      active: line.active === true,
      ...(typeof line.error === 'string' ? { error: line.error } : {}),
    };
  }
  if (typeof line.error === 'string') return { type: 'error', device: group.device, error: line.error };
  return null;
}

async function stopAll(): Promise<void> {
  const slots = running;
  running = [];
  await Promise.all(slots.map((s) => s.stop()));
}

export function registerRecordMonitorHandlers(getFlags: () => FeatureFlags = appFeatureFlags): void {
  ipcMain.handle('start-record-monitor', async (event, opts: StartRecordMonitorOpts) => {
    if (!getFlags().record) return { success: false, error: RECORD_FLAG_OFF_ERROR };
    const gen = ++generation;
    const groups = groupInputsByDevice(opts.inputs);
    if (groups.length === 0) {
      await stopAll();
      return { success: true };
    }
    if (!isEntitled('live-monitoring')) return { success: false, error: NOT_ENTITLED_ERROR };
    const micAccess = await ensureMicrophoneAccess(true);
    if (micAccess !== 'granted') {
      logWarn(`start-record-monitor blocked: microphone access is "${micAccess}"`);
      return { success: false, micAccess, error: MIC_DENIED_ERROR };
    }
    if (gen !== generation) return { success: true };
    await stopAll();
    if (gen !== generation) return { success: true };

    const wc = event.sender;
    const send = (e: RecordMonitorEvent) => {
      if (!wc.isDestroyed()) wc.send('record-monitor-event', e);
    };
    running = groups.map((group) => {
      const slot = createPythonStreamSlot({
        log,
        logWarn,
        logError,
        readNdjsonLines: (source, onLine) => loadEngineUtils().readNdjsonLines(source, onLine),
      });
      const args = loadEngineParsers().buildStreamArgs({
        device: group.device,
        windowSecs: opts.windowSecs,
        intervalSecs: opts.intervalSecs,
        channels: group.inputs.map((i) => i.channels),
        monitorOut: opts.hear,
      });
      log(`start-record-monitor: spawned stream.py (device="${group.device}" hear=${opts.hear})`);
      slot.start({
        command: pythonBin(),
        args: [STREAM_SCRIPT, ...args],
        env: childEnv(),
        label: `record-monitor:${group.device}`,
        onLine: (line) => {
          const e = eventFromLine(group, line);
          if (e) send(e);
        },
        onExit: ({ code, expected }) => {
          if (expected) return;
          logWarn(`record-monitor:${group.device}: stream.py ended on its own (code ${code})`);
          send({ type: 'error', device: group.device, error: DIED_ERROR });
        },
      });
      return slot;
    });
    return { success: true };
  });

  ipcMain.handle('stop-record-monitor', async () => {
    generation++;
    await stopAll();
    return { success: true };
  });
}
