#!/usr/bin/env python3
"""
Live capture + real-time analysis.

Usage:
  python3 scripts/stream.py [device] [window_secs] [channels] [options]
  python3 scripts/stream.py --list-devices
  python3 scripts/stream.py --list-output-devices

Positional args (all optional):
  device        device name or index (empty = default input)
  window_secs   heavy analysis-window length in seconds (default 3.0)
  channels      channel configuration (see below; default = first ≤2 device channels)

Options:
  --interval S  meter cadence in seconds (default 0.1) — how often lightweight
                level/spectrum updates are emitted, independent of window_secs
  --record PATH write captured audio to a single interleaved WAV at PATH (24-bit
                PCM, all device channels). Finalized on SIGINT/SIGTERM so a killed
                capture still yields a valid file.
  --session-dir PATH
                record a multitrack session into PATH: one 24-bit PCM stem WAV per
                armed strip (mono→1ch, stereo→2ch), demuxed from the device stream,
                plus a session.json manifest (see below). Finalized on SIGINT/SIGTERM.
  --arm TOKENS  which strips to record in a --session-dir session, as channel-config
                tokens matched against the configured strips (e.g. "0,2-3"). Defaults
                to all configured strips. Tokens not matching a configured strip error.
  --labels JSON JSON array of per-strip display labels aligned with the channels
                config (e.g. '["Kick","",""]'); "" = unlabeled. Used for stem
                filenames and session.json track labels.
  --monitor-out play the configured strips, folded to stereo, on the default
                output device so the input can be heard (#1844). Emits
                {"type":"monitor","active":true} once the output opens, or
                {"type":"monitor","active":false,"error":…} if it cannot (the
                meters and any recording keep running either way).
  --trim-db DB  software input trim in dB (clamped to TRIM_MIN_DB..TRIM_MAX_DB)
                applied to the analyzed level only, for inputs with no hardware
                input volume. Clip detection, recording, and the monitor feed
                stay on the raw samples. While running, a stdin line
                {"cmd":"trim","db":DB} changes it.

Channel configuration grammar (comma-separated groups):
  N        a mono strip on device channel N
  N-M      a stereo strip on the device-channel pair N and M (metered as L+R mean)
  e.g. "0,1-2,4" → mono ch0, stereo pair ch1+ch2, mono ch4

session.json (written at the --session-dir root on finalize) is the multitrack
contract consumed downstream: { name, createdAt (UTC ISO-8601), sampleRate, tracks[] }
where each track carries { id, label, kind, sourceChannels, file, frames }. `file`
is relative to the session dir so the folder stays movable.

Output: JSON lines on stdout.
  {"type":"device", "name":…}                                           — once, when the input opens
  {"type":"meter",  "ts":…, "channels":[…]}                            — every --interval
  {"type":"peaks",  "ts":…, "lanes":[{"id":"mix","data":"…"},{"id":"strip0","data":"…"},…]}
                                                                        — every --interval
  {"type":"window", "window":N, "ts":…, "channels":[…], "masking":[…]} — every window_secs
The "window" events carry the heavier context used by the (gated) LLM path. The
"peaks" events carry a base64-packed min/max waveform envelope for the DAW
workspace's mix lane plus one "strip{i}" lane per configured strip, in
configured order (#520, #521, ADR 0004).

Dependencies: pip install sounddevice numpy soundfile
"""

from __future__ import annotations

import os
import re
import math
import sys
import json
import time
import base64
import queue
import signal
import threading
import contextlib
import numpy as np
from collections import deque
from datetime import datetime, timezone

try:
    import sounddevice as sd
    from spectrum import GRID_POINTS, _grid_freqs, _band_edges, curve_from_power
    from levels import CLIP_THRESHOLD, ClipCounter, summarize_clips
except ImportError as e:
    print(json.dumps({"error": f"missing dependency: {e}"}), flush=True)
    sys.exit(1)

BANDS = [
    ("sub_bass",    20,    60),
    ("bass",        60,   250),
    ("low_mid",    250,   500),
    ("mid",        500,  2000),
    ("high_mid",  2000,  4000),
    ("presence",  4000,  6000),
    ("brilliance", 6000, 20000),
]

MASKING_THRESHOLD_DB = 3.0

# Analyzer log grid (issue #667): same 48-point 1/6-octave grid spectrum.py
# uses offline, so live and offline curves are directly comparable.
GRID_CENTERS = _grid_freqs()
GRID_EDGES = _band_edges(GRID_CENTERS)
CURVE_ROUND_DECIMALS = 1  # bounds the per-tick JSON payload (~320 B/channel)

# Shortest trailing slice a meter tick analyses. Long enough to resolve the
# sub-bass band (≈50 ms for 20 Hz) with margin; kept small so meters stay snappy.
METER_WINDOW_SECS = 0.2

# How long a clip stays latched on the live meter after the last clipped sample,
# so a transient clip is visible rather than flashing for one meter slice.
CLIP_HOLD_SECS = 1.5

# Peak-envelope resolution for the DAW workspace's mix waveform lane (ADR 0004).
WAVEFORM_BUCKETS_PER_SEC = 50
# u8 quantization of a peak value in [-1.0, 1.0] for the peak transport (ADR 0004).
QUANT_LEVELS = 256

# --monitor-out (#1844): the most audio the input→output monitor hand-off may
# hold before it drops the oldest frames. Bounds how far the monitor can lag
# the input when the two devices' clocks drift.
MONITOR_MAX_LATENCY_SECS = 0.25
MONITOR_CHANNELS = 2

# Software input trim range in dB, for inputs without a hardware input volume.
TRIM_MIN_DB = -24.0
TRIM_MAX_DB = 12.0


def clamp_trim_db(db: float) -> float:
    return max(TRIM_MIN_DB, min(TRIM_MAX_DB, float(db)))


def trim_gain(db: float) -> float:
    """Linear amplitude gain for a trim in dB."""
    return float(10.0 ** (db / 20.0))


def parse_trim_flag(value: str) -> float:
    """--trim-db's value, clamped. Raises ValueError when it isn't a finite number."""
    db = float(value)
    if not math.isfinite(db):
        raise ValueError(f"--trim-db must be a number of dB, got {value!r}")
    return clamp_trim_db(db)


def parse_trim_command(line: str) -> float | None:
    """The clamped dB of a stdin {"cmd":"trim","db":N} line, or None when the
    line is not a valid trim command."""
    try:
        msg = json.loads(line)
    except ValueError:
        return None
    if not isinstance(msg, dict) or msg.get("cmd") != "trim":
        return None
    db = msg.get("db")
    if isinstance(db, bool) or not isinstance(db, (int, float)) or not math.isfinite(db):
        return None
    return clamp_trim_db(db)


class TrimState:
    """The current software trim gain, written by the stdin listener thread and
    read by the meter loop. A single float attribute swap is atomic in CPython."""

    def __init__(self, db: float):
        self.set_db(db)

    def set_db(self, db: float) -> None:
        self.gain = trim_gain(clamp_trim_db(db))


def listen_for_trim(source, trim: TrimState, device=None) -> None:
    """Apply each stdin trim command until EOF. A line that is not a trim
    command is logged once to stderr and ignored. If stdin itself breaks, that
    is logged and the current trim is kept."""
    try:
        for line in source:
            line = line.strip()
            if not line:
                continue
            db = parse_trim_command(line)
            if db is None:
                print(f"stream.py: ignored stdin command device={device} "
                      f"({len(line)} bytes, not a trim command)", file=sys.stderr, flush=True)
                continue
            trim.set_db(db)
    except (OSError, ValueError) as e:
        print(f"stream.py: trim listener stopped device={device} error={type(e).__name__}",
              file=sys.stderr, flush=True)


def _enumerate_devices(channel_key: str) -> list[dict]:
    """Devices exposing at least one channel on `channel_key`
    ("max_input_channels" or "max_output_channels"), reporting that count as
    `channels`. Input and output enumeration are mirror images over the same
    PortAudio device table, so they share this walk."""
    devs = sd.query_devices()
    out = []
    for i, d in enumerate(devs):
        if d[channel_key] > 0:
            out.append({
                "index": i,
                "name": d["name"],
                "channels": d[channel_key],
                "default_sr": int(d["default_samplerate"]),
            })
    return out


def list_devices():
    print(json.dumps({"devices": _enumerate_devices("max_input_channels")}), flush=True)


def list_output_devices():
    print(json.dumps({"devices": _enumerate_devices("max_output_channels")}), flush=True)


def find_device(name_or_index: str):
    devs = sd.query_devices()
    try:
        idx = int(name_or_index)
        if 0 <= idx < len(devs):
            return idx
    except ValueError:
        pass

    lower = name_or_index.lower()
    for i, d in enumerate(devs):
        if lower in d["name"].lower() and d["max_input_channels"] > 0:
            return i

    return None


def parse_channel_groups(channels_arg: str, n_device_channels: int) -> list[dict]:
    """
    Parse the channel-configuration grammar into a list of strip groups.

    Returns groups like {"kind": "mono"|"stereo", "indices": [i] | [l, r],
    "name": str}. Raises ValueError on malformed tokens or out-of-range indices.
    """
    if not channels_arg:
        indices = list(range(min(2, n_device_channels)))
        return [{"kind": "mono", "indices": [i], "name": f"CH{i+1:02d}"} for i in indices]

    groups: list[dict] = []
    for token in channels_arg.split(","):
        token = token.strip()
        if not token:
            continue
        if "-" in token:
            parts = token.split("-")
            if len(parts) != 2:
                raise ValueError(f"invalid stereo group: {token!r}")
            l, r = int(parts[0]), int(parts[1])
            groups.append({
                "kind": "stereo",
                "indices": [l, r],
                "name": f"CH{l+1:02d}+CH{r+1:02d}",
            })
        else:
            i = int(token)
            groups.append({"kind": "mono", "indices": [i], "name": f"CH{i+1:02d}"})

    for g in groups:
        for ci in g["indices"]:
            if ci < 0 or ci >= n_device_channels:
                raise ValueError(
                    f"device has {n_device_channels} channels; requested index {ci}"
                )
    return groups


def apply_strip_labels(groups: list[dict], labels_json: str | None) -> list[dict]:
    """
    Overlay user-entered display labels (#482) onto configured strips, in place.

    `labels_json` is a JSON array of per-strip labels aligned index-for-index
    with `groups`; "" (or a missing/non-string entry) leaves that strip
    unlabeled. A falsy `labels_json` is a no-op. Extra entries beyond
    len(groups) are ignored. Returns `groups` (mutated) for chaining.
    """
    if not labels_json:
        return groups

    try:
        labels = json.loads(labels_json)
    except (ValueError, TypeError):
        labels = None
    if not isinstance(labels, list):
        raise ValueError('--labels must be a JSON array of strings, e.g. \'["Kick",""]\'')

    for i, g in enumerate(groups):
        if i >= len(labels):
            break
        label = labels[i]
        if isinstance(label, str) and label.strip():
            g["label"] = label.strip()
    return groups


def resolve_armed_strips(groups: list[dict], arm_arg: str | None,
                         n_device_channels: int) -> list[dict]:
    """
    Which configured strips to record in a session, in armed order.

    `arm_arg` is parsed with the same channel-config grammar as the strip layout
    (via parse_channel_groups, so token validation stays in one place); each
    requested strip is matched against a configured strip by its device indices
    (mono "N" → [N], stereo "N-M" → [N, M]). Absent/empty ⇒ all configured strips.
    Raises ValueError on a malformed token or one that isn't a configured strip.
    """
    if not arm_arg or not arm_arg.strip():
        return list(groups)

    requested = parse_channel_groups(arm_arg, n_device_channels)
    by_indices = {tuple(g["indices"]): g for g in groups}
    armed: list[dict] = []
    for rg in requested:
        g = by_indices.get(tuple(rg["indices"]))
        if g is None:
            raise ValueError(f"armed strip not configured: {rg['name']}")
        armed.append(g)
    return armed


# Longest slug in a stem file name. Keeps "NN-<slug>-N.wav" well under the
# 255-byte file-name limit whatever label a caller passes.
MAX_SLUG_LEN = 64


def slugify(label: str) -> str:
    """Filename-safe slug of a strip label (e.g. "CH02+CH03" → "ch02-ch03"), capped at MAX_SLUG_LEN."""
    slug = re.sub(r"[^a-zA-Z0-9]+", "-", label).strip("-").lower()
    slug = slug[:MAX_SLUG_LEN].rstrip("-")
    return slug or "strip"


def _unique_stem_name(session_dir: str, base: str) -> str:
    """`base` (an "NN-slug.wav"), suffixed -2/-3/… if that name is already taken."""
    name = base
    stem = base[:-4] if base.endswith(".wav") else base
    n = 2
    while os.path.exists(os.path.join(session_dir, name)):
        name = f"{stem}-{n}.wav"
        n += 1
    return name


def _utc_now_iso() -> str:
    """UTC timestamp as ISO-8601 with millisecond precision, e.g. 2026-07-03T14:32:07.512Z."""
    dt = datetime.now(timezone.utc)
    return dt.strftime("%Y-%m-%dT%H:%M:%S.") + f"{dt.microsecond // 1000:03d}Z"


def write_session_manifest(session_dir: str, created_at: str, sample_rate: int,
                           strip_writers: list[dict], frames: int) -> None:
    """Emit session.json at the session-dir root. `file` paths are dir-relative."""
    manifest = {
        "name": os.path.basename(os.path.normpath(session_dir)) or "session",
        "createdAt": created_at,
        "sampleRate": int(sample_rate),
        "tracks": [
            {
                "id": sw["id"],
                "label": sw["label"],
                "kind": sw["group"]["kind"],
                "sourceChannels": list(sw["group"]["indices"]),
                "file": sw["file"],
                "frames": int(frames),
            }
            for sw in strip_writers
        ],
    }
    with open(os.path.join(session_dir, "session.json"), "w") as f:
        json.dump(manifest, f, indent=2)


class SessionRecorder:
    """
    One --session-dir multitrack session: a PCM_24 stem WAV per armed strip plus a
    session.json manifest.

    Thread-safe. The writer thread calls write() as blocks arrive while the finalize
    path (normal exit or the SIGTERM/SIGINT handler) calls finalize(); an internal
    lock serializes stem close vs write, and the manifest is emitted exactly once
    (finalize() is idempotent). Stems open eagerly at construction so every manifest
    `file` resolves to a real WAV even for a zero-frame session.
    """

    def __init__(self, session_dir: str, armed_groups: list[dict], sample_rate: int,
                 created_at: str | None = None):
        import soundfile as sf
        self.session_dir = session_dir
        self.sample_rate = int(sample_rate)
        self.created_at = created_at or _utc_now_iso()
        self.frames = 0
        self._lock = threading.Lock()
        self._finalized = False

        os.makedirs(session_dir, exist_ok=True)
        self.tracks: list[dict] = []
        for idx, g in enumerate(armed_groups):
            # A user label with no alphanumeric content (e.g. "../.." or "!!!")
            # falls back to the channel identity, so a label that's effectively
            # empty (or traversal-looking) never drives the stem name (#482).
            label = (g.get("label") or "").strip()
            base = label if re.search(r"[A-Za-z0-9]", label) else g["name"]
            fname = _unique_stem_name(session_dir, f"{idx + 1:02d}-{slugify(base)}.wav")
            writer = sf.SoundFile(
                os.path.join(session_dir, fname), mode="w", samplerate=self.sample_rate,
                channels=len(g["indices"]), subtype="PCM_24",
            )
            self.tracks.append({
                "id": f"t{idx + 1}", "label": (g.get("label") or "").strip() or g["name"], "group": g,
                "file": fname, "writer": writer,
            })

    def write(self, block: np.ndarray) -> None:
        """Demux `block` into every stem (same column-select as analyze_groups) and
        advance the shared frame counter. A no-op once finalized."""
        with self._lock:
            if self._finalized:
                return
            for t in self.tracks:
                t["writer"].write(block[:, t["group"]["indices"]])
            self.frames += block.shape[0]

    def finalize(self) -> None:
        """Close every stem header and emit session.json. Idempotent + signal-safe."""
        with self._lock:
            if self._finalized:
                return
            self._finalized = True
            for t in self.tracks:
                if not t["writer"].closed:
                    t["writer"].close()
            write_session_manifest(
                self.session_dir, self.created_at, self.sample_rate,
                self.tracks, self.frames,
            )


def compute_band_rms_db(freqs, power_spectrum, low, high):
    mask = (freqs >= low) & (freqs < high)
    if not np.any(mask):
        return -120.0
    band_power = np.mean(power_spectrum[mask])
    if band_power <= 0:
        return -120.0
    return float(10.0 * np.log10(band_power + 1e-12))


def _windowed_stft(sig: np.ndarray, sample_rate: int, nperseg: int, hop: int) -> tuple[np.ndarray, np.ndarray]:
    """STFT with the replaced library's stft defaults (window
    'hann_periodic', boundary 'zeros', padded, scaling 'spectrum'), ported
    to numpy so the packaged runtime needs no scientific Python dependency
    (#665). Returns (freqs, Zxx) with Zxx shaped (nperseg//2 + 1, T)."""
    win = 0.5 - 0.5 * np.cos(2.0 * np.pi * np.arange(nperseg) / nperseg)
    pad = nperseg // 2
    x = np.pad(sig, pad, mode="constant")                  # boundary='zeros'
    nadd = (-(len(x) - nperseg) % hop) % nperseg           # padded=True
    x = np.pad(x, (0, nadd), mode="constant")
    frames = np.lib.stride_tricks.sliding_window_view(x, nperseg)[::hop]
    Zxx = np.fft.rfft(frames * win, axis=1) / win.sum()    # scaling='spectrum'
    freqs = np.fft.rfftfreq(nperseg, 1.0 / sample_rate)
    return freqs, Zxx.T


def analyze_signal(sig: np.ndarray, sample_rate: int, cols: np.ndarray | None = None,
                   gain: float = 1.0) -> dict:
    """
    Per-strip acoustic metrics for one collapsed signal.

    `sig` is the collapsed (L+R mean) signal used for level/spectrum. `cols` is
    the raw per-channel matrix for the strip; peak and clipping are taken from the
    hottest individual channel so a single clipping leg of a stereo pair is still
    flagged (averaging would mask it). Defaults to `sig` for a mono strip.

    `gain` is the software input trim: it scales the analyzed level and spectrum,
    but clipping is judged on the raw samples (a trim cannot undo converter
    clipping, and a boost must not invent it).
    """
    peak_src = sig if cols is None else cols
    raw_peak = float(np.max(np.abs(peak_src))) if peak_src.size else 0.0
    clipping = bool(raw_peak >= CLIP_THRESHOLD)
    if gain != 1.0:
        sig = sig * gain
    rms = float(np.sqrt(np.mean(sig ** 2))) if sig.size else 0.0
    peak = raw_peak * gain

    rms_db = float(20.0 * np.log10(rms + 1e-12))
    peak_db = float(20.0 * np.log10(peak + 1e-12))

    # STFT power spectrum for band analysis. nperseg adapts to short meter
    # windows so a 0.2 s slice doesn't error out.
    nperseg = min(4096, sig.size)
    if nperseg >= 32:
        hop = max(1, nperseg // 4)
        freqs, Zxx = _windowed_stft(sig, sample_rate, nperseg, hop)
        power = np.mean(np.abs(Zxx) ** 2, axis=1)
    else:
        freqs = np.array([0.0])
        power = np.array([0.0])

    bands = {name: compute_band_rms_db(freqs, power, low, high) for name, low, high in BANDS}
    curve = [round(v, CURVE_ROUND_DECIMALS)
             for v in curve_from_power(power, freqs, GRID_CENTERS, GRID_EDGES)]

    power_nz = np.clip(power, 0, None)
    total_power = float(np.sum(power_nz))
    if total_power > 0:
        centroid = float(np.sum(freqs * power_nz) / total_power)
        cumulative = np.cumsum(power_nz)
        rolloff_idx = int(np.searchsorted(cumulative, 0.85 * total_power))
        rolloff = float(freqs[min(rolloff_idx, len(freqs) - 1)])
    else:
        centroid = 0.0
        rolloff = 0.0

    return {
        "bands": bands,
        "curve": curve,
        "rms": rms_db,
        "peak": peak_db,
        "clipping": clipping,
        "centroid": centroid,
        "rolloff": rolloff,
    }


def clip_runs_summary(cols: np.ndarray, sample_rate: int, offset: int = 0) -> dict:
    """Clip runs in one window, counted by levels.py exactly as file analysis
    counts them, so grading can tell a single over from sustained clipping. A
    frame counts as clipped when any channel of the strip is at threshold.
    `offset` is the window's first frame on the capture clock, so run times
    read as time into the capture, not into the window."""
    counter = ClipCounter()
    counter.feed(np.any(np.abs(cols) >= CLIP_THRESHOLD, axis=1), offset)
    counter.close()
    return summarize_clips(counter, sample_rate, int(cols.shape[0]))


def analyze_groups(frames: np.ndarray, sample_rate: int, groups: list[dict],
                   clip_runs: bool = False, clip_offset: int = 0,
                   gain: float = 1.0) -> list[dict]:
    """One channel entry per configured strip (mono channel or stereo pair).
    `clip_runs` adds a per-strip `clip` run summary; only grade windows ask for
    it, which keeps the per-tick meter payload small. `clip_offset` is the
    window's first frame on the capture clock. `gain` is the software input
    trim (see analyze_signal); clip runs are always counted on the raw samples."""
    channels_out = []
    for g in groups:
        cols = frames[:, g["indices"]].astype(np.float64)
        sig = cols[:, 0] if cols.shape[1] == 1 else cols.mean(axis=1)
        metrics = analyze_signal(sig, sample_rate, cols=cols, gain=gain)
        entry = {
            "index": g["indices"][0],
            "name": g["name"],
            "kind": g["kind"],
            **metrics,
        }
        if clip_runs:
            entry["clip"] = clip_runs_summary(cols, sample_rate, clip_offset)
        channels_out.append(entry)
    return channels_out


def bucket_peaks(samples: list, buckets: int) -> list:
    """
    Split `samples` into `buckets` contiguous slices (the last bucket takes
    any remainder from integer division) and return a (min, max) tuple per
    slice. Empty input or `buckets <= 0` returns [] (ADR 0004).
    """
    if not samples or buckets <= 0:
        return []
    n = len(samples)
    base = n // buckets
    result = []
    idx = 0
    for i in range(buckets):
        if i == buckets - 1:
            chunk = samples[idx:]
        else:
            chunk = samples[idx:idx + base]
            idx += base
        if not chunk:
            continue
        result.append((min(chunk), max(chunk)))
    return result


def quantize_peak(value: float) -> int:
    """Map a peak value in [-1.0, 1.0] to a u8 level in [0, QUANT_LEVELS-1]
    (0.0 -> 128), clamping out-of-range input (ADR 0004)."""
    clamped = max(-1.0, min(1.0, value))
    return round((clamped + 1.0) * (QUANT_LEVELS - 1) / 2.0)


def mix_indices(groups: list[dict]) -> list[int]:
    """Sorted, de-duplicated device-channel indices across every configured
    strip's g["indices"]. The overall mix is the mean over these columns —
    not all device channels — so unconfigured silent channels never dilute
    the mix (#520)."""
    indices: set[int] = set()
    for g in groups:
        indices.update(g["indices"])
    return sorted(indices)


def build_peak_lanes(wf_samples, groups: list[dict], mix_cols: list[int], n_buckets: int) -> list:
    """One peaks lane per drawable signal: the overall mix first, then one
    "strip{i}" lane per configured strip, in configured order — matching the
    renderer's channelConfig index so lane ids map 1:1 onto the DAW shell's
    data-ch lanes (#521). Same collapse as analyze_groups: a stereo strip is
    the mean of its two columns."""
    lanes = []
    if mix_cols:
        mix_sig = wf_samples[:, mix_cols].astype(np.float64).mean(axis=1)
        pairs = bucket_peaks(mix_sig.tolist(), n_buckets)
        if pairs:
            lanes.append({"id": "mix", "peaks": pairs})
    for idx, g in enumerate(groups):
        cols = wf_samples[:, g["indices"]].astype(np.float64)
        sig = cols[:, 0] if cols.shape[1] == 1 else cols.mean(axis=1)
        pairs = bucket_peaks(sig.tolist(), n_buckets)
        if pairs:
            lanes.append({"id": f"strip{idx}", "peaks": pairs})
    return lanes


def encode_peaks_frame(lanes: list, ts: float) -> str:
    """Per lane, pack interleaved (quantize_peak(min), quantize_peak(max))
    bytes, base64-encode, and wrap in the "peaks" NDJSON envelope. Mirrors
    the spike's encode_frame_b64 candidate (ADR 0004,
    spike_waveform_transport.py:142-156)."""
    out_lanes = []
    for lane in lanes:
        packed = bytes(
            b
            for mn, mx in lane["peaks"]
            for b in (quantize_peak(mn), quantize_peak(mx))
        )
        out_lanes.append({
            "id": lane["id"],
            "data": base64.b64encode(packed).decode("ascii"),
        })
    return json.dumps({"type": "peaks", "ts": ts, "lanes": out_lanes})


def compute_masking(channels_out: list[dict]) -> list[dict]:
    """Pairs of strips within MASKING_THRESHOLD_DB in any band (potential masking)."""
    masking = []
    for band_name, _, _ in BANDS:
        for i in range(len(channels_out)):
            for j in range(i + 1, len(channels_out)):
                a = channels_out[i]["bands"][band_name]
                b = channels_out[j]["bands"][band_name]
                diff = abs(a - b)
                if diff <= MASKING_THRESHOLD_DB and max(a, b) > -60:
                    masking.append({
                        "band": band_name,
                        "channelA": channels_out[i]["name"],
                        "channelB": channels_out[j]["name"],
                        "diffDb": round(diff, 2),
                    })
    return masking


def fold_to_stereo(block: np.ndarray, groups: list[dict]) -> np.ndarray:
    """
    Fold the configured strips of a device block into one stereo monitor feed
    (#1844): a mono strip feeds both sides, a stereo strip keeps L→L and R→R.
    The sum is divided by the strip count so it never exceeds full scale.
    """
    out = np.zeros((block.shape[0], 2), dtype=np.float32)
    if not groups:
        return out
    for g in groups:
        idx = g["indices"]
        if g["kind"] == "stereo":
            out[:, 0] += block[:, idx[0]]
            out[:, 1] += block[:, idx[1]]
        else:
            out[:, 0] += block[:, idx[0]]
            out[:, 1] += block[:, idx[0]]
    out /= float(len(groups))
    return out


class MonitorFifo:
    """
    Bounded stereo hand-off between the input writer thread and the monitor
    output callback (#1844). Input and output run on separate device clocks, so
    an overrun drops the OLDEST frames (bounding monitor latency to max_frames)
    and an underrun pads with silence. Thread-safe.
    """

    def __init__(self, max_frames: int):
        self.max_frames = max(1, int(max_frames))
        self._blocks: deque[np.ndarray] = deque()
        self._frames = 0
        self._lock = threading.Lock()

    def push(self, stereo: np.ndarray) -> None:
        with self._lock:
            self._blocks.append(stereo)
            self._frames += stereo.shape[0]
            while self._frames > self.max_frames:
                excess = self._frames - self.max_frames
                head = self._blocks[0]
                if head.shape[0] <= excess:
                    self._blocks.popleft()
                    self._frames -= head.shape[0]
                else:
                    self._blocks[0] = head[excess:]
                    self._frames -= excess

    def pull(self, n: int) -> np.ndarray:
        out = np.zeros((n, 2), dtype=np.float32)
        filled = 0
        with self._lock:
            while filled < n and self._blocks:
                head = self._blocks[0]
                take = min(n - filled, head.shape[0])
                out[filled:filled + take] = head[:take]
                filled += take
                if take == head.shape[0]:
                    self._blocks.popleft()
                else:
                    self._blocks[0] = head[take:]
                self._frames -= take
        return out


def stream_live(device_index, window_secs: float, groups: list[dict],
                interval_secs: float, record_path,
                session_dir: str | None = None,
                armed_groups: list[dict] | None = None,
                monitor_out: bool = False,
                trim_db: float = 0.0):
    dev_info = sd.query_devices(device_index)
    sample_rate = int(dev_info["default_samplerate"])
    n_device_channels = dev_info["max_input_channels"]

    window_samples = int(window_secs * sample_rate)
    meter_samples = max(1, int(METER_WINDOW_SECS * sample_rate))

    # Analysis ring buffer of raw blocks (not per-frame), guarded by `lock`.
    # Keeping whole blocks lets the audio callback do one cheap append and lets
    # trailing() copy only the tail it needs instead of the entire window.
    blocks: deque[np.ndarray] = deque()
    buffered_samples = 0
    lock = threading.Lock()

    # Recording is opened lazily so a monitor-only run never touches the disk.
    # Two independent, optional sinks: a single interleaved WAV (--record, guarded
    # by recorder_lock) and a per-strip session (--session-dir → a SessionRecorder,
    # self-guarded). The callback thread writes; the finalize path (normal exit or
    # the signal handler) closes and — for a session — writes session.json.
    recorder = None
    recorder_lock = threading.Lock()
    session = None

    if record_path:
        import soundfile as sf
        recorder = sf.SoundFile(
            record_path, mode="w", samplerate=sample_rate,
            channels=n_device_channels, subtype="PCM_24",
        )

    if session_dir:
        armed = armed_groups if armed_groups is not None else groups
        session = SessionRecorder(session_dir, armed, sample_rate)

    # --monitor-out (#1844): the configured strips, folded to stereo, are handed
    # to an output stream on the default output device so the engineer can hear
    # the input. Filled by the writer thread, drained by the output callback.
    monitor_fifo = MonitorFifo(int(MONITOR_MAX_LATENCY_SECS * sample_rate)) if monitor_out else None

    stop = threading.Event()

    # Software input trim: --trim-db seeds it, stdin trim commands change it.
    trim = TrimState(trim_db)
    threading.Thread(target=listen_for_trim, args=(sys.stdin, trim, device_index), daemon=True).start()

    def finalize():
        stop.set()
        with recorder_lock:
            if recorder is not None and not recorder.closed:
                recorder.close()
        if session is not None:
            session.finalize()

    # The PortAudio callback runs on a real-time thread: it must not block on
    # disk I/O or do heavy work. It only copies the block onto a queue; a writer
    # thread drains the queue to disk and into the analysis ring buffer.
    audio_q: "queue.Queue[np.ndarray | None]" = queue.Queue()

    def audio_callback(indata, frames, time_info, status):
        audio_q.put(np.array(indata, dtype=np.float32, copy=True))

    def writer_loop():
        nonlocal buffered_samples
        while True:
            block = audio_q.get()
            if block is None:
                return
            try:
                if recorder is not None:
                    with recorder_lock:
                        if not recorder.closed:
                            recorder.write(block)
                if session is not None:
                    session.write(block)
            except Exception as e:
                # A write failure (disk full, I/O error) would otherwise kill
                # this daemon thread silently and freeze the capture. Surface it
                # and stop so the main loop finalizes what was captured.
                print(json.dumps({"error": f"recording write failed: {e}"}), flush=True)
                stop.set()
                return
            if monitor_fifo is not None:
                monitor_fifo.push(fold_to_stereo(block, groups))
            with lock:
                blocks.append(block)
                buffered_samples += block.shape[0]
                # Trim from the front, keeping at least a full window.
                while blocks and buffered_samples - blocks[0].shape[0] >= window_samples:
                    buffered_samples -= blocks.popleft().shape[0]

    writer = threading.Thread(target=writer_loop, daemon=True)
    writer.start()

    # Stopping (normal exit or Electron's SIGTERM) must flush blocks already
    # queued to the writer *before* closing headers, or the buffered tail is
    # dropped from every stem. shutdown() sends the end-of-input sentinel, waits
    # (bounded, so a wedged writer can't hang the stop) for the drain, then
    # finalizes. Idempotent, and registered only after the writer exists so an
    # early signal can't reference it.
    shutting_down = threading.Event()

    def shutdown():
        if shutting_down.is_set():
            return
        shutting_down.set()
        stop.set()
        audio_q.put(None)         # end-of-input sentinel
        writer.join(timeout=1.5)  # let the writer flush the queued tail
        finalize()

    # Electron stops capture with SIGTERM; the default handler skips `finally`,
    # so register explicitly to guarantee every header is finalized on stop.
    def _on_signal(*_args):
        shutdown()
        sys.exit(0)
    signal.signal(signal.SIGTERM, _on_signal)
    signal.signal(signal.SIGINT, _on_signal)

    def trailing(n_samples: int) -> np.ndarray:
        # Gather only the tail blocks that cover n_samples, minimizing the copy
        # and the time spent holding the lock.
        with lock:
            if not blocks:
                return np.empty((0, n_device_channels), dtype=np.float32)
            picked = []
            total = 0
            for block in reversed(blocks):
                picked.append(block)
                total += block.shape[0]
                if total >= n_samples:
                    break
            data = np.concatenate(list(reversed(picked)), axis=0)
        if data.shape[0] > n_samples:
            data = data[-n_samples:]
        return data

    # Latch a clip for CLIP_HOLD_SECS so a transient clip stays visible instead of
    # flashing for one 0.2 s meter slice.
    clip_hold: dict[str, float] = {}

    def apply_clip_hold(channels_out: list[dict], now: float):
        for ch in channels_out:
            if ch["clipping"]:
                clip_hold[ch["name"]] = now
            elif now - clip_hold.get(ch["name"], -1e9) < CLIP_HOLD_SECS:
                ch["clipping"] = True

    # Hoisted out of the meter loop — groups don't change mid-capture (#520).
    mix_cols = mix_indices(groups)

    def monitor_callback(outdata, frames, time_info, status):
        outdata[:] = monitor_fifo.pull(frames)

    with contextlib.ExitStack() as streams:
        streams.enter_context(sd.InputStream(
            device=device_index,
            channels=n_device_channels,
            samplerate=sample_rate,
            dtype="float32",
            callback=audio_callback,
        ))
        # Name the input actually opened — including a resolved system default —
        # so the live label can say which device is being measured.
        print(json.dumps({"type": "device", "name": dev_info["name"]}), flush=True)
        if monitor_fifo is not None:
            # A monitor output that will not open must not cost the meters or
            # the recording: report it and keep going without it.
            try:
                streams.enter_context(sd.OutputStream(
                    channels=MONITOR_CHANNELS,
                    samplerate=sample_rate,
                    dtype="float32",
                    callback=monitor_callback,
                ))
                print(json.dumps({"type": "monitor", "active": True}), flush=True)
            except Exception as e:
                print(json.dumps({"type": "monitor", "active": False, "error": str(e)}), flush=True)
        window_counter = 0
        # Capture-clock frame where the next grade window starts. Grade windows
        # are back to back (one window_secs slice every window_secs), so their
        # lengths add up to the capture clock.
        clip_offset = 0
        ticks_per_window = max(1, round(window_secs / interval_secs))
        tick = 0
        next_tick = time.monotonic()

        while not stop.is_set():
            next_tick += interval_secs
            now = time.monotonic()
            # If a slow tick left us more than one interval behind, resync to now
            # instead of busy-spinning to "catch up" (which would flood stdout).
            if now - next_tick > interval_secs:
                next_tick = now
            sleep = next_tick - now
            if sleep > 0:
                time.sleep(sleep)

            frames = trailing(meter_samples)
            if frames.shape[0] < 2:
                continue

            # Lightweight meter tick — the real-time view.
            channels_out = analyze_groups(frames, sample_rate, groups, gain=trim.gain)
            apply_clip_hold(channels_out, time.monotonic())
            print(json.dumps({
                "type": "meter",
                "ts": time.time(),
                "channels": channels_out,
            }), flush=True)

            # Peak-envelope frame for the DAW waveform lane (#520, ADR 0004). Emitted from
            # this meter loop only — never the audio callback or writer thread — preserving
            # the recording-safety split the spike's architecture proved.
            n_buckets = max(1, round(WAVEFORM_BUCKETS_PER_SEC * interval_secs))
            wf_samples = trailing(max(1, int(interval_secs * sample_rate)))
            # Require at least n_buckets samples so bucket_peaks fills every bucket
            # (fewer samples than buckets collapses to a single bucket — see
            # bucket_peaks' `base = n // buckets` — which would emit a
            # shorter-than-expected frame and permanently misalign the renderer's
            # bucketsPerSecond assumption for the rest of the capture). Skips the
            # earliest tick(s), before the ring buffer has filled — mirrors the
            # meter loop's own `if frames.shape[0] < 2: continue` skip-tick guard.
            if wf_samples.shape[0] >= n_buckets:
                lanes = build_peak_lanes(wf_samples, groups, mix_cols, n_buckets)
                if lanes:
                    print(encode_peaks_frame(lanes, time.time()), flush=True)

            # Heavier window tick — trend context for the (gated) LLM path.
            tick += 1
            if tick >= ticks_per_window:
                tick = 0
                window_counter += 1
                win_frames = trailing(window_samples)
                win_channels = analyze_groups(win_frames, sample_rate, groups,
                                              clip_runs=True, clip_offset=clip_offset,
                                              gain=trim.gain)
                clip_offset += int(win_frames.shape[0])
                print(json.dumps({
                    "type": "window",
                    "window": window_counter,
                    "ts": time.time(),
                    "channels": win_channels,
                    "masking": compute_masking(win_channels),
                }), flush=True)

    shutdown()  # drain the queued tail, then finalize


def main():
    args = sys.argv[1:]

    if args and args[0] == "--list-devices":
        list_devices()
        return

    if args and args[0] == "--list-output-devices":
        list_output_devices()
        return

    # Split optional flags from positional args.
    interval_secs = 0.1
    record_path = None
    session_dir = None
    arm_arg = None
    labels_json = None
    monitor_out = False
    trim_db = 0.0
    positional: list[str] = []
    i = 0
    while i < len(args):
        a = args[i]
        if a == "--interval" and i + 1 < len(args):
            interval_secs = float(args[i + 1]); i += 2
        elif a == "--record" and i + 1 < len(args):
            record_path = args[i + 1]; i += 2
        elif a == "--session-dir" and i + 1 < len(args):
            session_dir = args[i + 1]; i += 2
        elif a == "--arm" and i + 1 < len(args):
            arm_arg = args[i + 1]; i += 2
        elif a == "--labels" and i + 1 < len(args):
            labels_json = args[i + 1]; i += 2
        elif a == "--monitor-out":
            monitor_out = True; i += 1
        elif a == "--trim-db" and i + 1 < len(args):
            try:
                trim_db = parse_trim_flag(args[i + 1])
            except ValueError as e:
                print(f"stream.py: --trim-db refused device=none status=bad-trim-db "
                      f"({len(args[i + 1])} chars)", file=sys.stderr, flush=True)
                print(json.dumps({"error": str(e)}), flush=True)
                sys.exit(1)
            i += 2
        else:
            positional.append(a); i += 1

    device_arg = positional[0] if len(positional) > 0 else ""
    window_secs = float(positional[1]) if len(positional) > 1 and positional[1] else 3.0
    channels_arg = positional[2] if len(positional) > 2 and positional[2] else ""

    if interval_secs <= 0:
        interval_secs = 0.1

    if device_arg:
        device_index = find_device(device_arg)
        if device_index is None:
            print(json.dumps({"error": f"device not found: {device_arg}"}), flush=True)
            sys.exit(1)
    else:
        device_index = sd.default.device[0]
        if device_index is None or device_index < 0:
            devs = sd.query_devices()
            device_index = next(
                (i for i, d in enumerate(devs) if d["max_input_channels"] > 0), None
            )
            if device_index is None:
                print(json.dumps({"error": "no input device found"}), flush=True)
                sys.exit(1)

    dev_info = sd.query_devices(device_index)
    n_device_channels = dev_info["max_input_channels"]

    try:
        groups = parse_channel_groups(channels_arg, n_device_channels)
        # Attach display labels right after parsing (#482): armed_groups below
        # is built from these same dict objects, so labeling here carries
        # through to whichever strips end up armed.
        apply_strip_labels(groups, labels_json)
    except ValueError as e:
        print(json.dumps({"error": str(e)}), flush=True)
        sys.exit(1)

    armed_groups = None
    if session_dir:
        try:
            armed_groups = resolve_armed_strips(groups, arm_arg, n_device_channels)
        except ValueError as e:
            print(json.dumps({"error": str(e)}), flush=True)
            sys.exit(1)

    try:
        stream_live(device_index, window_secs, groups, interval_secs, record_path,
                    session_dir, armed_groups, monitor_out, trim_db)
    except KeyboardInterrupt:
        sys.exit(0)


if __name__ == "__main__":
    main()
