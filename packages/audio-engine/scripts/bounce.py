#!/usr/bin/env python3
"""
Offline bounce of a captured session's SessionMix (ADR-0173).

Renders, faster than real time and one block at a time (never the whole
session in memory):
  - main.wav — the main bus, post-fader;
  - <bus name>.wav — every bus with "print": true, post-fader;
into <session_dir>/bounces/<UTC stamp>/ as 24-bit stereo WAV at the session
sample rate. Device routing does not apply offline: a bus routed to device
channels is still printed, and stays out of main exactly as it does live.
Inserts are skipped (warned once) — this engine is numpy only (ADR-0015).

Usage:
  python3 scripts/bounce.py <session_dir> [--mix PATH]

  --mix PATH  the mix to render. Default: <session_dir>/mix.json when it
              exists, else every track flat to main.

Output: JSON lines on stdout.
  {"type":"start","outDir":…,"totalFrames":N,"files":[{busId,name,path},…]}
  {"type":"warning","code":"inserts-need-native-engine","message":…}
  {"type":"progress","frames":F,"totalFrames":N,"fraction":0…1}
  {"type":"done","outDir":…,"files":[{busId,name,path},…]}
  {"type":"cancelled"}                 — SIGTERM/SIGINT; nothing left on disk
  {"error":…}                          — exit code 1

Files are written as "<name>.wav.partial" and renamed only after every file
has rendered, so a cancelled or failed bounce never leaves a WAV that looks
finished; on cancel or error the partial files and the stamp folder are
removed.

Dependencies: numpy, soundfile
"""

import os
import re
import sys
import json
import signal
import threading
from datetime import datetime, timezone

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import mix_engine  # noqa: E402

try:
    import soundfile as sf
except ImportError as e:
    print(json.dumps({"error": f"missing dependency: {e}"}), flush=True)
    sys.exit(1)

BLOCK_FRAMES = 65536       # offline: big blocks, bounded memory
PROGRESS_STEP = 0.01       # emit progress at most once per 1 %
BOUNCES_DIR = "bounces"
MIX_FILENAME = "mix.json"
PARTIAL_SUFFIX = ".partial"
SUBTYPE = "PCM_24"
FALLBACK_NAME = "bus"
INSERTS_WARNING = {
    "type": "warning",
    "code": "inserts-need-native-engine",
    "message": "This mix has Audio Unit inserts. The bounce skips them; "
               "the native mix engine renders them.",
}
_UNSAFE = re.compile(r'[/\\:*?"<>|\x00-\x1f]')


def utc_stamp(now: datetime) -> str:
    return now.astimezone(timezone.utc).strftime("%Y%m%dT%H%M%SZ")


def safe_filename(name: str) -> str:
    cleaned = _UNSAFE.sub("-", name).strip().strip(".").strip()
    return cleaned or FALLBACK_NAME


def bounce_targets(compiled: dict) -> list:
    """[("main", "main.wav"), (bus_index, "<name>.wav"), …] for main and every
    printed bus. Names are unique case-insensitively (macOS volumes are)."""
    targets = [(mix_engine.MAIN_BUS_ID, "main.wav")]
    taken = {"main"}
    for i, b in enumerate(compiled["buses"]):
        if not b["print"]:
            continue
        base = safe_filename(b["name"])
        name, n = base, 1
        while name.lower() in taken:
            n += 1
            name = f"{base}-{n}"
        taken.add(name.lower())
        targets.append((i, f"{name}.wav"))
    return targets


def install_stop_handlers(stop: threading.Event, register=signal.signal) -> None:
    def _handler(*_args):
        stop.set()

    register(signal.SIGTERM, _handler)
    register(signal.SIGINT, _handler)


def _unique_dir(root: str, stamp: str) -> str:
    path, n = os.path.join(root, stamp), 1
    while os.path.exists(path):
        n += 1
        path = os.path.join(root, f"{stamp}-{n}")
    return path


def _open_stems(session_dir: str, manifest: dict) -> list:
    handles = []
    try:
        for t in manifest["tracks"]:
            path = os.path.join(session_dir, t["file"])
            if not os.path.isfile(path):
                raise ValueError(f"stem not found: {t['file']}")
            h = sf.SoundFile(path)
            handles.append(h)
            if h.samplerate != manifest["sampleRate"]:
                raise ValueError(f"stem {t['file']} is {h.samplerate} Hz but the session is "
                                 f"{manifest['sampleRate']} Hz")
    except Exception:
        for h in handles:
            h.close()
        raise
    return handles


def _load_manifest(session_dir: str) -> dict:
    path = os.path.join(session_dir, "session.json")
    try:
        with open(path) as f:
            raw = json.load(f)
        tracks = [{"id": t.get("id") or f"t{i + 1}", "label": t.get("label", ""),
                   "kind": t["kind"], "file": t["file"]} for i, t in enumerate(raw["tracks"])]
        return {"sampleRate": int(raw["sampleRate"]), "tracks": tracks}
    except (OSError, ValueError, KeyError, TypeError) as e:
        raise ValueError(f"could not read session.json in {session_dir!r}: {e}")


def run_bounce(session_dir: str, mix: dict, stop: threading.Event, emit,
               now=None, block_frames: int = BLOCK_FRAMES) -> dict:
    """
    Render `mix` for the session. Returns {"status": "done"|"cancelled",
    "outDir": …}. Raises ValueError for a bad session or mix (nothing is left
    on disk).
    """
    manifest = _load_manifest(session_dir)
    compiled = mix_engine.compile_mix(mix, manifest["tracks"])
    targets = bounce_targets(compiled)
    out_dir = _unique_dir(os.path.join(session_dir, BOUNCES_DIR), utc_stamp(now or datetime.now(timezone.utc)))

    handles = _open_stems(session_dir, manifest)
    writers, partials = [], []
    try:
        total = max((h.frames for h in handles), default=0)
        files = [{"busId": mix_engine.MAIN_BUS_ID if idx == mix_engine.MAIN_BUS_ID else compiled["buses"][idx]["id"],
                  "name": "Main" if idx == mix_engine.MAIN_BUS_ID else compiled["buses"][idx]["name"],
                  "path": os.path.join(out_dir, fname)} for idx, fname in targets]
        emit({"type": "start", "outDir": out_dir, "totalFrames": total, "files": files})
        if compiled["hasInserts"]:
            emit(INSERTS_WARNING)

        os.makedirs(out_dir)
        for f in files:
            partial = f["path"] + PARTIAL_SUFFIX
            partials.append(partial)
            writers.append(sf.SoundFile(partial, "w", samplerate=manifest["sampleRate"], channels=2,
                                        subtype=SUBTYPE, format="WAV"))

        done_frames, last_fraction = 0, -1.0
        while done_frames < total:
            if stop.is_set():
                break
            blocks = [h.read(block_frames, dtype="float32", always_2d=True) for h in handles]
            n, main, buses, _directs = mix_engine.render_buses(compiled, blocks)
            if n == 0:
                break
            for (idx, _fname), w in zip(targets, writers):
                signal_ = main if idx == mix_engine.MAIN_BUS_ID else buses[idx]
                w.write(np.clip(signal_, -1.0, 1.0))
            done_frames += n
            fraction = done_frames / total
            if fraction - last_fraction >= PROGRESS_STEP or done_frames >= total:
                last_fraction = fraction
                emit({"type": "progress", "frames": done_frames, "totalFrames": total, "fraction": fraction})

        for w in writers:
            w.close()
        if stop.is_set():
            _discard(partials, out_dir)
            emit({"type": "cancelled"})
            return {"status": "cancelled", "outDir": out_dir}
        for f, partial in zip(files, partials):
            os.replace(partial, f["path"])
        emit({"type": "done", "outDir": out_dir, "files": files})
        return {"status": "done", "outDir": out_dir}
    except Exception:
        for w in writers:
            if not w.closed:
                w.close()
        _discard(partials, out_dir)
        raise
    finally:
        for h in handles:
            h.close()


def _discard(partials: list, out_dir: str) -> None:
    for p in partials:
        try:
            os.remove(p)
        except OSError:
            pass
    try:
        os.rmdir(out_dir)
    except OSError:
        pass


def _emit(evt: dict) -> None:
    print(json.dumps(evt), flush=True)


def main(argv: list) -> int:
    stop = threading.Event()
    install_stop_handlers(stop)
    positional, mix_arg, i = [], "", 0
    while i < len(argv):
        if argv[i] == "--mix" and i + 1 < len(argv):
            mix_arg = argv[i + 1]; i += 2
        else:
            positional.append(argv[i]); i += 1
    if not positional:
        _emit({"error": "usage: bounce.py <session_dir> [--mix PATH]"})
        return 1
    session_dir = positional[0]
    try:
        mix_path = mix_arg or os.path.join(session_dir, MIX_FILENAME)
        if mix_arg or os.path.isfile(mix_path):
            mix = mix_engine.load_mix_file(mix_path)
        else:
            mix = mix_engine.default_mix(_load_manifest(session_dir)["tracks"])
        run_bounce(session_dir, mix, stop, _emit)
    except ValueError as e:
        _emit({"error": f"{e} — check the session folder and re-save the mix, then bounce again."})
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
