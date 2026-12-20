#!/usr/bin/env python3
"""
Unit + integration tests for bounce.py (offline SessionMix render, ADR-0173).

Run: python3 packages/audio-engine/scripts/test_bounce.py
Requires numpy + soundfile.
"""

import os
import sys
import json
import shutil
import signal
import tempfile
import threading
import subprocess
import unittest
import importlib.util
from datetime import datetime, timezone

import numpy as np

try:
    import soundfile as sf
    HAVE_SOUNDFILE = True
except ImportError:
    HAVE_SOUNDFILE = False

_HERE = os.path.dirname(__file__)
if HAVE_SOUNDFILE:
    _spec = importlib.util.spec_from_file_location("bounce", os.path.join(_HERE, "bounce.py"))
    bounce = importlib.util.module_from_spec(_spec)
    _spec.loader.exec_module(bounce)

RATE = 48000


def _strip(track_id, **kw):
    s = {"trackId": track_id, "gainDb": 0, "pan": 0, "mute": False, "solo": False,
         "destination": "main", "sends": [], "inserts": [], "directOut": None}
    s.update(kw)
    return s


def _bus(bus_id, name, kind, **kw):
    b = {"id": bus_id, "name": name, "kind": kind, "gainDb": 0, "mute": False,
         "output": "main", "inserts": [], "print": False}
    b.update(kw)
    return b


def _mix(strips, buses=()):
    return {"version": 1, "tracks": list(strips), "buses": list(buses),
            "main": {"gainDb": 0, "mute": False, "output": [0, 1], "inserts": []}}


def _make_session(session_dir, frames):
    os.makedirs(session_dir, exist_ok=True)
    sf.write(os.path.join(session_dir, "01-kick.wav"), np.full((frames, 1), 0.5, np.float32), RATE, subtype="PCM_24")
    oh = np.zeros((frames, 2), np.float32)
    oh[:, 0], oh[:, 1] = 0.3, 0.7
    sf.write(os.path.join(session_dir, "02-oh.wav"), oh, RATE, subtype="PCM_24")
    with open(os.path.join(session_dir, "session.json"), "w") as f:
        json.dump({"name": "set", "sampleRate": RATE, "tracks": [
            {"id": "t1", "label": "Kick", "kind": "mono", "file": "01-kick.wav", "frames": frames},
            {"id": "t2", "label": "OH", "kind": "stereo", "file": "02-oh.wav", "frames": frames},
        ]}, f)


# Kick hard left on main; OH on a printed "Drums" group routed to device 4-5
# (so it is NOT in main); a printed aux fed pre-fader by the Kick.
_MIX = _mix(
    [_strip("t1", pan=-1, sends=[{"busId": "verb", "levelDb": 0, "timing": "pre"}]),
     _strip("t2", destination="drums")],
    [_bus("drums", "Drums / Kit", "group", output=[4, 5], print=True),
     _bus("verb", "Verb", "aux", output=[6, 7], print=True),
     _bus("quiet", "Not printed", "aux", output=[8, 9])],
)


@unittest.skipUnless(HAVE_SOUNDFILE, "soundfile not installed")
class Helpers(unittest.TestCase):
    def test_utc_stamp(self):
        now = datetime(2026, 12, 20, 15, 30, 12, tzinfo=timezone.utc)
        self.assertEqual(bounce.utc_stamp(now), "20261220T153012Z")

    def test_safe_filename_strips_path_characters(self):
        self.assertEqual(bounce.safe_filename("Drums / Kit"), "Drums - Kit")
        self.assertEqual(bounce.safe_filename("  ..  "), "bus")
        self.assertEqual(bounce.safe_filename("a:b\\c"), "a-b-c")

    def test_targets_are_main_then_printed_buses_with_unique_names(self):
        mix = _mix([_strip("t1")], [_bus("a", "Main", "aux", print=True), _bus("b", "Main", "aux", print=True),
                                    _bus("c", "Off", "aux")])
        tracks = [{"id": "t1", "kind": "mono"}]
        compiled = bounce.mix_engine.compile_mix(mix, tracks)
        self.assertEqual(bounce.bounce_targets(compiled),
                         [("main", "main.wav"), (0, "Main-2.wav"), (1, "Main-3.wav")])


@unittest.skipUnless(HAVE_SOUNDFILE, "soundfile not installed")
class RunBounce(unittest.TestCase):
    def setUp(self):
        self.work = tempfile.mkdtemp()
        self.session = os.path.join(self.work, "session")
        self.now = datetime(2026, 12, 20, 15, 30, 12, tzinfo=timezone.utc)

    def tearDown(self):
        shutil.rmtree(self.work, ignore_errors=True)

    def _bounce(self, frames, mix=_MIX, stop_after_progress=False):
        _make_session(self.session, frames)
        events = []
        stop = threading.Event()

        def emit(evt):
            events.append(evt)
            if stop_after_progress and evt.get("type") == "progress":
                stop.set()

        result = bounce.run_bounce(self.session, mix, stop, emit, now=self.now, block_frames=4096)
        return result, events

    def test_renders_main_and_every_printed_bus(self):
        result, events = self._bounce(RATE)
        out_dir = os.path.join(self.session, "bounces", "20261220T153012Z")
        self.assertEqual(result["status"], "done")
        self.assertEqual(sorted(os.listdir(out_dir)), ["Drums - Kit.wav", "Verb.wav", "main.wav"])
        done = events[-1]
        self.assertEqual(done["type"], "done")
        self.assertEqual(done["outDir"], out_dir)
        self.assertEqual([f["busId"] for f in done["files"]], ["main", "drums", "verb"])

        main, rate = sf.read(os.path.join(out_dir, "main.wav"), always_2d=True)
        info = sf.info(os.path.join(out_dir, "main.wav"))
        self.assertEqual((rate, info.subtype, main.shape), (RATE, "PCM_24", (RATE, 2)))
        self.assertAlmostEqual(float(main[100, 0]), 0.5, delta=1e-4)   # Kick hard left
        self.assertAlmostEqual(float(main[100, 1]), 0.0, delta=1e-4)   # OH is on the group, not main
        drums, _ = sf.read(os.path.join(out_dir, "Drums - Kit.wav"), always_2d=True)
        # Centred stereo OH: -3 dB per side (ADR-0171 §4 rule 1).
        self.assertAlmostEqual(float(drums[100, 0]), 0.3 * np.sqrt(0.5), delta=1e-4)
        self.assertAlmostEqual(float(drums[100, 1]), 0.7 * np.sqrt(0.5), delta=1e-4)
        verb, _ = sf.read(os.path.join(out_dir, "Verb.wav"), always_2d=True)
        # Pre-fader send: unpanned, the mono Kick on both sides (rule 2).
        self.assertAlmostEqual(float(verb[100, 0]), 0.5, delta=1e-4)
        self.assertAlmostEqual(float(verb[100, 1]), 0.5, delta=1e-4)

    def test_progress_reaches_one(self):
        _result, events = self._bounce(RATE)
        progress = [e for e in events if e.get("type") == "progress"]
        self.assertTrue(progress)
        self.assertAlmostEqual(progress[-1]["fraction"], 1.0, places=9)
        self.assertEqual(events[0]["type"], "start")
        self.assertEqual(events[0]["totalFrames"], RATE)

    def test_cancel_removes_every_partial_file_and_reports_cancelled(self):
        result, events = self._bounce(RATE * 4, stop_after_progress=True)
        self.assertEqual(result["status"], "cancelled")
        self.assertEqual(events[-1], {"type": "cancelled"})
        self.assertNotIn("done", [e.get("type") for e in events])
        self.assertFalse(os.path.exists(os.path.join(self.session, "bounces", "20261220T153012Z")))

    def test_output_is_clipped_to_full_scale(self):
        hot = _mix([_strip("t1", gainDb=12, pan=-1), _strip("t2", mute=True)])
        self._bounce(4096, mix=hot)
        main, _ = sf.read(os.path.join(self.session, "bounces", "20261220T153012Z", "main.wav"), always_2d=True)
        self.assertLessEqual(float(np.max(np.abs(main))), 1.0)
        self.assertGreater(float(np.max(main[:, 0])), 0.99)

    def test_an_existing_stamp_folder_is_never_overwritten(self):
        os.makedirs(os.path.join(self.session, "bounces", "20261220T153012Z"))
        result, _events = self._bounce(4096)
        self.assertEqual(result["status"], "done")
        self.assertTrue(result["outDir"].endswith("20261220T153012Z-2"))

    def test_inserts_are_warned_and_skipped(self):
        ins = [{"kind": "au", "componentId": "aufx:dcmp:appl", "name": "Comp", "bypass": False}]
        mix = _mix([_strip("t1", inserts=ins), _strip("t2")])
        _result, events = self._bounce(4096, mix=mix)
        self.assertEqual([e["code"] for e in events if e.get("type") == "warning"], ["inserts-need-native-engine"])


@unittest.skipUnless(HAVE_SOUNDFILE, "soundfile not installed")
class Cli(unittest.TestCase):
    def setUp(self):
        self.work = tempfile.mkdtemp()
        self.session = os.path.join(self.work, "session")
        _make_session(self.session, 4096)

    def tearDown(self):
        shutil.rmtree(self.work, ignore_errors=True)

    def _run(self, *args):
        proc = subprocess.run([sys.executable, os.path.join(_HERE, "bounce.py"), *args],
                              stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30)
        return proc, [json.loads(l) for l in proc.stdout.decode().splitlines() if l.strip()]

    def test_defaults_to_the_session_mix_json(self):
        with open(os.path.join(self.session, "mix.json"), "w") as f:
            json.dump(_MIX, f)
        proc, events = self._run(self.session)
        self.assertEqual(proc.returncode, 0, proc.stderr.decode())
        self.assertEqual(len(events[-1]["files"]), 3)

    def test_without_any_mix_bounces_a_flat_main(self):
        proc, events = self._run(self.session)
        self.assertEqual(proc.returncode, 0, proc.stderr.decode())
        self.assertEqual([f["busId"] for f in events[-1]["files"]], ["main"])

    def test_mix_flag_and_bad_mix_error(self):
        bad = os.path.join(self.work, "bad.json")
        with open(bad, "w") as f:
            json.dump({"version": 1, "tracks": [], "buses": [], "main": {}}, f)
        proc, events = self._run(self.session, "--mix", bad)
        self.assertEqual(proc.returncode, 1)
        self.assertIn("error", events[-1])

    def test_usage_error(self):
        proc, events = self._run()
        self.assertEqual(proc.returncode, 1)
        self.assertIn("usage", events[-1]["error"])


@unittest.skipUnless(HAVE_SOUNDFILE, "soundfile not installed")
class StopHandlers(unittest.TestCase):
    def test_sigterm_and_sigint_set_the_stop_event(self):
        registered = {}
        stop = threading.Event()
        bounce.install_stop_handlers(stop, register=lambda sig, fn: registered.__setitem__(sig, fn))
        self.assertEqual(set(registered), {signal.SIGTERM, signal.SIGINT})
        registered[signal.SIGTERM](signal.SIGTERM, None)
        self.assertTrue(stop.is_set())


if __name__ == "__main__":
    unittest.main()
