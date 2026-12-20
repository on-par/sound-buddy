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
  | EndedEvent
  | PlaybackErrorEvent;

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
