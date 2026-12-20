#!/usr/bin/env python3
"""
SessionMix renderer for the Python engine (ADR-0168, ADR-0173): pure numpy
functions shared by playback.py (live) and bounce.py (offline).

Reads the `mix.json` shape defined by packages/shared/src/mix-model.ts and
renders one block at a time:

  stem → (pre-fader sends tap here) → fader → pan
       → (post-fader sends tap here) → destination (main or a group)
  directOut copies the post-fader, post-pan signal to device channels.
  Groups sum their tracks, aux buses sum their sends; both apply their own
  fader and output to main or device channels. Main applies its fader and
  outputs to device channels. Buses never feed buses.

Every internal bus is stereo. Laws — gain and pan are parity-tested against
mix-model.ts from packages/shared/src/mix-model.parity.json, and the rest are
ADR-0171 §4, shared with the native (AVAudioEngine) engine:
  - gain: dB → linear, with MIN_GAIN_DB (-144) and below = exact silence.
  - pan: constant-power sin/cos (panGains), centre = -3 dB per side. A mono
    track feeds both sides through it; a stereo track applies it per side
    (L × left gain, R × right gain), so a centred stereo track is also -3 dB.
  - pre-fader sends are unpanned: a mono track feeds both sides of the aux at
    the send level, a stereo track L→L and R→R.
  - mute (and solo-in-place) silences the whole track: fader path, every
    send (pre and post) and the direct out.
  - a bus routed to device channels does not also reach main.
  - no plugin-latency compensation (inserts are native-only anyway).
  - a stereo signal sent to ONE device channel is the equal-power sum
    sqrt(1/2)·(L+R), so a centre-panned mono source arrives at unity.
Inserts are not rendered here (ADR-0015 keeps this engine numpy-only);
`hasInserts` lets the caller warn that they need the native engine.
"""

import json
import math

import numpy as np

MIX_MODEL_VERSION = 1
MAIN_BUS_ID = "main"
MIN_GAIN_DB = -144.0
MAX_OUTPUT_WIDTH = 2
MONO_SUM = math.sqrt(0.5)       # equal-power stereo → one channel
UNPANNED = (1.0, 1.0)           # pre-fader taps: no pan law
LEVEL_FLOOR = 1e-12             # keeps log10 finite on silence
CLIP_LEVEL = 0.999


def db_to_gain(db: float) -> float:
    """Mirror of mix-model.ts dbToGain."""
    return 0.0 if db <= MIN_GAIN_DB else 10.0 ** (db / 20.0)


def pan_gains(pan: float) -> tuple[float, float]:
    """Mirror of mix-model.ts panGains: constant-power sin/cos, [L, R]."""
    p = min(1.0, max(-1.0, float(pan)))
    theta = (p + 1.0) * math.pi / 4.0
    return math.cos(theta), math.sin(theta)


def effective_mutes(strips: list[dict]) -> list[bool]:
    """Mirror of mix-model.ts effectiveTrackMutes (solo-in-place)."""
    any_solo = any(bool(s.get("solo")) for s in strips)
    return [bool(s.get("mute")) or (any_solo and not s.get("solo")) for s in strips]


def default_mix(tracks: list[dict]) -> dict:
    """Mirror of mix-model.ts defaultSessionMix: every track to main on 0-1."""
    return {
        "version": MIX_MODEL_VERSION,
        "tracks": [{"trackId": t["id"], "gainDb": 0, "pan": 0, "mute": False, "solo": False,
                    "destination": MAIN_BUS_ID, "sends": [], "inserts": [], "directOut": None}
                   for t in tracks],
        "buses": [],
        "main": {"gainDb": 0, "mute": False, "output": [0, 1], "inserts": []},
    }


def load_mix_file(path: str) -> dict:
    """Read a mix.json; raises ValueError (never OSError) so callers have one
    failure type to report."""
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError) as e:
        raise ValueError(f"could not read mix {path!r}: {e}")


def _channels(value, who: str) -> list[int]:
    if (not isinstance(value, list) or not 1 <= len(value) <= MAX_OUTPUT_WIDTH
            or not all(isinstance(c, int) and not isinstance(c, bool) and c >= 0 for c in value)):
        raise ValueError(f"{who} must be 1-{MAX_OUTPUT_WIDTH} device channels (0-based), got {value!r}")
    return list(value)


def compile_mix(mix: dict, tracks: list[dict]) -> dict:
    """
    Turn a SessionMix dict into the flat per-block structure render_block
    reads, aligned to the manifest's `tracks` order (matched by track id).
    Raises ValueError on anything the graph cannot render — the caller keeps
    its previous mix. The app validates with validateSessionMix first; this is
    the engine's own guard.
    """
    if not isinstance(mix, dict) or mix.get("version") != MIX_MODEL_VERSION:
        raise ValueError(f"mix must be an object with version {MIX_MODEL_VERSION}")
    strips_in, buses_in, main_in = mix.get("tracks"), mix.get("buses"), mix.get("main")
    if not isinstance(strips_in, list) or not isinstance(buses_in, list) or not isinstance(main_in, dict):
        raise ValueError("mix needs tracks, buses and main")

    has_inserts = bool(main_in.get("inserts"))
    buses, bus_index = [], {}
    for b in buses_in:
        bid = b.get("id")
        if bid == MAIN_BUS_ID or bid in bus_index:
            raise ValueError(f"bus id {bid!r} is reserved or duplicated")
        if b.get("kind") not in ("group", "aux"):
            raise ValueError(f"bus {bid!r} kind must be group or aux")
        out = b.get("output")
        bus_index[bid] = len(buses)
        buses.append({
            "id": bid, "name": b.get("name") or bid, "kind": b["kind"],
            "gain": 0.0 if b.get("mute") else db_to_gain(float(b.get("gainDb", 0))),
            "output": None if out == MAIN_BUS_ID else _channels(out, f"bus {bid!r} output"),
            "print": bool(b.get("print")),
        })
        has_inserts = has_inserts or bool(b.get("inserts"))

    by_id = {s.get("trackId"): s for s in strips_in}
    ordered = []
    for t in tracks:
        if t["id"] not in by_id:
            raise ValueError(f"track {t['id']!r} has no mixer strip")
        ordered.append(by_id[t["id"]])
    mutes = effective_mutes(ordered)

    compiled_tracks = []
    for t, s, muted in zip(tracks, ordered, mutes):
        dest = s.get("destination", MAIN_BUS_ID)
        if dest == MAIN_BUS_ID:
            dest_idx = -1
        elif dest in bus_index and buses[bus_index[dest]]["kind"] == "group":
            dest_idx = bus_index[dest]
        else:
            raise ValueError(f"track {t['id']!r} must feed main or a group, not {dest!r}")
        sends = []
        for send in s.get("sends", []):
            target = bus_index.get(send.get("busId"))
            if target is None or buses[target]["kind"] != "aux":
                raise ValueError(f"track {t['id']!r} sends to {send.get('busId')!r}, which is not an aux bus")
            sends.append((target, db_to_gain(float(send.get("levelDb", 0))), send.get("timing") == "pre"))
        direct = s.get("directOut")
        pan = float(s.get("pan", 0))
        compiled_tracks.append({
            "gain": 0.0 if muted else db_to_gain(float(s.get("gainDb", 0))),
            "pan": pan_gains(pan),
            "dest": dest_idx,
            "sends": [] if muted else sends,
            "direct": None if direct is None else _channels(direct, f"track {t['id']!r} direct out"),
        })
        has_inserts = has_inserts or bool(s.get("inserts"))

    return {
        "tracks": compiled_tracks,
        "buses": buses,
        "main": {
            "gain": 0.0 if main_in.get("mute") else db_to_gain(float(main_in.get("gainDb", 0))),
            "output": _channels(main_in.get("output"), "main output"),
        },
        "hasInserts": has_inserts,
    }


def required_channels(compiled: dict) -> int:
    """Highest device channel any output uses, + 1."""
    used = list(compiled["main"]["output"])
    for b in compiled["buses"]:
        if b["output"] is not None:
            used += b["output"]
    for t in compiled["tracks"]:
        if t["direct"] is not None:
            used += t["direct"]
    return 1 + max(used, default=-1)


def fold_to_stereo(compiled: dict) -> dict:
    """The device is too small (or --master): every bus returns to main, direct
    outs are dropped (they would double the track in main), and main plays on
    0-1. Returns a new dict; `compiled` is not changed."""
    return {
        "tracks": [dict(t, direct=None) for t in compiled["tracks"]],
        "buses": [dict(b, output=None) for b in compiled["buses"]],
        "main": dict(compiled["main"], output=[0, 1]),
        "hasInserts": compiled["hasInserts"],
    }


def _as_stereo(block: np.ndarray, gains: tuple[float, float]) -> np.ndarray:
    if block.shape[1] == 1:
        return block[:, :1] * np.array(gains, dtype=np.float32)
    return block[:, :2] * np.array(gains, dtype=np.float32)


def _to_device(out: np.ndarray, stereo: np.ndarray, channels: list[int]) -> None:
    width = out.shape[1]
    if len(channels) == 1:
        if channels[0] < width:
            out[:, channels[0]] += MONO_SUM * (stereo[:, 0] + stereo[:, 1])
        return
    for side, ch in enumerate(channels):
        if ch < width:
            out[:, ch] += stereo[:, side]


def render_buses(compiled: dict, track_blocks: list[np.ndarray]):
    """
    Mix one block of every track into the stereo buses. Returns
    (frames, main, buses, directs): `main` and each of `buses` are post-fader
    (frames, 2) arrays; `directs` is [(stereo, channels)] per direct out.
    Tracks that have ended (0-length block) contribute silence.
    """
    frames = max((b.shape[0] for b in track_blocks), default=0)
    main_sum = np.zeros((frames, 2), dtype=np.float32)
    bus_sums = [np.zeros((frames, 2), dtype=np.float32) for _ in compiled["buses"]]
    directs = []
    for t, blk in zip(compiled["tracks"], track_blocks):
        n = blk.shape[0]
        if n == 0 or (t["gain"] == 0.0 and not t["sends"]):
            continue
        post = _as_stereo(blk, t["pan"]) * np.float32(t["gain"])
        if t["gain"] != 0.0:
            target = main_sum if t["dest"] == -1 else bus_sums[t["dest"]]
            target[:n] += post
            if t["direct"] is not None:
                padded = np.zeros((frames, 2), dtype=np.float32)
                padded[:n] = post
                directs.append((padded, t["direct"]))
        if t["sends"]:
            pre = None
            for bus_idx, level, is_pre in t["sends"]:
                if is_pre:
                    if pre is None:
                        pre = _as_stereo(blk, UNPANNED)
                    bus_sums[bus_idx][:n] += pre * np.float32(level)
                else:
                    bus_sums[bus_idx][:n] += post * np.float32(level)

    buses_out = []
    for b, s in zip(compiled["buses"], bus_sums):
        s *= np.float32(b["gain"])
        if b["output"] is None:
            main_sum += s
        buses_out.append(s)
    main_sum *= np.float32(compiled["main"]["gain"])
    return frames, main_sum, buses_out, directs


def render_block(compiled: dict, track_blocks: list[np.ndarray], n_out: int):
    """
    Mix one block and route it to an (frames, n_out) device block, hard-clipped
    to ±1. Channels at or past `n_out` (a live re-route beyond the stream width
    fixed at open) are dropped. Returns (out, meters) where meters maps "main"
    and every bus id to its post-fader stereo signal.
    """
    frames, main, buses, directs = render_buses(compiled, track_blocks)
    out = np.zeros((frames, n_out), dtype=np.float32)
    _to_device(out, main, compiled["main"]["output"])
    for b, s in zip(compiled["buses"], buses):
        if b["output"] is not None:
            _to_device(out, s, b["output"])
    for stereo, channels in directs:
        _to_device(out, stereo, channels)
    np.clip(out, -1.0, 1.0, out=out)
    meters = {MAIN_BUS_ID: main}
    for b, s in zip(compiled["buses"], buses):
        meters[b["id"]] = s
    return out, meters


def _level(signal: np.ndarray) -> tuple[float, float]:
    if signal.size == 0:
        return 0.0, 0.0
    return float(np.sqrt(np.mean(signal ** 2))), float(np.max(np.abs(signal)))


def bus_levels(compiled: dict, meters: dict) -> list[dict]:
    """Meter entries (dBFS RMS/peak + clipping) for main then every bus."""
    entries = [(MAIN_BUS_ID, "Main")] + [(b["id"], b["name"]) for b in compiled["buses"]]
    levels = []
    for bus_id, name in entries:
        rms, peak = _level(meters.get(bus_id, np.zeros((0, 2), np.float32)))
        levels.append({
            "id": bus_id, "name": name,
            "rms": float(20.0 * np.log10(rms + LEVEL_FLOOR)),
            "peak": float(20.0 * np.log10(peak + LEVEL_FLOOR)),
            "clipping": bool(peak >= CLIP_LEVEL),
        })
    return levels
