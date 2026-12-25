import type { PlaybackLoop } from "./types.js";

export interface PlaybackOptions {
  // Folder holding session.json + stem WAVs (from stream.py --session-dir).
  sessionDir: string;
  // Output device index or name. Omitted ⇒ playback.py uses the default output.
  device?: string;
  // Routing spec mapping track → output channel(s), e.g. "0:0,1:1,2:2-3".
  // Optional only when `master` is set (the fold ignores discrete routing).
  route?: string;
  // Progress/level cadence in seconds (default 0.1 in playback.py).
  intervalSecs?: number;
  // Start playback at this many seconds into the session; omitted/≤0 plays from the start.
  startOffsetSecs?: number;
  // Force the stereo master mixdown fold even on a big-enough device.
  master?: boolean;
  // Render this SessionMix (mix.json, ADR-0173) instead of `route`. Omitted ⇒
  // playback.py uses the session's own mix.json when it exists, else `route`.
  mix?: string;
  // Repeat this part of the session (4 to 30 seconds) until stopped.
  loop?: PlaybackLoop;
  // Play only these 0-based tracks. Omitted or empty plays all of them.
  solo?: number[];
  // Add a dry 48-point spectrum curve to each audible track's level entry.
  analyze?: boolean;
}

export interface BounceOptions {
  sessionDir: string;
  // mix.json to render; omitted ⇒ bounce.py uses the session's own mix.json.
  mix?: string;
}

// Map playback options to playback.py's CLI argv. Pure (no spawn) so the arg
// mapping is unit-testable. Positional session_dir first, then flags, mirroring
// the script's own parser.
export function buildPlaybackArgs(opts: PlaybackOptions): string[] {
  const args: string[] = [opts.sessionDir];
  if (opts.device) {
    args.push("--device", opts.device);
  }
  if (opts.route) {
    args.push("--route", opts.route);
  }
  if (opts.intervalSecs && opts.intervalSecs > 0) {
    args.push("--interval", String(opts.intervalSecs));
  }
  if (opts.startOffsetSecs && opts.startOffsetSecs > 0) {
    args.push("--start-at", String(opts.startOffsetSecs));
  }
  if (opts.master) {
    args.push("--master");
  }
  if (opts.mix) {
    args.push("--mix", opts.mix);
  }
  if (opts.loop) {
    args.push("--loop-start", String(opts.loop.startSecs), "--loop-end", String(opts.loop.endSecs));
  }
  if (opts.solo && opts.solo.length > 0) {
    args.push("--solo", opts.solo.join(","));
  }
  if (opts.analyze) {
    args.push("--analyze");
  }
  return args;
}

// Map bounce options to bounce.py's CLI argv (offline mix render, ADR-0173).
export function buildBounceArgs(opts: BounceOptions): string[] {
  const args: string[] = [opts.sessionDir];
  if (opts.mix) {
    args.push("--mix", opts.mix);
  }
  return args;
}
