// JSON-line events emitted by playback.py (one output-path counterpart to the
// stream.py meter/window events). Consumed by the engine wrapper and forwarded
// to the renderer over the Electron `playback-event` channel.

// Emitted once at startup: whether the stereo master mixdown fold is engaged and
// the channel math behind that decision.
export interface MixdownEvent {
  type: "mixdown";
  // true when all tracks fold to a 2-channel master (device too small or --master).
  active: boolean;
  // Channels actually opened on the device (2 in master mode, else `required`).
  outputChannels: number;
  // Channels discrete routing would need (highest routed channel index + 1).
  requiredChannels: number;
  // Channels the chosen output device provides.
  deviceChannels: number;
  // Human-readable reason the fold engaged; "" when discrete routing is used.
  reason: string;
}

// Emitted every --interval: playback position against the session length.
export interface ProgressEvent {
  type: "progress";
  elapsed: number;
  duration: number;
}

// Emitted every --interval: per-track meter feed (RMS/peak in dBFS + clipping).
// In mix mode (ADR-0173) `buses` adds main first, then every bus, post-fader.
export interface PlaybackLevelEvent {
  type: "level";
  tracks: PlaybackTrackLevel[];
  buses?: PlaybackBusLevel[];
}

export interface PlaybackBusLevel {
  id: string;
  name: string;
  rms: number;
  peak: number;
  clipping: boolean;
}

// Emitted once when a loaded mix has Audio Unit inserts the Python engine skips.
export interface PlaybackWarningEvent {
  type: "warning";
  code: "inserts-need-native-engine";
  message: string;
}

export interface PlaybackTrackLevel {
  label: string;
  rms: number;
  peak: number;
  clipping: boolean;
  // Dry spectrum (dB) on the 48-point analysis grid (GRID_FREQS). Present only
  // with --analyze, and only while the track is audible.
  curve?: number[];
}

// A part of the session to repeat, in session seconds.
export interface PlaybackLoop {
  startSecs: number;
  endSecs: number;
}

// Emitted when the audible position wraps from the loop end to its start.
export interface LoopPassEvent extends PlaybackLoop {
  type: "loop-pass";
  // Wraps of the current loop, from 1. A new set-loop restarts the count.
  pass: number;
  // Wall clock when the wrap was reported, in epoch seconds (Python
  // time.time()). Up to one --interval after the wrap itself.
  ts: number;
}

// Emitted once when playback reaches the end of the longest stem (not on stop).
export interface EndedEvent {
  type: "ended";
}

// Emitted on a fatal error (missing dependency, bad manifest/route, device open).
export interface PlaybackErrorEvent {
  error: string;
}

export type PlaybackEvent =
  | MixdownEvent
  | ProgressEvent
  | PlaybackLevelEvent
  | PlaybackWarningEvent
  | LoopPassEvent
  | EndedEvent
  | PlaybackErrorEvent;

// NDJSON commands playback.py accepts on stdin while it plays.
export type PlaybackCommand =
  | { type: "set-routes"; spec: string }
  // `mix` is a whole SessionMix (mix.json).
  | { type: "set-mix"; mix: object }
  | ({ type: "set-loop" } & PlaybackLoop)
  | { type: "clear-loop" }
  // 0-based track numbers; an empty list plays all tracks.
  | { type: "set-solo"; tracks: number[] };

// bounce.py's JSON-line events (offline render of main + printed buses).
export interface BounceFile {
  busId: string;
  name: string;
  path: string;
}

export type BounceEvent =
  | { type: "start"; outDir: string; totalFrames: number; files: BounceFile[] }
  | PlaybackWarningEvent
  | { type: "progress"; frames: number; totalFrames: number; fraction: number }
  | { type: "done"; outDir: string; files: BounceFile[] }
  | { type: "cancelled" }
  | { error: string };
