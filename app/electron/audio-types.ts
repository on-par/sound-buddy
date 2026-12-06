// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// The one list of file types Sound Buddy accepts for analysis (#1896). The
// folder scan and both file pickers read it. The hints show a short summary
// instead of the full list; every type it names is in the list. Every input is decoded by content
// through ffmpeg (#1866), whose bundled build keeps every demuxer and decoder,
// so any of these reaches analysis. Renderer-safe: no node imports.

const AUDIO_EXTENSIONS = ['wav', 'aif', 'aiff', 'flac', 'mp3', 'm4a', 'aac', 'ogg', 'opus', 'caf', 'wma'];
const VIDEO_EXTENSIONS = ['mp4', 'mov', 'm4v', 'mkv', 'webm'];

export const ACCEPTED_EXTENSIONS = [...AUDIO_EXTENSIONS, ...VIDEO_EXTENSIONS];

export const OPEN_FILE_FILTERS = [
  { name: 'Audio Files', extensions: AUDIO_EXTENSIONS },
  { name: 'Video Files', extensions: VIDEO_EXTENSIONS },
  { name: 'All Files', extensions: ['*'] },
];

export const ACCEPTED_TYPES_SUMMARY = 'most audio and video files, such as mp3, m4a, wav, and ogg';

export function fileNameOf(filePath: string): string {
  return filePath.slice(filePath.lastIndexOf('/') + 1);
}

export function isAcceptedFile(filePath: string): boolean {
  const name = fileNameOf(filePath);
  const dot = name.lastIndexOf('.');
  return dot > 0 && ACCEPTED_EXTENSIONS.includes(name.slice(dot + 1).toLowerCase());
}
