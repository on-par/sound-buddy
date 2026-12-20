// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Thin IPC wiring for the vocal EQ coach's console write (#1940, ADR-0171).
// Kept out of console.ts on purpose: console.ts is the read-only console IPC
// surface pinned by console-read-only-gate.test.ts. All decisions (gate,
// payload validation, mute refusal, caps, snapshot undo, readback) live in
// console-eq-write.ts; this file only supplies the real deps and reads the
// settings fresh in main for every call.

import { ipcMain } from 'electron';
import { createSocket } from 'dgram';
import { log } from '../logger';
import { getSettings } from '../settings';
import { isValidConsoleIp } from './console';
import { readNodeLine } from './console-channel-state';
import {
  createVocalEqConsoleWriter,
  sendEqWriteMessages,
  type EqWriteSocket,
  type VocalEqConsoleWriter,
} from './console-eq-write';

/** /node read attempts per path (queryConsole already retries each datagram). */
export const EQ_WRITE_READ_ATTEMPTS = 2;

function createDefaultWriter(): VocalEqConsoleWriter {
  return createVocalEqConsoleWriter({
    readLine: (ip, path) => readNodeLine({ log }, ip, path, undefined, EQ_WRITE_READ_ATTEMPTS),
    send: (ip, messages) =>
      sendEqWriteMessages(
        // dgram.Socket satisfies EqWriteSocket at runtime; its overloaded
        // send() signature does not narrow structurally without the cast.
        { createSocket: () => createSocket('udp4') as unknown as EqWriteSocket, log },
        ip,
        messages
      ),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log,
    isValidIp: isValidConsoleIp,
  });
}

export function registerConsoleEqWriteHandlers(writer: VocalEqConsoleWriter = createDefaultWriter()): void {
  ipcMain.handle('apply-vocal-eq-to-console', (_event, payload: unknown) => writer.apply(getSettings(), payload));
  ipcMain.handle('undo-vocal-eq-on-console', (_event, payload: unknown) => writer.undo(getSettings(), payload));
}
