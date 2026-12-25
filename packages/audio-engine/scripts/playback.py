#!/usr/bin/env python3
"""
Multitrack session playback: per-track output routing + stereo master mixdown.

Reads a capture session written by stream.py (--session-dir → a folder of
per-track stem WAVs plus a session.json manifest, see stream.py) and plays it
through a sounddevice OutputStream, mirroring the callback/queue/finalize
patterns proven in stream.py (InputStream + worker thread + SIGTERM finalize()).

Usage:
  python3 scripts/playback.py <session_dir> --device <index|name> --route <spec>
                              [--interval S] [--start-at S] [--master]
                              [--loop-start S --loop-end E] [--solo "i,j"] [--analyze]

Positional:
  session_dir   folder holding session.json + stem WAVs (from stream.py --session-dir)

Options:
  --device D    output device index or name (empty/omitted = default output device)
  --route SPEC  track → output-channel map (see grammar below); required unless
                --master folds everything to stereo regardless.
  --interval S  progress/level cadence in seconds (default 0.1)
  --start-at S  begin playback S seconds into the session (default 0.0; negative
                clamps to 0). Every stem is seeked to the offset frame before
                the producer starts, so audio begins at that position.
  --master      force the stereo master mixdown fold even if the device is big
                enough for discrete routing.
  --mix PATH    render this SessionMix (mix.json, ADR-0168/0173) instead of a
                route map. Default: <session_dir>/mix.json when it exists;
                otherwise the --route behaviour below, unchanged.
  --loop-start S, --loop-end E
                repeat S..E seconds until stopped (both flags together, 4 to 30
                seconds long, inside the session). Playback begins at S unless
                --start-at falls inside the loop.
  --solo "i,j"  play only these 0-based tracks; the others are zeroed before
                mixing, in route and mix mode alike. Empty = all tracks.
  --analyze     add a 48-point spectrum `curve` (dB) of the dry stem to each
                audible track's level entry, on stream.py's grid, scaling and
                rounding. Track levels then describe the audio leaving the
                device, not the look-ahead the producer has already read.

Routing-spec grammar (comma-separated "track:channels" entries), reusing the
"N" / "N-M" token idea from stream.py's parse_channel_groups:
  I:N     mono track I → output channel N
  I:N-M   stereo track I → output channel pair N (L) and M (R)
  e.g. "0:0,1:1,2:2-3" → track0→ch0, track1→ch1, track2→stereo pair ch2+ch3
Every track in the manifest must appear exactly once; a mono track needs a
single-channel token and a stereo track a pair token.

Stereo master mixdown fold — engaged when the routing needs more output channels
than the device provides (required > device.max_output_channels) OR when
--master is set. All tracks fold to a 2-channel master: mono tracks summed to
both L and R, stereo tracks summed L→L / R→R, scaled by a headroom gain so the
summed peak stays below full scale (never emits abs() > 1.0).

Output: JSON lines on stdout.
  {"type":"mixdown","active":B,"outputChannels":N,"requiredChannels":R,
   "deviceChannels":D,"reason":…}                       — once, at startup
  {"type":"progress","elapsed":…,"duration":…}          — every --interval
  {"type":"level","tracks":[{label,rms,peak,clipping},…]} — every --interval
  {"type":"loop-pass","pass":N,"ts":…,"startSecs":S,"endSecs":E}
     — when the audible position wraps from E to S. N counts the wraps of the
       current loop from 1; a new set-loop restarts it. `ts` is time.time().
       Sent before the progress line of the same tick.
  {"type":"ended"}                                       — when playback reaches the end

`progress.elapsed` is the session-relative position; a --start-at offset is
reflected from the first tick. `duration` is always the full session length.
In a loop `elapsed` wraps with the audio.

Commands: NDJSON lines on stdin, one per line, read by a daemon listener
thread while playing (#759). Each line is a full command:
  {"type":"set-routes","spec":"0:1,1:2-3"}  — atomically replace the live route
     map with `spec` (same grammar as --route) between audio blocks, without
     stopping or reopening the output stream. A malformed/unknown command is
     logged to stderr and the previous routes stay in effect.
  {"type":"set-mix","mix":{...}}             — mix mode only: atomically replace
     the whole SessionMix between blocks. The fold decision made at startup
     stands (a folded stream stays folded); outputs past the open stream's
     width are dropped. A mix the engine cannot render is logged to stderr
     ("mix update rejected") and the previous mix stays in effect.
  {"type":"set-loop","startSecs":S,"endSecs":E} — loop S..E (same limits as the
     flags). A position inside the new loop plays on to E; one outside it jumps
     to S. That jump is not a pass.
  {"type":"clear-loop"}                      — play on past the loop end.
  {"type":"set-solo","tracks":[i,…]}         — replace the solo set; [] = all.
  A bad loop or solo command is logged to stderr and changes nothing. Like a
  re-route, each takes effect after the blocks already queued (QUEUE_BLOCKS).

Mix mode adds to the output:
  {"type":"level","tracks":[…],"buses":[{id,name,rms,peak,clipping},…]}
     — `buses` lists main first, then every bus (post-fader).
  {"type":"warning","code":"inserts-need-native-engine","message":…}
     — once, the first time a loaded mix has Audio Unit inserts. This engine
       plays the mix without them (ADR-0015: numpy only).

Dependencies: pip install sounddevice numpy soundfile
"""

import os
import sys
import json
import math
import time
import queue
import signal
import threading
from collections import deque
from typing import NamedTuple

import numpy as np

# mix_engine.py sits beside this script (bundled together in
# Contents/Resources/scripts). Put the script's own folder on the path
# explicitly so the import also works under `python -P` / isolated mode.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import mix_engine  # noqa: E402

try:
    import sounddevice as sd
    import soundfile as sf
except ImportError as e:
    print(json.dumps({"error": f"missing dependency: {e}"}), flush=True)
    sys.exit(1)

from spectrum import N_FFT, _band_edges, _fft_freqs, _grid_freqs, _stft_mag, curve_from_power  # noqa: E402

# Frames read/written per audio block. Fixed so producer blocks align with the
# callback's request size (only the final block is short).
BLOCKSIZE = 1024

# Bounded look-ahead queue (in blocks) between the file-reading producer and the
# real-time output callback — enough to ride out disk-read jitter without adding
# noticeable start latency.
QUEUE_BLOCKS = 20

# Master-mixdown headroom target. The fold scales the summed mix so its
# worst-case peak lands here (≈ -1 dBFS), leaving margin below full scale.
TARGET_PEAK = 10 ** (-1.0 / 20.0)  # ≈ 0.8913

# Loop length limits, and the crossfade that hides the jump back to the start.
MIN_LOOP_SECS = 4.0
MAX_LOOP_SECS = 30.0
LOOP_LENGTH_TOLERANCE_SECS = 1e-6  # float error in end - start
SEAM_FADE_SECS = 0.010

# --analyze must match stream.py's live meter so a dry curve can be compared
# with a room curve (test_playback.py checks it against stream.analyze_signal).
GRID_CENTERS = _grid_freqs()
GRID_EDGES = _band_edges(GRID_CENTERS)
CURVE_ROUND_DECIMALS = 1
CURVE_WINDOW_SECS = 0.2     # stream.py METER_WINDOW_SECS
MIN_CURVE_FRAMES = 32       # stream.py's shortest analyzable slice

MIX_FILENAME = "mix.json"
COMMAND_TYPES = ("set-routes", "set-mix", "set-loop", "clear-loop", "set-solo")
INSERTS_WARNING = {
    "type": "warning",
    "code": "inserts-need-native-engine",
    "message": "This mix has Audio Unit inserts. Playback here skips them; "
               "the native mix engine plays them.",
}


def flush_and_exit(code: int, exit_fn=os._exit) -> None:
    """
    Terminate immediately, after flushing the NDJSON streams.

    playback.py keeps a daemon thread parked in a blocking read on stdin for its
    whole life (the #759 command channel), and the app always spawns it with
    stdin piped and held open. A daemon thread inside a buffered read holds that
    reader's lock, and CPython's interpreter finalization has to take the same
    lock to close sys.stdin — so a plain sys.exit() can wedge or abort the
    process at shutdown instead of exiting. os._exit() skips finalization, which
    makes the exit code deterministic on every host; the explicit flushes keep
    the stdout/stderr contract that os._exit() would otherwise discard.
    `exit_fn` is injected so the behavior is unit-testable.

    Note: os._exit() skips atexit hooks and `finally` blocks. Any cleanup
    playback.py ever needs must run before this call, not in a `finally`.
    """
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.flush()
        except Exception:
            # A closed/broken pipe on the way out must not change the exit code
            # — the caller's exit status is the contract, not the flush.
            pass
    exit_fn(code)


def install_stop_handlers(on_stop, register=signal.signal) -> None:
    """
    Point SIGTERM and SIGINT at `on_stop`.

    Electron stops playback with SIGTERM (#1340). Registered as the first thing
    main() does — before the manifest read, the stem opens and the device query
    — so a stop can never fall through to the default disposition and kill the
    process with -15. Re-registered by _run_output_stream once a stream exists
    so the stop becomes a graceful unwind. `register` is injected so the wiring
    is unit-testable.
    """
    def _handler(*_args):
        on_stop()

    register(signal.SIGTERM, _handler)
    register(signal.SIGINT, _handler)


def load_manifest(session_dir: str) -> dict:
    """
    Read <session_dir>/session.json into the shape playback needs.

    Consumes the manifest written by stream.py (#42): a top-level `sampleRate`
    (the one session sample rate) plus `tracks[]`, each carrying at least
    `label`, `kind` ('mono'|'stereo') and `file` (dir-relative stem path). Older
    #34-style manifests spell the source channels `channels` instead of
    `sourceChannels`; neither is needed here (the stem WAV is read directly), so
    both are tolerated. Raises ValueError on a missing/malformed manifest.
    """
    path = os.path.join(session_dir, "session.json")
    if not os.path.isfile(path):
        raise ValueError(f"no session.json in {session_dir!r}")
    with open(path) as f:
        raw = json.load(f)

    if "sampleRate" not in raw:
        raise ValueError("manifest missing sampleRate")
    sample_rate = int(raw["sampleRate"])

    tracks_in = raw.get("tracks")
    if not isinstance(tracks_in, list) or not tracks_in:
        raise ValueError("manifest has no tracks")

    tracks = []
    for i, t in enumerate(tracks_in):
        for key in ("label", "kind", "file"):
            if key not in t:
                raise ValueError(f"track {i} missing {key!r}")
        kind = t["kind"]
        if kind not in ("mono", "stereo"):
            raise ValueError(f"track {i} has unknown kind {kind!r}")
        # `id` matches mix.json strips; pre-#42 manifests get stream.py's t<N>.
        tracks.append({"id": t.get("id") or f"t{i + 1}", "label": t["label"],
                       "kind": kind, "file": t["file"]})

    return {"sampleRate": sample_rate, "tracks": tracks}


def parse_route_spec(spec: str, tracks: list[dict]) -> list[list[int]]:
    """
    Parse the routing spec into per-track output-channel lists, aligned to
    `tracks` order.

    Each comma-separated entry is "I:CH" where I is the track index and CH is a
    channel token in stream.py's grammar: "N" (mono → [N]) or "N-M" (stereo →
    [N, M]). A mono track requires a single-channel token, a stereo track a pair
    token. Every track must be routed exactly once. Raises ValueError on a
    malformed token, a duplicate/missing/out-of-range track, a negative channel,
    or a token whose arity doesn't match the track kind.
    """
    if not spec or not spec.strip():
        raise ValueError("empty routing spec")

    routes: dict[int, list[int]] = {}
    for entry in spec.split(","):
        entry = entry.strip()
        if not entry:
            continue
        if ":" not in entry:
            raise ValueError(f"invalid route entry: {entry!r} (want I:CH)")
        idx_str, ch_str = entry.split(":", 1)
        try:
            idx = int(idx_str)
        except ValueError:
            raise ValueError(f"invalid track index in {entry!r}")
        if idx < 0 or idx >= len(tracks):
            raise ValueError(f"route references track {idx}, session has {len(tracks)} tracks")
        if idx in routes:
            raise ValueError(f"track {idx} routed more than once")

        ch_str = ch_str.strip()
        if "-" in ch_str:
            parts = ch_str.split("-")
            if len(parts) != 2:
                raise ValueError(f"invalid stereo channel token: {ch_str!r}")
            outs = [int(parts[0]), int(parts[1])]
        else:
            outs = [int(ch_str)]
        for c in outs:
            if c < 0:
                raise ValueError(f"negative output channel in {entry!r}")

        kind = tracks[idx]["kind"]
        if kind == "mono" and len(outs) != 1:
            raise ValueError(f"mono track {idx} needs a single output channel, got {ch_str!r}")
        if kind == "stereo" and len(outs) != 2:
            raise ValueError(f"stereo track {idx} needs an output channel pair, got {ch_str!r}")
        routes[idx] = outs

    missing = [i for i in range(len(tracks)) if i not in routes]
    if missing:
        raise ValueError(f"tracks not routed: {missing}")

    return [routes[i] for i in range(len(tracks))]


def resolve_mix_path(session_dir: str, mix_arg: str):
    """The mix to play: --mix when given, else the session's own mix.json when
    it exists, else None (route mode)."""
    if mix_arg:
        return mix_arg
    default = os.path.join(session_dir, MIX_FILENAME)
    return default if os.path.isfile(default) else None


class Loop(NamedTuple):
    """A checked loop: the seconds it was asked for and the frames it plays."""
    start_secs: float
    end_secs: float
    start_frame: int
    end_frame: int


def check_loop_bounds(start, end) -> tuple[float, float]:
    """(start, end) as floats, or ValueError unless both are finite numbers, the
    start is not negative and the length is MIN_LOOP_SECS..MAX_LOOP_SECS."""
    for v in (start, end):
        if isinstance(v, bool) or not isinstance(v, (int, float)):
            raise ValueError("a loop needs a start and an end in seconds")
    try:
        start, end = float(start), float(end)
    except OverflowError:
        raise ValueError("loop times must be finite")
    if not (math.isfinite(start) and math.isfinite(end)):
        raise ValueError("loop times must be finite")
    if start < 0:
        raise ValueError(f"loop start must be 0 or later, got {start:g}")
    length = end - start
    if not (MIN_LOOP_SECS - LOOP_LENGTH_TOLERANCE_SECS <= length
            <= MAX_LOOP_SECS + LOOP_LENGTH_TOLERANCE_SECS):
        raise ValueError(
            f"a loop must be {MIN_LOOP_SECS:g} to {MAX_LOOP_SECS:g} seconds long, got {length:g}")
    return start, end


def loop_from_args(start_arg: str, end_arg: str):
    """Loop bounds from --loop-start/--loop-end, or None when neither is given."""
    if not start_arg and not end_arg:
        return None
    if not start_arg or not end_arg:
        raise ValueError("--loop-start and --loop-end must be given together")
    try:
        start, end = float(start_arg), float(end_arg)
    except ValueError:
        raise ValueError("--loop-start and --loop-end must be numbers of seconds")
    return check_loop_bounds(start, end)


def resolve_loop(bounds: tuple[float, float], sample_rate: int, total_frames: int) -> Loop:
    """Checked bounds → frames. Raises ValueError when the loop runs past the
    session, which would otherwise repeat a shorter region than was asked for."""
    start, end = bounds
    start_frame, end_frame = (int(round(v * sample_rate)) for v in (start, end))
    if end_frame > total_frames:
        raise ValueError(
            f"loop ends at {end:g} s but the session is {total_frames / sample_rate:g} s long")
    return Loop(start, end, start_frame, end_frame)


def check_solo(indices, n_tracks: int) -> frozenset:
    """Solo track indices as a set (empty = all tracks play)."""
    for i in indices:
        if i < 0 or i >= n_tracks:
            raise ValueError(f"solo names track {i}, use 0 to {n_tracks - 1}")
    return frozenset(indices)


def parse_solo_spec(spec: str, n_tracks: int) -> frozenset:
    """--solo "i,j" → the set of track indices; an empty spec is every track."""
    if not spec.strip():
        return frozenset()
    try:
        indices = [int(part) for part in spec.split(",")]
    except ValueError:
        raise ValueError(f"invalid solo list {spec!r} (want track numbers like 0,2)")
    return check_solo(indices, n_tracks)


def apply_solo(blocks: list[np.ndarray], solo: frozenset) -> list[np.ndarray]:
    """Zero every track outside `solo`. Lengths are kept, so soloing never
    changes when playback ends."""
    if not solo:
        return blocks
    return [b if i in solo else np.zeros_like(b) for i, b in enumerate(blocks)]


def audible_flags(n_tracks: int, solo: frozenset, mix) -> list[bool]:
    """Which tracks can be heard: in the solo set, and not muted by the mix (the
    same test mix_engine.render_buses uses to skip a strip)."""
    flags = [not solo or i in solo for i in range(n_tracks)]
    if mix is not None:
        flags = [f and (t["gain"] != 0.0 or bool(t["sends"])) for f, t in zip(flags, mix["tracks"])]
    return flags


class TransportCommandError(ValueError):
    """A set-loop or set-solo with bad values. `what` ("loop" or "solo") names
    the command in the log, so it is not reported as a bad route or mix."""

    def __init__(self, what: str, reason):
        super().__init__(str(reason))
        self.what = what


def command_from_line(line: str) -> dict:
    """
    Parse one NDJSON stdin command into a dict whose "type" is one of
    COMMAND_TYPES. A set-mix command must carry a "mix" object, set-loop valid
    bounds (check_loop_bounds) and set-solo a list of track numbers. Raises
    ValueError on anything else. Limits that depend on the session (its length
    and track count) are checked when the command is applied.
    """
    if not line or not line.strip():
        raise ValueError("empty command line")
    try:
        cmd = json.loads(line)
    except ValueError:
        raise ValueError("command is not JSON")
    if not isinstance(cmd, dict):
        raise ValueError("command is not an object")
    if cmd.get("type") not in COMMAND_TYPES:
        raise ValueError(f"unknown command type: {cmd.get('type')!r}")
    if cmd["type"] == "set-mix" and not isinstance(cmd.get("mix"), dict):
        raise ValueError("set-mix requires a mix object")
    if cmd["type"] == "set-loop":
        try:
            check_loop_bounds(cmd.get("startSecs"), cmd.get("endSecs"))
        except ValueError as e:
            raise TransportCommandError("loop", e)
    if cmd["type"] == "set-solo":
        solo = cmd.get("tracks")
        if not isinstance(solo, list) or not all(type(i) is int and i >= 0 for i in solo):
            raise TransportCommandError("solo", "set-solo requires a list of track numbers")
    return cmd


def route_update_from_line(line: str, tracks: list[dict]) -> list[list[int]]:
    """
    Parse one NDJSON stdin command into a full route map (#759).

    The only command it accepts is {"type":"set-routes","spec":...}, whose
    `spec` is a routing spec in exactly the --route grammar (validated by
    parse_route_spec: every track exactly once, mono→1 channel, stereo→pair,
    non-negative). Raises ValueError on an empty line, non-JSON input, a
    non-object command, an unknown "type", or an absent/non-string "spec" — so
    the stdin listener can reject the command and keep the previous routes.
    """
    cmd = command_from_line(line)
    if cmd["type"] != "set-routes":
        raise ValueError(f"unknown command type: {cmd['type']!r}")
    spec = cmd.get("spec")
    if not isinstance(spec, str):
        raise ValueError("set-routes requires a string spec")
    return parse_route_spec(spec, tracks)


def required_output_channels(routes: list[list[int]]) -> int:
    """Highest routed output-channel index + 1 (the channel count discrete
    routing needs)."""
    return 1 + max((c for outs in routes for c in outs), default=-1)


def decide_mixdown(required: int, device_channels: int, force_master: bool) -> tuple[bool, str]:
    """
    Whether to fold to the stereo master, and why.

    Folds when the caller forces it (--master) or when discrete routing needs
    more channels than the device exposes. Returns (active, reason); reason is
    "" when discrete routing is used.
    """
    if force_master:
        return True, "master forced"
    if required > device_channels:
        return True, f"routing needs {required} channels; device provides {device_channels}"
    return False, ""


def master_gain(n_tracks: int, target_peak: float = TARGET_PEAK) -> float:
    """
    Headroom gain for the stereo fold. Any one master channel sums at most
    `n_tracks` tracks (every mono lands on both channels; each stereo leg lands
    on one), so scaling by target_peak / n_tracks bounds the worst-case summed
    peak — assuming full-scale stems — at target_peak, provably below clipping.
    """
    return target_peak / max(1, n_tracks)


def mix_block(track_blocks: list[np.ndarray], routes: list[list[int]],
              n_out: int, master: bool, gain: float) -> np.ndarray:
    """
    Sum per-track sample blocks into one output block.

    `track_blocks[i]` is a (frames, 1|2) float32 slice of track i at the shared
    playback cursor (0-length once a track has ended). In discrete mode each
    track adds into its routed output channel(s); in master mode every track
    folds into a 2-channel master (mono → both L/R, stereo → L/R) and the result
    is scaled by `gain`. Output is hard-clipped to ±1.0 so nothing ever leaves
    full scale.
    """
    frames = max((b.shape[0] for b in track_blocks), default=0)
    width = 2 if master else n_out
    out = np.zeros((frames, width), dtype=np.float32)

    for blk, route in zip(track_blocks, routes):
        m = blk.shape[0]
        if m == 0:
            continue
        if master:
            if blk.shape[1] == 1:
                out[:m, 0] += blk[:, 0]
                out[:m, 1] += blk[:, 0]
            else:
                out[:m, 0] += blk[:, 0]
                out[:m, 1] += blk[:, 1]
        else:
            if blk.shape[1] == 1:
                out[:m, route[0]] += blk[:, 0]
            else:
                out[:m, route[0]] += blk[:, 0]
                out[:m, route[1]] += blk[:, 1]

    if master:
        out *= gain
    np.clip(out, -1.0, 1.0, out=out)
    return out


def track_level(label: str, block: np.ndarray) -> dict:
    """Lightweight per-track meter entry (RMS/peak in dBFS + clipping) for one
    block, mirroring stream.py's analyze_signal level math."""
    if block.size:
        rms = float(np.sqrt(np.mean(block ** 2)))
        peak = float(np.max(np.abs(block)))
    else:
        rms = 0.0
        peak = 0.0
    return {
        "label": label,
        "rms": float(20.0 * np.log10(rms + 1e-12)),
        "peak": float(20.0 * np.log10(peak + 1e-12)),
        "clipping": bool(peak >= 0.999),
    }


def dry_curve(block: np.ndarray, sample_rate: int):
    """
    48-point spectrum (dB) of a (frames, channels) slice, or None when it is too
    short. Built from spectrum.py's STFT and grid, scaled by the window sum as
    stream.py does, so the numbers equal stream.analyze_signal's curve.
    """
    sig = block.astype(np.float64).mean(axis=1)
    n_fft = min(N_FFT, sig.size)
    if n_fft < MIN_CURVE_FRAMES:
        return None
    hop = n_fft // 4
    # Pad so the last partial hop is analyzed too (stream.py: padded=True).
    tail = -(sig.size + 2 * (n_fft // 2) - n_fft) % hop
    window_sum = n_fft / 2      # of the periodic Hann in _stft_mag
    mag = _stft_mag(np.pad(sig, (0, tail)), n_fft, hop) / window_sum
    power = np.mean(mag ** 2, axis=1)
    return [round(v, CURVE_ROUND_DECIMALS)
            for v in curve_from_power(power, _fft_freqs(sample_rate, n_fft), GRID_CENTERS, GRID_EDGES)]


class AudibleHistory:
    """The dry blocks around the audible frame, kept only for --analyze. The
    producer runs up to QUEUE_BLOCKS ahead of the device, so analyzing what it
    read last would describe audio nobody has heard yet."""

    def __init__(self, tracks: list[dict], sample_rate: int):
        self._tracks = tracks
        self._sample_rate = sample_rate
        self._window = int(CURVE_WINDOW_SECS * sample_rate)
        self._lock = threading.Lock()
        self._entries: deque = deque()

    def __len__(self):
        return len(self._entries)

    def add(self, start: int, blocks: list[np.ndarray], audible: list[bool], played: int) -> None:
        """Record the block that begins at output frame `start`, and forget the
        blocks that ended before the window behind frame `played`."""
        with self._lock:
            self._entries.append((start, blocks, audible))
            while len(self._entries) > 1 and self._entries[1][0] <= played - self._window:
                self._entries.popleft()

    def levels(self, played: int) -> list[dict]:
        """Level entries for the last block that began before output frame
        `played`; audible tracks also get their curve."""
        with self._lock:
            heard = [e for e in self._entries if e[0] < played]
        if not heard:
            return [track_level(t["label"], np.zeros((0, 1), np.float32)) for t in self._tracks]
        _start, latest, audible = heard[-1]
        levels = []
        for i, t in enumerate(self._tracks):
            entry = track_level(t["label"], latest[i])
            if audible[i]:
                # Back to where the track became audible: the zeros from before
                # a solo change would pull the curve down.
                first = next((k + 1 for k in range(len(heard) - 1, -1, -1) if not heard[k][2][i]), 0)
                recent = np.concatenate([blocks[i] for _s, blocks, _a in heard[first:]])[-self._window:]
                curve = dry_curve(recent, self._sample_rate)
                if curve is not None:
                    entry["curve"] = curve
            levels.append(entry)
        return levels


class StemReader:
    """
    Reads every stem in step from one session position, repeating a loop when
    given one.

    A jump (the wrap, or a new loop set elsewhere) lands on the exact frame, and
    the audio that would have come next fades out linearly over SEAM_FADE_SECS
    while the audio at the new position fades in. The loop therefore keeps its
    exact length and never steps. Handles are sf.SoundFile-like.
    """

    def __init__(self, handles, start_frame: int, sample_rate: int):
        self._handles = handles
        self._fade_frames = max(1, int(round(SEAM_FADE_SECS * sample_rate)))
        self._tails = None        # per-stem outgoing audio while a fade runs
        self._faded = 0           # fade frames already used
        self._last = [np.zeros(h.channels, np.float32) for h in handles]
        self._seek(start_frame)

    def _seek(self, frame: int) -> None:
        self._pos = frame
        for h in self._handles:
            h.seek(min(frame, h.frames))  # libsndfile refuses a seek past the end

    def _jump(self, frame: int) -> None:
        tails = []
        for h, last in zip(self._handles, self._last):
            tail = h.read(self._fade_frames, dtype="float32", always_2d=True)
            if tail.shape[0] < self._fade_frames:
                # The stem ends here: hold its final sample so the fade starts
                # from what was just heard.
                hold = tail[-1] if tail.shape[0] else last
                pad = np.tile(hold, (self._fade_frames - tail.shape[0], 1))
                tail = np.concatenate([tail, pad])
            tails.append(tail)
        self._tails, self._faded = tails, 0
        self._seek(frame)

    def _read_run(self, frames: int) -> list[np.ndarray]:
        """The next `frames` frames with no jump inside them (stems that have
        ended return less), with any running fade applied."""
        blocks = [h.read(frames, dtype="float32", always_2d=True) for h in self._handles]
        self._pos += frames
        if self._tails is not None:
            k = min(frames, self._fade_frames - self._faded)
            gain = ((np.arange(self._faded, self._faded + k) + 1) / self._fade_frames)[:, None]
            for i, tail in enumerate(self._tails):
                if blocks[i].shape[0] < k:
                    blocks[i] = _padded(blocks[i], k)
                out = tail[self._faded:self._faded + k]
                blocks[i][:k] = out * (1.0 - gain) + blocks[i][:k] * gain
            self._faded += k
            if self._faded >= self._fade_frames:
                self._tails = None
        self._last = [b[-1].copy() if b.shape[0] == frames else np.zeros_like(last)
                      for b, last in zip(blocks, self._last)]
        return blocks

    def read(self, frames: int, loop) -> tuple[list[np.ndarray], list[tuple[int, bool]]]:
        """
        One block per stem, plus the jumps inside it as (offset, wrapped);
        `wrapped` is False for a jump into a loop from outside it. Without a
        loop, blocks run short at the end of each stem; in a loop every block is
        full, with ended stems padded.
        """
        if loop is None:
            return self._read_run(frames), []
        jumps, runs, filled = [], [], 0
        while filled < frames:
            if not loop.start_frame <= self._pos < loop.end_frame:
                jumps.append((filled, self._pos == loop.end_frame))
                self._jump(loop.start_frame)
            n = min(frames - filled, loop.end_frame - self._pos)
            runs.append([_padded(b, n) for b in self._read_run(n)])
            filled += n
        return [np.concatenate(parts) for parts in zip(*runs)], jumps


def _padded(block: np.ndarray, frames: int) -> np.ndarray:
    """`block` followed by silence up to `frames`."""
    if block.shape[0] == frames:
        return block
    out = np.zeros((frames, block.shape[1]), dtype=np.float32)
    out[:block.shape[0]] = block
    return out


class AudibleTimeline:
    """Maps the count of frames the device has played to a session position. The
    producer marks each jump at the output frame where it will be heard; the
    tick loop applies a mark once the device gets there."""

    def __init__(self, start_secs: float):
        self._marks: deque = deque()   # appended by the producer, popped by the tick loop
        self._frame, self._secs = 0, start_secs

    def mark(self, out_frame: int, secs: float, event) -> None:
        self._marks.append((out_frame, secs, event))

    def advance(self, played: int) -> tuple[int, float, list[dict]]:
        """(output frame, session seconds) of the last jump heard, plus the
        events of every jump heard since the previous call."""
        events = []
        while self._marks and self._marks[0][0] <= played:
            self._frame, self._secs, event = self._marks.popleft()
            if event is not None:
                events.append(event)
        return self._frame, self._secs, events


def compute_start_frame(sample_rate: int, total_frames: int, start_secs: float) -> int:
    """Seek frame for --start-at: start_secs → frame, clamped to [0, total_frames].
    Non-positive offsets return 0 (play from start)."""
    if start_secs <= 0:
        return 0
    return min(int(round(start_secs * sample_rate)), total_frames)


def session_elapsed(start_secs: float, played_frames: int, sample_rate: int, duration: float) -> float:
    """Progress `elapsed` for one tick: session-relative position (offset + frames played),
    clamped so it never overshoots the session duration."""
    return min(start_secs + (played_frames / sample_rate if sample_rate else 0.0), duration)


def find_output_device(name_or_index: str):
    """Resolve an output device by index or (case-insensitive) name substring.
    Returns the device index, or None if nothing matches."""
    devs = sd.query_devices()
    try:
        idx = int(name_or_index)
        if 0 <= idx < len(devs):
            return idx
    except ValueError:
        pass
    lower = name_or_index.lower()
    for i, d in enumerate(devs):
        if lower in d["name"].lower() and d["max_output_channels"] > 0:
            return i
    return None


def play_session(session_dir: str, device_index, route_spec: str,
                 interval_secs: float, force_master: bool, start_secs: float = 0.0,
                 mix_path=None, loop_bounds=None, solo_spec: str = "", analyze: bool = False):
    manifest = load_manifest(session_dir)
    sample_rate = manifest["sampleRate"]
    tracks = manifest["tracks"]
    solo = parse_solo_spec(solo_spec, len(tracks))

    # Open every stem up front so a bad file (missing, wrong SR, kind mismatch)
    # fails loudly before we touch the audio device. `always_2d` keeps mono
    # stems as (n, 1) so mix_block's column indexing is uniform.
    handles: list[sf.SoundFile] = []
    try:
        for t in tracks:
            path = os.path.join(session_dir, t["file"])
            if not os.path.isfile(path):
                raise ValueError(f"stem not found: {t['file']}")
            h = sf.SoundFile(path)
            if h.samplerate != sample_rate:
                h.close()
                raise ValueError(
                    f"stem {t['file']} is {h.samplerate} Hz but session is {sample_rate} Hz "
                    f"(sample-rate conversion is out of scope)"
                )
            want_ch = 1 if t["kind"] == "mono" else 2
            if h.channels != want_ch:
                h.close()
                raise ValueError(
                    f"stem {t['file']} has {h.channels} channels but kind {t['kind']!r} "
                    f"expects {want_ch}"
                )
            handles.append(h)
    except Exception:
        for h in handles:
            h.close()
        raise

    try:
        mix = None
        if mix_path is not None:
            mix = mix_engine.compile_mix(mix_engine.load_mix_file(mix_path), tracks)
            routes = [[0] if t["kind"] == "mono" else [0, 1] for t in tracks]
            required = mix_engine.required_channels(mix)
        elif route_spec:
            routes = parse_route_spec(route_spec, tracks)
            required = required_output_channels(routes)
        else:
            # --master with no route: fold everything, no discrete map needed.
            if not force_master:
                raise ValueError("a --route spec is required unless --master is set")
            routes = [[0] if t["kind"] == "mono" else [0, 1] for t in tracks]
            required = 2

        dev_info = sd.query_devices(device_index)
        device_channels = dev_info["max_output_channels"]
        if device_channels <= 0:
            raise ValueError(f"device {device_index} has no output channels")

        master, reason = decide_mixdown(required, device_channels, force_master)
        if mix is not None:
            # Mix mode: the engineer's faders set the level, so no automatic
            # headroom gain — a fold only re-routes everything to main on 0-1.
            n_out = 2 if master else device_channels
            gain = 1.0
            if master:
                mix = mix_engine.fold_to_stereo(mix)
        elif master:
            n_out = 2
            gain = master_gain(len(tracks))
        else:
            # Open the discrete stream at the device's FULL channel count
            # (#759): a sounddevice OutputStream's width is fixed at open, so
            # every in-device re-route (required <= device_channels by
            # construction) must be addressable without reopening the stream.
            n_out = device_channels
            gain = 1.0

        total_frames = max((h.frames for h in handles), default=0)

        # A --start-at offset seeks every stem to the same frame before the
        # producer starts, so the first read (and therefore the first output
        # block) begins at that session position. StemReader clamps each seek at
        # that stem's end, which is the "offset past the end" behavior we want.
        start_frame = compute_start_frame(sample_rate, total_frames, start_secs)
        loop = None
        if loop_bounds is not None:
            loop = resolve_loop(loop_bounds, sample_rate, total_frames)
            if not loop.start_frame <= start_frame < loop.end_frame:
                if start_secs > 0:
                    print(f"playback: --start-at {start_secs:g} is outside the loop, "
                          f"starting at {loop.start_secs:g}", file=sys.stderr, flush=True)
                start_frame, start_secs = loop.start_frame, loop.start_secs
        reader = StemReader(handles, start_frame, sample_rate)

        print(json.dumps({
            "type": "mixdown",
            "active": master,
            "outputChannels": n_out,
            "requiredChannels": required,
            "deviceChannels": device_channels,
            "reason": reason,
        }), flush=True)
        if mix is not None and mix["hasInserts"]:
            print(json.dumps(INSERTS_WARNING), flush=True)

        _run_output_stream(
            reader, tracks, routes, n_out, master, gain,
            device_index, sample_rate, total_frames, interval_secs, start_secs, mix,
            loop, solo, analyze,
        )
    finally:
        for h in handles:
            if not h.closed:
                h.close()


def _run_output_stream(reader, tracks, routes, n_out, master, gain,
                       device_index, sample_rate, total_frames, interval_secs, start_secs,
                       mix=None, loop=None, solo=frozenset(), analyze=False):
    """Drive the OutputStream: a producer thread reads+mixes blocks onto a
    bounded queue, the RT callback drains it into the device, and the main loop
    emits progress/level ticks until playback ends or a stop signal arrives."""
    duration = total_frames / sample_rate if sample_rate else 0.0
    block_q: "queue.Queue[np.ndarray | None]" = queue.Queue(maxsize=QUEUE_BLOCKS)
    stop = threading.Event()
    producer_done = threading.Event()
    finished = threading.Event()

    # The live route map (#759). The stdin listener swaps it atomically under
    # the lock; the producer copies it each block so a re-route takes effect on
    # the next block with no stream reopen.
    routes_lock = threading.Lock()
    shared_routes = [list(r) for r in routes]
    # The live SessionMix (mix mode only), swapped whole under the same lock.
    shared_mix = {"mix": mix, "warned": bool(mix and mix["hasInserts"])}

    # The live loop and solo set, swapped under the same lock.
    transport = {"loop": loop, "solo": solo}
    timeline = AudibleTimeline(start_secs)
    history = AudibleHistory(tracks, sample_rate) if analyze else None

    meter_lock = threading.Lock()
    latest_levels: list[dict] = [track_level(t["label"], np.zeros((0, 1), np.float32)) for t in tracks]
    latest_bus_levels: list[dict] = []
    played = {"frames": 0}

    def producer():
        queued = 0              # output frames produced so far
        counted, passes = loop, 0
        try:
            while not stop.is_set():
                with routes_lock:
                    loop_now = transport["loop"]
                blocks, jumps = reader.read(BLOCKSIZE, loop_now)
                n = max((b.shape[0] for b in blocks), default=0)
                if n == 0:
                    break
                if loop_now is not counted:
                    counted, passes = loop_now, 0
                for offset, wrapped in jumps:
                    event = None
                    if wrapped:
                        passes += 1
                        event = {"pass": passes, "startSecs": loop_now.start_secs,
                                 "endSecs": loop_now.end_secs}
                    timeline.mark(queued + offset, loop_now.start_secs, event)
                with routes_lock:
                    routes_now = [list(r) for r in shared_routes]
                    mix_now = shared_mix["mix"]
                    solo_now = transport["solo"]
                blocks = apply_solo(blocks, solo_now)
                if history is not None:
                    history.add(queued, blocks, audible_flags(len(tracks), solo_now, mix_now),
                                played["frames"])
                queued += n
                if mix_now is not None:
                    mixed, meters = mix_engine.render_block(mix_now, blocks, n_out)
                    bus_now = mix_engine.bus_levels(mix_now, meters)
                else:
                    mixed = mix_block(blocks, routes_now, n_out, master, gain)
                    bus_now = []
                with meter_lock:
                    if history is None:
                        latest_levels[:] = [track_level(t["label"], b)
                                            for t, b in zip(tracks, blocks)]
                    latest_bus_levels[:] = bus_now
                while not stop.is_set():
                    try:
                        block_q.put(mixed, timeout=0.1)
                        break
                    except queue.Full:
                        continue
                if n < BLOCKSIZE:
                    break
        except Exception as e:
            print(json.dumps({"error": f"playback read failed: {e}"}), flush=True)
            stop.set()
        finally:
            producer_done.set()
            # Wake a callback that may be blocked waiting for the sentinel.
            try:
                block_q.put_nowait(None)
            except queue.Full:
                pass

    def apply_mix(raw_mix):
        try:
            new_mix = mix_engine.compile_mix(raw_mix, tracks)
        except (ValueError, TypeError, KeyError) as e:
            print(f"playback: mix update rejected: {e}", file=sys.stderr, flush=True)
            return
        if master:
            new_mix = mix_engine.fold_to_stereo(new_mix)
        with routes_lock:
            shared_mix["mix"] = new_mix
            warn = new_mix["hasInserts"] and not shared_mix["warned"]
            shared_mix["warned"] = shared_mix["warned"] or warn
        if warn:
            print(json.dumps(INSERTS_WARNING), flush=True)

    def apply_transport(cmd):
        """Apply set-loop, clear-loop or set-solo. Returns False for any other
        command."""
        kind = cmd["type"]
        if kind not in ("set-loop", "clear-loop", "set-solo"):
            return False
        try:
            if kind == "set-solo":
                key, value = "solo", check_solo(cmd["tracks"], len(tracks))
            elif kind == "set-loop":
                bounds = check_loop_bounds(cmd["startSecs"], cmd["endSecs"])
                key, value = "loop", resolve_loop(bounds, sample_rate, total_frames)
            else:
                key, value = "loop", None
        except ValueError as e:
            what = "solo" if kind == "set-solo" else "loop"
            print(f"playback: {what} update rejected: {e}", file=sys.stderr, flush=True)
            return True
        with routes_lock:
            transport[key] = value
        if producer_done.is_set():
            print(f"playback: {kind} came too late, the session has been read to its end",
                  file=sys.stderr, flush=True)
        return True

    def apply_command(line):
        # Best-effort push (#759): a malformed/unknown command is logged to
        # stderr and leaves the current routing in effect — playback never dies
        # on a bad command, and the renderer gets no error surface for it.
        mix_mode = shared_mix["mix"] is not None
        try:
            cmd = command_from_line(line)
        except ValueError as e:
            what = e.what if isinstance(e, TransportCommandError) else ("mix" if mix_mode else "route")
            print(f"playback: {what} update rejected: {e}", file=sys.stderr, flush=True)
            return
        if apply_transport(cmd):
            return
        if mix_mode:
            if cmd["type"] != "set-mix":
                print("playback: mix update rejected: set-routes does not apply while a mix plays",
                      file=sys.stderr, flush=True)
                return
            apply_mix(cmd["mix"])
            return
        try:
            new_routes = route_update_from_line(line, tracks)
        except ValueError as e:
            print(f"playback: route update rejected: {e}", file=sys.stderr, flush=True)
            return
        with routes_lock:
            shared_routes[:] = [list(r) for r in new_routes]

    def stdin_listener():
        # Daemon: blocks on read; dies with the process on exit (main() exits via
        # flush_and_exit so this thread can never wedge interpreter shutdown).
        # When stdin is a TTY, /dev/null or already closed the loop simply
        # blocks or ends harmlessly.
        try:
            for line in sys.stdin:
                if stop.is_set():
                    break
                apply_command(line)
        except (ValueError, OSError) as e:
            print(f"playback: stdin listener stopped, no more commands: {type(e).__name__}",
                  file=sys.stderr, flush=True)

    def callback(outdata, frames, time_info, status):
        if stop.is_set():
            outdata.fill(0)
            raise sd.CallbackStop
        try:
            block = block_q.get_nowait()
        except queue.Empty:
            if producer_done.is_set():
                outdata.fill(0)
                raise sd.CallbackStop
            outdata.fill(0)  # transient under-run: emit silence, keep going
            return
        if block is None:
            outdata.fill(0)
            raise sd.CallbackStop
        n = block.shape[0]
        if n < frames:
            outdata[:n] = block
            outdata[n:] = 0
            played["frames"] += n
            raise sd.CallbackStop
        outdata[:] = block
        played["frames"] += frames

    # Re-point the process-wide stop handlers (installed in main()) at the
    # graceful path now that a stream exists: setting `stop` unwinds the `with
    # sd.OutputStream(...)` block, so the device closes and the natural-end
    # marker is correctly suppressed before main() exits the process.
    install_stop_handlers(stop.set)

    prod_thread = threading.Thread(target=producer, daemon=True)
    prod_thread.start()

    stdin_thread = threading.Thread(target=stdin_listener, daemon=True)
    stdin_thread.start()

    with sd.OutputStream(
        device=device_index,
        channels=n_out,
        samplerate=sample_rate,
        dtype="float32",
        blocksize=BLOCKSIZE,
        callback=callback,
        finished_callback=finished.set,
    ):
        next_tick = time.monotonic()
        while not finished.is_set() and not stop.is_set():
            next_tick += interval_secs
            now = time.monotonic()
            if now - next_tick > interval_secs:
                next_tick = now
            sleep = next_tick - now
            # Event.wait (not time.sleep) so a stop signal breaks the loop at
            # once instead of after the remainder of the current --interval.
            if stop.wait(sleep if sleep > 0 else 0):
                break

            heard = played["frames"]
            jump_frame, jump_secs, wraps = timeline.advance(heard)
            for wrap in wraps:
                print(json.dumps({"type": "loop-pass", "pass": wrap["pass"], "ts": time.time(),
                                  "startSecs": wrap["startSecs"], "endSecs": wrap["endSecs"]}),
                      flush=True)
            elapsed = session_elapsed(jump_secs, heard - jump_frame, sample_rate, duration)
            print(json.dumps({
                "type": "progress",
                "elapsed": elapsed,
                "duration": duration,
            }), flush=True)
            with meter_lock:
                levels = [dict(l) for l in latest_levels]
                bus_levels = [dict(l) for l in latest_bus_levels]
            if history is not None:
                levels = history.levels(heard)
            level_event = {"type": "level", "tracks": levels}
            if mix is not None:
                level_event["buses"] = bus_levels
            print(json.dumps(level_event), flush=True)

    # A natural end (playback drained, no stop signal) gets the terminal marker;
    # a SIGTERM/SIGINT stop sets `stop` first, so it stays silent.
    if finished.is_set() and not stop.is_set():
        print(json.dumps({"type": "ended"}), flush=True)

    stop.set()
    prod_thread.join(timeout=1.0)


def main():
    # Before any work that can block (manifest read, stem opens, device query):
    # until #1340 the handlers went up inside _run_output_stream, so a SIGTERM
    # during startup used the default disposition and exited -15.
    install_stop_handlers(lambda: flush_and_exit(0))

    args = sys.argv[1:]

    device_arg = ""
    route_spec = ""
    interval_secs = 0.1
    start_secs = 0.0
    force_master = False
    mix_arg = ""
    loop_start_arg = ""
    loop_end_arg = ""
    solo_spec = ""
    analyze = False
    positional: list[str] = []

    i = 0
    while i < len(args):
        a = args[i]
        if a == "--device" and i + 1 < len(args):
            device_arg = args[i + 1]; i += 2
        elif a == "--route" and i + 1 < len(args):
            route_spec = args[i + 1]; i += 2
        elif a == "--interval" and i + 1 < len(args):
            interval_secs = float(args[i + 1]); i += 2
        elif a == "--start-at" and i + 1 < len(args):
            start_secs = max(0.0, float(args[i + 1])); i += 2
        elif a == "--mix" and i + 1 < len(args):
            mix_arg = args[i + 1]; i += 2
        elif a == "--loop-start" and i + 1 < len(args):
            loop_start_arg = args[i + 1]; i += 2
        elif a == "--loop-end" and i + 1 < len(args):
            loop_end_arg = args[i + 1]; i += 2
        elif a == "--solo" and i + 1 < len(args):
            solo_spec = args[i + 1]; i += 2
        elif a == "--analyze":
            analyze = True; i += 1
        elif a == "--master":
            force_master = True; i += 1
        else:
            positional.append(a); i += 1

    if not positional:
        print(json.dumps({"error": "usage: playback.py <session_dir> --device D --route SPEC"}), flush=True)
        flush_and_exit(1)
    session_dir = positional[0]

    if interval_secs <= 0:
        interval_secs = 0.1

    if device_arg:
        device_index = find_output_device(device_arg)
        if device_index is None:
            print(json.dumps({"error": f"output device not found: {device_arg}"}), flush=True)
            flush_and_exit(1)
    else:
        device_index = sd.default.device[1]
        if device_index is None or device_index < 0:
            devs = sd.query_devices()
            device_index = next(
                (i for i, d in enumerate(devs) if d["max_output_channels"] > 0), None
            )
            if device_index is None:
                print(json.dumps({"error": "no output device found"}), flush=True)
                flush_and_exit(1)

    try:
        play_session(session_dir, device_index, route_spec, interval_secs, force_master, start_secs,
                     resolve_mix_path(session_dir, mix_arg),
                     loop_from_args(loop_start_arg, loop_end_arg), solo_spec, analyze)
    except ValueError as e:
        print(json.dumps({"error": str(e)}), flush=True)
        flush_and_exit(1)
    except KeyboardInterrupt:
        flush_and_exit(0)
    flush_and_exit(0)


if __name__ == "__main__":
    main()
