// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import * as fs from 'fs';

// A one second 1 kHz mono tone at -6 dBFS, written at test time. The real
// analyze path rejects a silent file (no_active_channels, #1867), so the media
// specs that need an analysis to succeed analyze this instead of a fixture.
const TONE_RATE = 44100;
const TONE_HZ = 1000;
const TONE_AMPLITUDE = 0.5;
const S16_FULL_SCALE = 32767;
const WAV_HEADER_BYTES = 44;

export function writeToneWav(filePath: string): string {
  const frames = TONE_RATE;
  const data = Buffer.alloc(frames * 2);
  for (let i = 0; i < frames; i++) {
    data.writeInt16LE(Math.round(TONE_AMPLITUDE * S16_FULL_SCALE * Math.sin((2 * Math.PI * TONE_HZ * i) / TONE_RATE)), i * 2);
  }
  const header = Buffer.alloc(WAV_HEADER_BYTES);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(WAV_HEADER_BYTES - 8 + data.length, 4);
  header.write('WAVEfmt ', 8, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(TONE_RATE, 24);
  header.writeUInt32LE(TONE_RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(data.length, 40);
  fs.writeFileSync(filePath, Buffer.concat([header, data]));
  return filePath;
}
