// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Software input trim for a stream.py child (Analyze Live Input level control):
// used when the input device has no settable CoreAudio input volume. stream.py
// applies it to the analyzed level only; clip detection stays on the raw
// samples. A running child gets the trim as a stdin command, and each later
// spawn of the same slot is seeded with it through --trim-db so a monitor
// restart keeps the current trim.

// Mirrors stream.py's TRIM_MIN_DB / TRIM_MAX_DB.
export const TRIM_MIN_DB = -24;
export const TRIM_MAX_DB = 12;

export function clampTrimDb(db: number): number {
  if (typeof db !== 'number' || !Number.isFinite(db)) return 0;
  return Math.min(TRIM_MAX_DB, Math.max(TRIM_MIN_DB, db));
}

export function trimArgs(db: number): string[] {
  return db === 0 ? [] : ['--trim-db', String(db)];
}

export function trimCommand(db: number): string {
  return `${JSON.stringify({ cmd: 'trim', db })}\n`;
}

export interface StreamTrim {
  /** Clamp, remember, and push the trim to the running child. Returns the applied dB. */
  set(db: number): number;
  /** Extra stream.py argv for the next spawn of this slot. */
  args(): string[];
}

export function createStreamTrim(slot: { send(data: string): void }): StreamTrim {
  let current = 0;
  return {
    set(db) {
      current = clampTrimDb(db);
      slot.send(trimCommand(current));
      return current;
    },
    args: () => trimArgs(current),
  };
}
