#!/usr/bin/env python3
"""
Unit + integration tests for playback.py.

Run: python3 packages/audio-engine/scripts/test_playback.py
Requires numpy (+ soundfile for the manifest/integration cases). `sounddevice`
is stubbed so the pure helpers run on hosts without PortAudio (e.g. CI);
playback.py imports it at module load.
"""

import io
import os
import sys
import time
import json
import types
import shutil
import signal
import contextlib
import tempfile
import subprocess
import threading
import unittest
import importlib.util

# Stub sounddevice before importing playback.py — the output backend isn't
# needed (and PortAudio may be absent) for the pure helpers under test.
if "sounddevice" not in sys.modules:
    sys.modules["sounddevice"] = types.ModuleType("sounddevice")

import numpy as np

try:
    import soundfile as sf
    HAVE_SOUNDFILE = True
except ImportError:
    HAVE_SOUNDFILE = False

_HERE = os.path.dirname(__file__)
_spec = importlib.util.spec_from_file_location("playback", os.path.join(_HERE, "playback.py"))
playback = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(playback)


def _tracks(*kinds):
    """Minimal track dicts (label/kind/file) for routing tests."""
    return [{"label": f"T{i}", "kind": k, "file": f"{i:02d}.wav"} for i, k in enumerate(kinds)]


class ParseRouteSpec(unittest.TestCase):
    def test_mono_and_stereo_mix(self):
        tracks = _tracks("mono", "mono", "stereo")
        routes = playback.parse_route_spec("0:0,1:1,2:2-3", tracks)
        self.assertEqual(routes, [[0], [1], [2, 3]])

    def test_order_independent(self):
        tracks = _tracks("mono", "stereo")
        routes = playback.parse_route_spec("1:2-3,0:0", tracks)
        self.assertEqual(routes, [[0], [2, 3]])

    def test_mono_to_pair_raises(self):
        with self.assertRaises(ValueError):
            playback.parse_route_spec("0:0-1", _tracks("mono"))

    def test_stereo_to_single_raises(self):
        with self.assertRaises(ValueError):
            playback.parse_route_spec("0:0", _tracks("stereo"))

    def test_missing_track_raises(self):
        with self.assertRaises(ValueError):
            playback.parse_route_spec("0:0", _tracks("mono", "mono"))

    def test_duplicate_track_raises(self):
        with self.assertRaises(ValueError):
            playback.parse_route_spec("0:0,0:1", _tracks("mono", "mono"))

    def test_out_of_range_track_raises(self):
        with self.assertRaises(ValueError):
            playback.parse_route_spec("0:0,2:1", _tracks("mono", "mono"))

    def test_negative_channel_raises(self):
        with self.assertRaises(ValueError):
            playback.parse_route_spec("0:-1", _tracks("mono"))

    def test_malformed_entry_raises(self):
        with self.assertRaises(ValueError):
            playback.parse_route_spec("00", _tracks("mono"))

    def test_malformed_stereo_token_raises(self):
        with self.assertRaises(ValueError):
            playback.parse_route_spec("0:1-2-3", _tracks("stereo"))

    def test_empty_spec_raises(self):
        with self.assertRaises(ValueError):
            playback.parse_route_spec("", _tracks("mono"))


class RouteUpdateFromLine(unittest.TestCase):
    """The NDJSON stdin command -> route map helper (#759). Same spec grammar
    as --route, wrapped in a {"type":"set-routes","spec":...} envelope; any
    malformed/unknown command raises ValueError so the listener can reject it
    and keep the previous routes."""

    def test_valid_mixed_spec(self):
        routes = playback.route_update_from_line(
            '{"type":"set-routes","spec":"0:0,1:2-3"}', _tracks("mono", "stereo"))
        self.assertEqual(routes, [[0], [2, 3]])

    def test_unknown_type_raises(self):
        with self.assertRaises(ValueError):
            playback.route_update_from_line('{"type":"nope","spec":"0:0"}', _tracks("mono"))

    def test_non_json_raises(self):
        with self.assertRaises(ValueError):
            playback.route_update_from_line("not json", _tracks("mono"))

    def test_valid_json_non_object_raises(self):
        with self.assertRaises(ValueError):
            playback.route_update_from_line("[1, 2]", _tracks("mono"))

    def test_non_string_spec_raises(self):
        with self.assertRaises(ValueError):
            playback.route_update_from_line('{"type":"set-routes","spec":42}', _tracks("mono"))

    def test_absent_spec_raises(self):
        with self.assertRaises(ValueError):
            playback.route_update_from_line('{"type":"set-routes"}', _tracks("mono"))

    def test_empty_line_raises(self):
        with self.assertRaises(ValueError):
            playback.route_update_from_line("", _tracks("mono"))
        with self.assertRaises(ValueError):
            playback.route_update_from_line("   ", _tracks("mono"))

    def test_arity_mismatch_spec_raises(self):
        with self.assertRaises(ValueError):
            playback.route_update_from_line(
                '{"type":"set-routes","spec":"0:0-1"}', _tracks("mono"))


class RequiredChannelsAndMode(unittest.TestCase):
    def test_required_is_max_index_plus_one(self):
        self.assertEqual(playback.required_output_channels([[0], [2, 3]]), 4)
        self.assertEqual(playback.required_output_channels([[0], [1]]), 2)
        self.assertEqual(playback.required_output_channels([[5]]), 6)

    def test_discrete_when_device_big_enough(self):
        active, reason = playback.decide_mixdown(4, 8, False)
        self.assertFalse(active)
        self.assertEqual(reason, "")

    def test_fold_when_device_too_small(self):
        active, reason = playback.decide_mixdown(6, 2, False)
        self.assertTrue(active)
        self.assertIn("6", reason)
        self.assertIn("2", reason)

    def test_fold_when_forced(self):
        active, reason = playback.decide_mixdown(2, 8, True)
        self.assertTrue(active)
        self.assertIn("forced", reason)


class MixBlock(unittest.TestCase):
    def _block(self, value, frames=64, ch=1):
        return np.full((frames, ch), value, dtype=np.float32)

    def test_discrete_routing_isolates_channels(self):
        # Kick (mono) → ch0, OH (stereo) → ch2-3, on a 4-channel output.
        kick = self._block(0.5, ch=1)
        oh = np.stack([np.full(64, 0.3, np.float32), np.full(64, 0.7, np.float32)], axis=1)
        out = playback.mix_block([kick, oh], [[0], [2, 3]], 4, master=False, gain=1.0)
        self.assertEqual(out.shape, (64, 4))
        np.testing.assert_allclose(out[:, 0], 0.5, atol=1e-6)   # Kick only on ch0
        np.testing.assert_allclose(out[:, 1], 0.0, atol=1e-6)   # nothing on ch1
        np.testing.assert_allclose(out[:, 2], 0.3, atol=1e-6)   # OH L on ch2
        np.testing.assert_allclose(out[:, 3], 0.7, atol=1e-6)   # OH R on ch3

    def test_stereo_stays_stereo_on_two_channel_device(self):
        oh = np.stack([np.full(32, 0.4, np.float32), np.full(32, -0.6, np.float32)], axis=1)
        out = playback.mix_block([oh], [[0, 1]], 2, master=False, gain=1.0)
        np.testing.assert_allclose(out[:, 0], 0.4, atol=1e-6)   # L → 0, not summed to mono
        np.testing.assert_allclose(out[:, 1], -0.6, atol=1e-6)  # R → 1

    def test_master_folds_mono_to_both_and_stereo_lr(self):
        mono = self._block(0.2, ch=1)
        stereo = np.stack([np.full(64, 0.1, np.float32), np.full(64, 0.3, np.float32)], axis=1)
        gain = 1.0
        out = playback.mix_block([mono, stereo], [[0], [0, 1]], 2, master=True, gain=gain)
        self.assertEqual(out.shape, (64, 2))
        np.testing.assert_allclose(out[:, 0], 0.2 + 0.1, atol=1e-6)  # mono + stereoL
        np.testing.assert_allclose(out[:, 1], 0.2 + 0.3, atol=1e-6)  # mono + stereoR

    def test_master_gain_prevents_clipping_with_hot_tracks(self):
        # Eight full-scale mono tracks folded to stereo: without headroom the sum
        # would be 8.0; the track-count gain keeps the peak under full scale.
        n = 8
        blocks = [self._block(1.0, ch=1) for _ in range(n)]
        routes = [[0] for _ in range(n)]
        gain = playback.master_gain(n)
        out = playback.mix_block(blocks, routes, 2, master=True, gain=gain)
        peak = float(np.max(np.abs(out)))
        self.assertLessEqual(peak, playback.TARGET_PEAK + 1e-6)
        self.assertLess(peak, 1.0)
        # No sample ever leaves full scale.
        self.assertLessEqual(float(np.max(np.abs(out))), 1.0)

    def test_output_is_hard_clipped_to_unit(self):
        # Two full-scale monos summed onto the same discrete channel would reach
        # 2.0; the safety clip caps it at 1.0.
        a = self._block(1.0, ch=1)
        b = self._block(1.0, ch=1)
        out = playback.mix_block([a, b], [[0], [0]], 1, master=False, gain=1.0)
        self.assertLessEqual(float(np.max(np.abs(out))), 1.0)

    def test_ended_track_contributes_nothing(self):
        # A 0-length block (track already finished) must not break the mix.
        live = self._block(0.5, frames=64, ch=1)
        dead = np.zeros((0, 1), dtype=np.float32)
        out = playback.mix_block([live, dead], [[0], [1]], 2, master=False, gain=1.0)
        self.assertEqual(out.shape, (64, 2))
        np.testing.assert_allclose(out[:, 0], 0.5, atol=1e-6)
        np.testing.assert_allclose(out[:, 1], 0.0, atol=1e-6)


class MasterGain(unittest.TestCase):
    def test_scales_by_track_count_to_target(self):
        self.assertAlmostEqual(playback.master_gain(1), playback.TARGET_PEAK)
        self.assertAlmostEqual(playback.master_gain(4), playback.TARGET_PEAK / 4)

    def test_never_divides_by_zero(self):
        self.assertAlmostEqual(playback.master_gain(0), playback.TARGET_PEAK)


class TrackLevel(unittest.TestCase):
    def test_full_scale_flags_clipping(self):
        block = np.ones((128, 1), dtype=np.float32)
        lvl = playback.track_level("Kick", block)
        self.assertEqual(lvl["label"], "Kick")
        self.assertTrue(lvl["clipping"])
        self.assertAlmostEqual(lvl["peak"], 0.0, delta=0.1)  # 0 dBFS

    def test_half_scale_levels(self):
        block = np.full((128, 1), 0.5, dtype=np.float32)
        lvl = playback.track_level("OH", block)
        self.assertFalse(lvl["clipping"])
        self.assertAlmostEqual(lvl["peak"], -6.0, delta=0.5)
        self.assertAlmostEqual(lvl["rms"], -6.0, delta=0.5)  # constant ⇒ rms == peak

    def test_empty_block_is_silent(self):
        lvl = playback.track_level("X", np.zeros((0, 1), dtype=np.float32))
        self.assertFalse(lvl["clipping"])


class StartOffsetHelpers(unittest.TestCase):
    """Pure seek/elapsed math for --start-at (#733)."""

    def test_compute_start_frame_zero_plays_from_start(self):
        self.assertEqual(playback.compute_start_frame(48000, 480000, 0.0), 0)

    def test_compute_start_frame_maps_seconds_to_frames(self):
        # 5.0s @ 48k on a 10s (480000-frame) session → halfway.
        self.assertEqual(playback.compute_start_frame(48000, 480000, 5.0), 240000)

    def test_compute_start_frame_clamps_negative_to_zero(self):
        self.assertEqual(playback.compute_start_frame(48000, 480000, -3.0), 0)

    def test_compute_start_frame_rounds_fractional_seconds(self):
        # 0.5s → exactly 24000 frames; a hair over rounds up to the next frame.
        self.assertEqual(playback.compute_start_frame(48000, 480000, 0.5), 24000)
        self.assertEqual(playback.compute_start_frame(48000, 480000, 0.50003), 24001)

    def test_compute_start_frame_clamps_past_end_to_total_frames(self):
        self.assertEqual(playback.compute_start_frame(48000, 480000, 10.0), 480000)
        self.assertEqual(playback.compute_start_frame(48000, 480000, 15.0), 480000)

    def test_compute_start_frame_empty_session_returns_zero(self):
        self.assertEqual(playback.compute_start_frame(48000, 0, 5.0), 0)

    def test_session_elapsed_normal_tick(self):
        self.assertAlmostEqual(
            playback.session_elapsed(5.0, 48000, 48000, 10.0), 6.0, delta=1e-9
        )

    def test_session_elapsed_zero_offset_matches_legacy_formula(self):
        self.assertAlmostEqual(
            playback.session_elapsed(0.0, 48000, 48000, 10.0), 48000 / 48000, delta=1e-9
        )

    def test_session_elapsed_clamps_at_duration(self):
        # offset + played/sr overshoots the 10s session → capped at 10.0.
        self.assertAlmostEqual(
            playback.session_elapsed(9.0, 96000, 48000, 10.0), 10.0, delta=1e-9
        )

    def test_session_elapsed_zero_sample_rate_uses_offset_only(self):
        self.assertAlmostEqual(
            playback.session_elapsed(5.0, 48000, 0, 10.0), 5.0, delta=1e-9
        )


class StopHandlers(unittest.TestCase):
    """install_stop_handlers and flush_and_exit (#1340): both have their side
    effects injected (`register`/`exit_fn`) so the SIGTERM/SIGINT wiring and
    the shutdown path are unit-testable without signalling or killing the test
    process."""

    def test_registers_both_signals(self):
        registered = []
        playback.install_stop_handlers(lambda: None, register=lambda sig, handler: registered.append((sig, handler)))
        self.assertEqual({sig for sig, _handler in registered}, {signal.SIGTERM, signal.SIGINT})

    def test_handler_invokes_on_stop(self):
        calls = []
        registered = []
        playback.install_stop_handlers(lambda: calls.append(1), register=lambda sig, handler: registered.append((sig, handler)))
        _sig, handler = next(r for r in registered if r[0] == signal.SIGTERM)
        handler(signal.SIGTERM, None)
        self.assertEqual(calls, [1])

    def test_flush_and_exit_uses_injected_exit_fn(self):
        calls = []
        with contextlib.redirect_stdout(io.StringIO()):
            playback.flush_and_exit(3, exit_fn=calls.append)
        self.assertEqual(calls, [3])

    def test_flush_and_exit_survives_a_broken_stream(self):
        class _BrokenStream:
            def flush(self):
                raise ValueError("I/O operation on closed file")

        calls = []
        old_stdout = sys.stdout
        sys.stdout = _BrokenStream()
        try:
            playback.flush_and_exit(3, exit_fn=calls.append)
        finally:
            sys.stdout = old_stdout
        self.assertEqual(calls, [3])


@unittest.skipUnless(HAVE_SOUNDFILE, "soundfile not installed")
class LoadManifest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def _write_manifest(self, obj):
        with open(os.path.join(self.dir, "session.json"), "w") as f:
            json.dump(obj, f)

    def test_reads_42_shape(self):
        self._write_manifest({
            "name": "set", "createdAt": "2026-07-04T00:00:00.000Z", "sampleRate": 48000,
            "tracks": [
                {"id": "t1", "label": "Kick", "kind": "mono", "sourceChannels": [0],
                 "file": "01-kick.wav", "frames": 100},
                {"id": "t2", "label": "OH", "kind": "stereo", "sourceChannels": [4, 5],
                 "file": "05-oh.wav", "frames": 100},
            ],
        })
        m = playback.load_manifest(self.dir)
        self.assertEqual(m["sampleRate"], 48000)
        self.assertEqual([t["kind"] for t in m["tracks"]], ["mono", "stereo"])
        self.assertEqual([t["label"] for t in m["tracks"]], ["Kick", "OH"])
        self.assertEqual(m["tracks"][1]["file"], "05-oh.wav")

    def test_missing_manifest_raises(self):
        with self.assertRaises(ValueError):
            playback.load_manifest(self.dir)

    def test_missing_sample_rate_raises(self):
        self._write_manifest({"tracks": [{"label": "K", "kind": "mono", "file": "k.wav"}]})
        with self.assertRaises(ValueError):
            playback.load_manifest(self.dir)

    def test_empty_tracks_raises(self):
        self._write_manifest({"sampleRate": 48000, "tracks": []})
        with self.assertRaises(ValueError):
            playback.load_manifest(self.dir)

    def test_unknown_kind_raises(self):
        self._write_manifest({"sampleRate": 48000,
                              "tracks": [{"label": "K", "kind": "quad", "file": "k.wav"}]})
        with self.assertRaises(ValueError):
            playback.load_manifest(self.dir)

    def test_keeps_track_ids_for_mix_matching(self):
        self._write_manifest({"sampleRate": 48000, "tracks": [
            {"id": "kick", "label": "K", "kind": "mono", "file": "k.wav"},
            {"label": "S", "kind": "mono", "file": "s.wav"},
        ]})
        m = playback.load_manifest(self.dir)
        # A pre-#42 manifest without ids gets stream.py's t<N> convention.
        self.assertEqual([t["id"] for t in m["tracks"]], ["kick", "t2"])

    def test_resolve_mix_path_prefers_the_flag(self):
        self.assertEqual(playback.resolve_mix_path(self.dir, "/x/mix.json"), "/x/mix.json")

    def test_resolve_mix_path_defaults_to_the_session_mix(self):
        self.assertIsNone(playback.resolve_mix_path(self.dir, ""))
        with open(os.path.join(self.dir, "mix.json"), "w") as f:
            f.write("{}")
        self.assertEqual(playback.resolve_mix_path(self.dir, ""), os.path.join(self.dir, "mix.json"))


class CommandFromLine(unittest.TestCase):
    def test_set_mix_returns_the_mix_object(self):
        cmd = playback.command_from_line('{"type":"set-mix","mix":{"version":1}}')
        self.assertEqual(cmd, {"type": "set-mix", "mix": {"version": 1}})

    def test_set_mix_without_an_object_raises(self):
        with self.assertRaises(ValueError):
            playback.command_from_line('{"type":"set-mix","mix":[]}')

    def test_set_routes_passes_through(self):
        self.assertEqual(playback.command_from_line('{"type":"set-routes","spec":"0:0"}')["type"], "set-routes")

    def test_unknown_type_raises(self):
        with self.assertRaises(ValueError):
            playback.command_from_line('{"type":"nope"}')


def _make_session(session_dir, sample_rate=48000, frames=4096, ramp_kick=False):
    """A two-track session on disk: mono Kick (const 0.5, or a 0→1 ramp when
    `ramp_kick` is set so position is encoded in the sample value) + stereo OH
    (L 0.3 / R 0.7), matching the routing integration assertions."""
    os.makedirs(session_dir, exist_ok=True)
    if ramp_kick:
        kick = np.linspace(0.0, 1.0, frames, dtype=np.float32).reshape((frames, 1))
    else:
        kick = np.full((frames, 1), 0.5, dtype=np.float32)
    oh = np.zeros((frames, 2), dtype=np.float32)
    oh[:, 0] = 0.3
    oh[:, 1] = 0.7
    sf.write(os.path.join(session_dir, "01-kick.wav"), kick, sample_rate, subtype="PCM_24")
    sf.write(os.path.join(session_dir, "02-oh.wav"), oh, sample_rate, subtype="PCM_24")
    manifest = {
        "name": "set", "createdAt": "2026-07-04T00:00:00.000Z", "sampleRate": sample_rate,
        "tracks": [
            {"id": "t1", "label": "Kick", "kind": "mono", "sourceChannels": [0],
             "file": "01-kick.wav", "frames": frames},
            {"id": "t2", "label": "OH", "kind": "stereo", "sourceChannels": [2, 3],
             "file": "02-oh.wav", "frames": frames},
        ],
    }
    with open(os.path.join(session_dir, "session.json"), "w") as f:
        json.dump(manifest, f)


class _LineReader:
    """
    Background drain of one subprocess pipe.

    Every integration test needs two things from the same pipe: a readiness gate
    that blocks until the child reaches a known state, and the full text
    afterwards. A single blocking read cannot do both, and an undrained pipe can
    fill — so a daemon thread accumulates every line and the test queries the
    accumulated list. This replaces the fixed time.sleep() gates that made the
    suite fail whenever a cold import made 0.3s too short (#1340), mirroring the
    poll-until-ready discipline test_stream.py already uses.
    """

    def __init__(self, stream):
        self._stream = stream
        self._lines = []
        self._lock = threading.Lock()
        self._thread = threading.Thread(target=self._run, daemon=True)
        self._thread.start()

    def _run(self):
        try:
            for raw in self._stream:
                with self._lock:
                    self._lines.append(raw.decode(errors="replace"))
        except (ValueError, OSError):
            return

    def lines(self):
        with self._lock:
            return list(self._lines)

    def text(self):
        return "".join(self.lines())

    def events(self):
        out = []
        for line in self.lines():
            try:
                out.append(json.loads(line))
            except ValueError:
                continue
        return out

    def wait_for(self, pred, timeout: float = 10.0) -> dict:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            for ev in self.events():
                if pred(ev):
                    return ev
            time.sleep(0.02)
        raise AssertionError(f"timed out waiting for event; saw:\n{self.text()[:2000]}")

    def wait_for_text(self, needle: str, timeout: float = 10.0) -> str:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            text = self.text()
            if needle in text:
                return text
            time.sleep(0.02)
        raise AssertionError(f"timed out waiting for {needle!r}; saw:\n{self.text()[:2000]}")

    def join(self, timeout=5.0):
        self._thread.join(timeout)


# A PortAudio-free sounddevice whose OutputStream pulls the callback from a
# background thread and captures every frame it writes, so a real playback.py
# subprocess can be driven and its routed output inspected.
_FAKE_SOUNDDEVICE = '''
"""PortAudio-free sounddevice stub for playback.py integration tests."""
import os, threading, time
import numpy as np

CAPTURE_PATH = os.environ["PLAYBACK_CAPTURE"]
DEVICE_CHANNELS = int(os.environ.get("FAKE_DEVICE_CHANNELS", "8"))
QUERY_DELAY = float(os.environ.get("FAKE_QUERY_DELAY", "0"))
QUERY_MARKER = os.environ.get("FAKE_QUERY_MARKER", "")

_INFO = {"name": "Fake Output", "max_input_channels": 0,
         "max_output_channels": DEVICE_CHANNELS, "default_samplerate": 48000}


def query_devices(index=None):
    if QUERY_DELAY:
        if QUERY_MARKER:
            with open(QUERY_MARKER, "w") as f:
                f.write("1")
        time.sleep(QUERY_DELAY)
    return _INFO if index is not None else [_INFO]


class CallbackStop(Exception):
    pass


class CallbackAbort(Exception):
    pass


class _Default:
    device = [0, 0]


default = _Default()


class OutputStream:
    def __init__(self, device, channels, samplerate, dtype, blocksize,
                 callback, finished_callback=None):
        self.channels = channels
        self.blocksize = blocksize
        self.callback = callback
        self.finished_callback = finished_callback
        self._stop = threading.Event()
        self._thread = None
        self._captured = []

    def __enter__(self):
        def run():
            while not self._stop.is_set():
                out = np.zeros((self.blocksize, self.channels), dtype="float32")
                try:
                    self.callback(out, self.blocksize, None, None)
                except CallbackStop:
                    self._captured.append(out.copy())
                    break
                except CallbackAbort:
                    break
                self._captured.append(out.copy())
                time.sleep(0.01)
            if self._captured:
                np.save(CAPTURE_PATH, np.concatenate(self._captured, axis=0))
            else:
                np.save(CAPTURE_PATH, np.zeros((0, self.channels), dtype="float32"))
            if self.finished_callback is not None:
                self.finished_callback()
        self._thread = threading.Thread(target=run, daemon=True)
        self._thread.start()
        return self

    def __exit__(self, *a):
        self._stop.set()
        self._thread.join(timeout=2)
        return False
'''


@unittest.skipUnless(HAVE_SOUNDFILE, "soundfile not installed")
class PlaybackIntegration(unittest.TestCase):
    """End-to-end: a real playback.py subprocess (fed by a fake sounddevice)
    routes each track to its output channel, emits the JSON envelope, and folds
    to stereo master when the device is too small."""

    def _run(self, args, device_channels=8, timeout=15, frames=4096, ramp_kick=False):
        work = tempfile.mkdtemp()
        session_dir = os.path.join(work, "session")
        _make_session(session_dir, frames=frames, ramp_kick=ramp_kick)
        fake_dir = os.path.join(work, "fake")
        os.makedirs(fake_dir)
        with open(os.path.join(fake_dir, "sounddevice.py"), "w") as f:
            f.write(_FAKE_SOUNDDEVICE)
        capture = os.path.join(work, "capture.npy")
        env = dict(os.environ)
        env["PYTHONPATH"] = fake_dir + os.pathsep + env.get("PYTHONPATH", "")
        env["PLAYBACK_CAPTURE"] = capture
        env["FAKE_DEVICE_CHANNELS"] = str(device_channels)
        proc = subprocess.run(
            [sys.executable, os.path.join(_HERE, "playback.py"), session_dir, *args],
            # No command channel in these cases: DEVNULL gives the #759 stdin
            # listener an immediate EOF instead of parking it on whatever stdin
            # the harness inherited, which made shutdown environment-dependent.
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env, timeout=timeout,
        )
        lines = [json.loads(l) for l in proc.stdout.decode().splitlines() if l.strip()]
        captured = np.load(capture) if os.path.exists(capture) else None
        shutil.rmtree(work, ignore_errors=True)
        return proc, lines, captured

    def test_discrete_routing_places_tracks_on_channels(self):
        proc, lines, out = self._run(
            ["--device", "0", "--route", "0:0,1:2-3", "--interval", "0.02"],
            device_channels=8,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr.decode())
        types_seen = [l.get("type") for l in lines]
        self.assertIn("mixdown", types_seen)
        self.assertIn("ended", types_seen)
        mix = next(l for l in lines if l.get("type") == "mixdown")
        self.assertFalse(mix["active"])
        self.assertEqual(mix["requiredChannels"], 4)
        # The discrete stream opens at the device's FULL channel count (#759)
        # so every in-device re-route stays addressable without reopening it.
        self.assertEqual(out.shape[1], 8)
        # Kick only on ch0; OH L on ch2, R on ch3; ch1 silent.
        self.assertGreater(out.shape[0], 0)
        self.assertAlmostEqual(float(np.max(out[:, 0])), 0.5, delta=0.01)
        self.assertAlmostEqual(float(np.max(np.abs(out[:, 1]))), 0.0, delta=0.01)
        self.assertAlmostEqual(float(np.max(out[:, 2])), 0.3, delta=0.01)
        self.assertAlmostEqual(float(np.max(out[:, 3])), 0.7, delta=0.01)

    def test_progress_and_level_emitted(self):
        _proc, lines, _out = self._run(
            ["--device", "0", "--route", "0:0,1:2-3", "--interval", "0.02"],
        )
        progress = [l for l in lines if l.get("type") == "progress"]
        level = [l for l in lines if l.get("type") == "level"]
        self.assertTrue(progress)
        self.assertTrue(level)
        self.assertEqual({t["label"] for t in level[0]["tracks"]}, {"Kick", "OH"})
        self.assertGreater(progress[-1]["duration"], 0)

    def test_folds_to_stereo_master_when_device_too_small(self):
        proc, lines, out = self._run(
            ["--device", "0", "--route", "0:0,1:2-3", "--interval", "0.02"],
            device_channels=2,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr.decode())
        mix = next(l for l in lines if l.get("type") == "mixdown")
        self.assertTrue(mix["active"])
        self.assertEqual(mix["outputChannels"], 2)
        self.assertEqual(out.shape[1], 2)
        # Never exceeds full scale.
        self.assertLessEqual(float(np.max(np.abs(out))), 1.0)

    def test_master_flag_forces_fold_on_large_device(self):
        _proc, lines, out = self._run(
            ["--device", "0", "--route", "0:0,1:2-3", "--master", "--interval", "0.02"],
            device_channels=8,
        )
        mix = next(l for l in lines if l.get("type") == "mixdown")
        self.assertTrue(mix["active"])
        self.assertIn("forced", mix["reason"])
        self.assertEqual(out.shape[1], 2)

    def test_bad_route_errors_cleanly(self):
        proc, lines, _out = self._run(["--device", "0", "--route", "0:0"])  # OH unrouted
        self.assertEqual(proc.returncode, 1)
        self.assertTrue(any("error" in l for l in lines))

    def test_start_at_offsets_audio_and_elapsed(self):
        # A 10s session with a ramp kick: --start-at 5 must begin audio at the
        # ramp's midpoint (frame 240000 ≈ 0.5), not 0:00, and report elapsed
        # from 5.0 from the first tick through ~10.0 at the end.
        interval = 0.02
        proc, lines, out = self._run(
            ["--device", "0", "--route", "0:0,1:2-3", "--interval", str(interval),
             "--start-at", "5"],
            frames=480000, ramp_kick=True,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr.decode())
        types_seen = [l.get("type") for l in lines]
        self.assertIn("ended", types_seen)
        progress = [l for l in lines if l.get("type") == "progress"]
        self.assertTrue(progress)
        # First tick already reflects the offset (never 0:00).
        self.assertGreaterEqual(progress[0]["elapsed"], 5.0)
        self.assertLessEqual(progress[0]["elapsed"], 5.0 + interval + 0.1)
        # Last tick lands on the full-session duration.
        self.assertAlmostEqual(progress[-1]["elapsed"], 10.0, delta=0.1)
        self.assertGreater(out.shape[0], 0)
        # The fake device may capture a leading under-run silence block before
        # the first real block and zero-pads the final short block — restrict
        # the assertions to the real audio span (first..last nonzero sample).
        nz = np.flatnonzero(np.abs(out[:, 0]) > 0)
        first_nz = int(nz[0])
        last_nz = int(nz[-1])
        # Audio starts at the ramp midpoint (0.5), not 0:00.
        self.assertAlmostEqual(float(out[first_nz, 0]), 0.5, delta=0.01)
        # Every real kick sample is at/after the midpoint — the ramp never
        # regresses, so any pre-offset (0:00-era) sample would violate this.
        self.assertGreaterEqual(float(np.min(out[first_nz:last_nz + 1, 0])), 0.5 - 0.01)

    def test_start_at_full_play_control_starts_at_zero(self):
        # The same ramp session with no --start-at must begin at 0:00 (sample 0).
        _proc, lines, out = self._run(
            ["--device", "0", "--route", "0:0,1:2-3", "--interval", "0.02"],
            frames=480000, ramp_kick=True,
        )
        self.assertGreater(out.shape[0], 0)
        first_nz = int(np.argmax(np.abs(out[:, 0]) > 0))
        self.assertAlmostEqual(float(out[first_nz, 0]), 0.0, delta=0.01)

    def test_start_at_near_end_ends_promptly(self):
        # 9.999s into a 10s session leaves ~48 frames: playback ends quickly
        # with a natural `ended` and almost no captured output.
        proc, lines, out = self._run(
            ["--device", "0", "--route", "0:0,1:2-3", "--interval", "0.02",
             "--start-at", "9.999"],
            frames=480000, ramp_kick=True,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr.decode())
        types_seen = [l.get("type") for l in lines]
        self.assertIn("ended", types_seen)
        self.assertNotIn("error", types_seen)
        # A full 10s play-back captures ~469 blocks; a 48-frame tail is 1 real
        # block (plus at most a leading under-run silence block).
        self.assertLess(out.shape[0], 1024 * 10)

    def test_start_at_beyond_duration_ends_cleanly(self):
        # An offset past the session end must not crash: playback starts at EOF,
        # drains nothing, and emits a natural `ended`.
        proc, lines, _out = self._run(
            ["--device", "0", "--route", "0:0,1:2-3", "--interval", "0.02",
             "--start-at", "15"],
            frames=480000,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr.decode())
        types_seen = [l.get("type") for l in lines]
        self.assertIn("ended", types_seen)
        self.assertNotIn("error", types_seen)

    def test_negative_start_at_clamps_to_zero(self):
        # A negative --start-at must clamp to 0:00 at the CLI boundary, not
        # just inside compute_start_frame — elapsed must never go negative
        # and audio must start at sample 0, same as no --start-at at all.
        proc, lines, out = self._run(
            ["--device", "0", "--route", "0:0,1:2-3", "--interval", "0.02",
             "--start-at", "-3"],
            frames=480000, ramp_kick=True,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr.decode())
        progress = [l for l in lines if l.get("type") == "progress"]
        self.assertTrue(progress)
        self.assertGreaterEqual(progress[0]["elapsed"], 0.0)
        self.assertLessEqual(progress[0]["elapsed"], 0.02 + 0.1)
        self.assertGreater(out.shape[0], 0)
        first_nz = int(np.argmax(np.abs(out[:, 0]) > 0))
        self.assertAlmostEqual(float(out[first_nz, 0]), 0.0, delta=0.01)

    def test_exits_zero_with_stdin_pipe_held_open(self):
        """A child whose stdin pipe stays open for its whole life must still exit
        0 at the natural end of playback — the app always spawns playback.py with
        stdin piped (#759), and a daemon listener parked in that read used to be
        able to wedge interpreter shutdown (#1340)."""
        work = tempfile.mkdtemp()
        session_dir = os.path.join(work, "session")
        _make_session(session_dir, frames=4096)
        fake_dir = os.path.join(work, "fake")
        os.makedirs(fake_dir)
        with open(os.path.join(fake_dir, "sounddevice.py"), "w") as f:
            f.write(_FAKE_SOUNDDEVICE)
        env = dict(os.environ)
        env["PYTHONPATH"] = fake_dir + os.pathsep + env.get("PYTHONPATH", "")
        env["PLAYBACK_CAPTURE"] = os.path.join(work, "capture.npy")
        env["FAKE_DEVICE_CHANNELS"] = "8"
        proc = subprocess.Popen(
            [sys.executable, os.path.join(_HERE, "playback.py"), session_dir,
             "--device", "0", "--route", "0:0,1:2-3", "--interval", "0.02"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env,
        )
        # Never write to and never close stdin — the exact shape the app uses
        # in production (#759) — to prove the daemon listener parked on it
        # cannot wedge interpreter shutdown.
        reader = _LineReader(proc.stdout)
        try:
            self.assertEqual(proc.wait(timeout=15), 0)
            reader.wait_for(lambda e: e.get("type") == "ended")
        finally:
            for stream in (proc.stdin, proc.stdout, proc.stderr):
                if stream is not None:
                    stream.close()
            if proc.poll() is None:
                proc.kill()
            shutil.rmtree(work, ignore_errors=True)


@unittest.skipUnless(HAVE_SOUNDFILE, "soundfile not installed")
class SigtermFinalizes(unittest.TestCase):
    """A running playback.py must exit cleanly (no orphaned stream) on SIGTERM."""

    def test_sigterm_exits_clean(self):
        work = tempfile.mkdtemp()
        session_dir = os.path.join(work, "session")
        # A long session (fake stream drains ~1 block/10ms) so the process is
        # still playing when we signal it.
        _make_session(session_dir, frames=48000 * 10)
        fake_dir = os.path.join(work, "fake")
        os.makedirs(fake_dir)
        with open(os.path.join(fake_dir, "sounddevice.py"), "w") as f:
            f.write(_FAKE_SOUNDDEVICE)
        env = dict(os.environ)
        env["PYTHONPATH"] = fake_dir + os.pathsep + env.get("PYTHONPATH", "")
        env["PLAYBACK_CAPTURE"] = os.path.join(work, "capture.npy")
        env["FAKE_DEVICE_CHANNELS"] = "8"
        proc = subprocess.Popen(
            [sys.executable, os.path.join(_HERE, "playback.py"), session_dir,
             "--device", "0", "--route", "0:0,1:2-3", "--interval", "0.05"],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env,
        )
        reader = _LineReader(proc.stdout)
        try:
            # A `progress` event is emitted only from inside the stream loop,
            # i.e. strictly after the stop handlers are installed — a real
            # happens-before, not a sleep.
            reader.wait_for(lambda e: e.get("type") == "progress")
            self.assertIsNone(proc.poll(), "process exited before SIGTERM")
            proc.send_signal(signal.SIGTERM)
            self.assertEqual(proc.wait(timeout=5), 0)
            # A SIGTERM stop must NOT emit the natural-end marker.
            reader.join()
            self.assertNotIn('"type": "ended"', reader.text())
        finally:
            proc.stdout.close()
            proc.stderr.close()
            if proc.poll() is None:
                proc.kill()
            shutil.rmtree(work, ignore_errors=True)

    def test_sigterm_during_startup_exits_zero(self):
        """A SIGTERM that lands before the output stream exists — while the
        fake device query is still running — must exit 0, not -15. Before
        #1340 the signal handlers were installed inside _run_output_stream,
        deep after the manifest load, stem opens and device query, so a
        SIGTERM in that window fell through to the default disposition."""
        work = tempfile.mkdtemp()
        session_dir = os.path.join(work, "session")
        # The delay (not the session length) holds the child in the pre-stream
        # startup window, so a short session is enough here.
        _make_session(session_dir, frames=4096)
        fake_dir = os.path.join(work, "fake")
        os.makedirs(fake_dir)
        with open(os.path.join(fake_dir, "sounddevice.py"), "w") as f:
            f.write(_FAKE_SOUNDDEVICE)
        marker = os.path.join(work, "queried")
        env = dict(os.environ)
        env["PYTHONPATH"] = fake_dir + os.pathsep + env.get("PYTHONPATH", "")
        env["PLAYBACK_CAPTURE"] = os.path.join(work, "capture.npy")
        env["FAKE_DEVICE_CHANNELS"] = "8"
        env["FAKE_QUERY_DELAY"] = "5"
        env["FAKE_QUERY_MARKER"] = marker
        proc = subprocess.Popen(
            [sys.executable, os.path.join(_HERE, "playback.py"), session_dir,
             "--device", "0", "--route", "0:0,1:2-3", "--interval", "0.05"],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env,
        )
        try:
            # Wait for the fake device query to start — imports are done and
            # the child is in the pre-stream startup window, the exact window
            # in which SIGTERM used to hit the default disposition and exit
            # -15.
            deadline = time.monotonic() + 15.0
            while time.monotonic() < deadline and not os.path.exists(marker):
                time.sleep(0.02)
            self.assertTrue(os.path.exists(marker), "child never reached the device query")
            proc.send_signal(signal.SIGTERM)
            self.assertEqual(proc.wait(timeout=10), 0)
        finally:
            proc.stdout.close()
            proc.stderr.close()
            if proc.poll() is None:
                proc.kill()
            shutil.rmtree(work, ignore_errors=True)


@unittest.skipUnless(HAVE_SOUNDFILE, "soundfile not installed")
class LiveStdinReroute(unittest.TestCase):
    """A running playback.py accepts NDJSON set-routes commands on stdin and
    atomically swaps the mix map between blocks (#759) — no stop/restart."""

    def _spawn(self, work):
        session_dir = os.path.join(work, "session")
        # A long session (fake stream drains ~1 block/10ms) so the process is
        # still playing when we push a re-route, and stays playing long enough
        # for both the pre-swap and post-swap phases to reach the capture.
        _make_session(session_dir, frames=48000 * 10)
        fake_dir = os.path.join(work, "fake")
        os.makedirs(fake_dir)
        with open(os.path.join(fake_dir, "sounddevice.py"), "w") as f:
            f.write(_FAKE_SOUNDDEVICE)
        env = dict(os.environ)
        env["PYTHONPATH"] = fake_dir + os.pathsep + env.get("PYTHONPATH", "")
        env["PLAYBACK_CAPTURE"] = os.path.join(work, "capture.npy")
        env["FAKE_DEVICE_CHANNELS"] = "8"
        proc = subprocess.Popen(
            [sys.executable, os.path.join(_HERE, "playback.py"), session_dir,
             "--device", "0", "--route", "0:0,1:2-3", "--interval", "0.05"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env,
        )
        out_reader = _LineReader(proc.stdout)
        err_reader = _LineReader(proc.stderr)
        return proc, env["PLAYBACK_CAPTURE"], out_reader, err_reader

    def _teardown(self, proc, work):
        for stream in (proc.stdin, proc.stdout, proc.stderr):
            if stream is not None:
                stream.close()
        if proc.poll() is None:
            proc.kill()
        shutil.rmtree(work, ignore_errors=True)

    def test_stdin_reroute_moves_kick_to_ch1_live(self):
        work = tempfile.mkdtemp()
        proc, capture, out_reader, err_reader = self._spawn(work)
        try:
            out_reader.wait_for(lambda e: e.get("type") == "progress")
            self.assertIsNone(proc.poll(), "process exited before re-route")
            # Push the full routing spec over stdin: Kick mono → ch1, OH → ch2-3.
            mark = out_reader.wait_for(lambda e: e.get("type") == "progress")["elapsed"]
            proc.stdin.write(b'{"type":"set-routes","spec":"0:1,1:2-3"}\n')
            proc.stdin.flush()
            # A re-route only reaches blocks the producer has not mixed yet; up
            # to QUEUE_BLOCKS already-mixed blocks stay on the old map. Gate on
            # the *audio position* advancing past that backlog rather than
            # guessing a wall-clock sleep.
            drain = (playback.QUEUE_BLOCKS + 4) * playback.BLOCKSIZE / 48000.0
            out_reader.wait_for(
                lambda e: e.get("type") == "progress" and e["elapsed"] >= mark + drain,
                timeout=15.0,
            )
            proc.send_signal(signal.SIGTERM)
            self.assertEqual(proc.wait(timeout=5), 0)
            self.assertNotIn('"type": "ended"', out_reader.text())
            captured = np.load(capture)
            # Kick reached ch0 (pre-swap phase) AND ch1 (post-swap phase), while
            # OH never left ch2-3 — the re-route hit the live mix graph.
            self.assertAlmostEqual(float(np.max(captured[:, 0])), 0.5, delta=0.01)
            self.assertAlmostEqual(float(np.max(captured[:, 1])), 0.5, delta=0.01)
            self.assertAlmostEqual(float(np.max(captured[:, 2])), 0.3, delta=0.01)
            self.assertAlmostEqual(float(np.max(captured[:, 3])), 0.7, delta=0.01)
        finally:
            self._teardown(proc, work)

    def test_garbage_stdin_line_is_ignored(self):
        work = tempfile.mkdtemp()
        proc, capture, out_reader, err_reader = self._spawn(work)
        try:
            out_reader.wait_for(lambda e: e.get("type") == "progress")
            proc.stdin.write(b"this is not json\n")
            proc.stdin.flush()
            err_reader.wait_for_text("route update rejected", timeout=5.0)
            self.assertIsNone(proc.poll(), "process died on a bad command")
            proc.send_signal(signal.SIGTERM)
            self.assertEqual(proc.wait(timeout=5), 0)
            self.assertIn("route update rejected", err_reader.text())
            captured = np.load(capture)
            # No swap happened: Kick stayed on ch0, ch1 stayed silent.
            self.assertAlmostEqual(float(np.max(captured[:, 0])), 0.5, delta=0.01)
            self.assertAlmostEqual(float(np.max(np.abs(captured[:, 1]))), 0.0, delta=0.01)
        finally:
            self._teardown(proc, work)


def _mix_json(strips, buses=(), **main):
    m = {"gainDb": 0, "mute": False, "output": [0, 1], "inserts": []}
    m.update(main)
    return {"version": 1, "tracks": list(strips), "buses": list(buses), "main": m}


def _mix_strip(track_id, **kw):
    s = {"trackId": track_id, "gainDb": 0, "pan": 0, "mute": False, "solo": False,
         "destination": "main", "sends": [], "inserts": [], "directOut": None}
    s.update(kw)
    return s


# Kick hard left on main, OH (stereo) on a group out to device 4-5.
_GROUPED_MIX = _mix_json(
    [_mix_strip("t1", pan=-1), _mix_strip("t2", destination="g")],
    [{"id": "g", "name": "Drums", "kind": "group", "gainDb": 0, "mute": False,
      "output": [4, 5], "inserts": [], "print": False}],
)


@unittest.skipUnless(HAVE_SOUNDFILE, "soundfile not installed")
class MixPlayback(unittest.TestCase):
    """playback.py rendering a SessionMix (ADR-0173) instead of a route map."""

    def _run(self, args, mix=None, mix_in_session=None, device_channels=8):
        work = tempfile.mkdtemp()
        session_dir = os.path.join(work, "session")
        _make_session(session_dir, frames=4096)
        if mix_in_session is not None:
            with open(os.path.join(session_dir, "mix.json"), "w") as f:
                json.dump(mix_in_session, f)
        if mix is not None:
            mix_path = os.path.join(work, "custom-mix.json")
            with open(mix_path, "w") as f:
                json.dump(mix, f)
            args = [*args, "--mix", mix_path]
        fake_dir = os.path.join(work, "fake")
        os.makedirs(fake_dir)
        with open(os.path.join(fake_dir, "sounddevice.py"), "w") as f:
            f.write(_FAKE_SOUNDDEVICE)
        capture = os.path.join(work, "capture.npy")
        env = dict(os.environ)
        env["PYTHONPATH"] = fake_dir + os.pathsep + env.get("PYTHONPATH", "")
        env["PLAYBACK_CAPTURE"] = capture
        env["FAKE_DEVICE_CHANNELS"] = str(device_channels)
        proc = subprocess.run(
            [sys.executable, os.path.join(_HERE, "playback.py"), session_dir, "--device", "0",
             "--interval", "0.02", *args],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env, timeout=15,
        )
        lines = [json.loads(l) for l in proc.stdout.decode().splitlines() if l.strip()]
        captured = np.load(capture) if os.path.exists(capture) else None
        shutil.rmtree(work, ignore_errors=True)
        return proc, lines, captured

    def test_mix_flag_renders_main_and_group_outputs(self):
        proc, lines, out = self._run([], mix=_GROUPED_MIX)
        self.assertEqual(proc.returncode, 0, proc.stderr.decode())
        mixdown = next(l for l in lines if l.get("type") == "mixdown")
        self.assertFalse(mixdown["active"])
        self.assertEqual(mixdown["requiredChannels"], 6)
        self.assertAlmostEqual(float(np.max(out[:, 0])), 0.5, delta=0.01)  # Kick hard left
        self.assertAlmostEqual(float(np.max(np.abs(out[:, 1]))), 0.0, delta=0.01)
        # OH (stereo, centred: -3 dB per side) via the group.
        self.assertAlmostEqual(float(np.max(out[:, 4])), 0.3 * np.sqrt(0.5), delta=0.01)
        self.assertAlmostEqual(float(np.max(out[:, 5])), 0.7 * np.sqrt(0.5), delta=0.01)

    def test_session_mix_json_is_the_default_over_a_route(self):
        proc, _lines, out = self._run(["--route", "0:0,1:2-3"], mix_in_session=_GROUPED_MIX)
        self.assertEqual(proc.returncode, 0, proc.stderr.decode())
        self.assertAlmostEqual(float(np.max(np.abs(out[:, 2]))), 0.0, delta=0.01)
        self.assertAlmostEqual(float(np.max(out[:, 4])), 0.3 * np.sqrt(0.5), delta=0.01)

    def test_level_events_carry_bus_levels(self):
        _proc, lines, _out = self._run([], mix=_GROUPED_MIX)
        level = [l for l in lines if l.get("type") == "level"]
        self.assertTrue(level)
        self.assertEqual([b["id"] for b in level[-1]["buses"]], ["main", "g"])
        self.assertEqual({t["label"] for t in level[-1]["tracks"]}, {"Kick", "OH"})

    def test_folds_the_mix_to_stereo_when_the_device_is_too_small(self):
        proc, lines, out = self._run([], mix=_GROUPED_MIX, device_channels=2)
        self.assertEqual(proc.returncode, 0, proc.stderr.decode())
        mixdown = next(l for l in lines if l.get("type") == "mixdown")
        self.assertTrue(mixdown["active"])
        self.assertEqual(out.shape[1], 2)
        # The group returns to main: OH lands on 0-1 alongside the Kick.
        self.assertAlmostEqual(float(np.max(out[:, 1])), 0.7 * np.sqrt(0.5), delta=0.01)

    def test_inserts_warn_once_and_still_play(self):
        ins = [{"kind": "au", "componentId": "aufx:dcmp:appl", "name": "Comp", "bypass": False}]
        mix = _mix_json([_mix_strip("t1", inserts=ins), _mix_strip("t2", inserts=ins)])
        proc, lines, _out = self._run([], mix=mix)
        self.assertEqual(proc.returncode, 0, proc.stderr.decode())
        warnings = [l for l in lines if l.get("type") == "warning"]
        self.assertEqual(len(warnings), 1)
        self.assertEqual(warnings[0]["code"], "inserts-need-native-engine")

    def test_invalid_mix_errors_cleanly(self):
        proc, lines, _out = self._run([], mix={"version": 1, "tracks": [], "buses": [], "main": {}})
        self.assertEqual(proc.returncode, 1)
        self.assertTrue(any("error" in l for l in lines))


@unittest.skipUnless(HAVE_SOUNDFILE, "soundfile not installed")
class LiveStdinSetMix(unittest.TestCase):
    """A running mix playback swaps the whole SessionMix between blocks."""

    def test_set_mix_moves_the_kick_live(self):
        work = tempfile.mkdtemp()
        session_dir = os.path.join(work, "session")
        _make_session(session_dir, frames=48000 * 10)
        with open(os.path.join(session_dir, "mix.json"), "w") as f:
            json.dump(_mix_json([_mix_strip("t1", pan=-1), _mix_strip("t2", mute=True)]), f)
        fake_dir = os.path.join(work, "fake")
        os.makedirs(fake_dir)
        with open(os.path.join(fake_dir, "sounddevice.py"), "w") as f:
            f.write(_FAKE_SOUNDDEVICE)
        env = dict(os.environ)
        env["PYTHONPATH"] = fake_dir + os.pathsep + env.get("PYTHONPATH", "")
        env["PLAYBACK_CAPTURE"] = os.path.join(work, "capture.npy")
        env["FAKE_DEVICE_CHANNELS"] = "8"
        proc = subprocess.Popen(
            [sys.executable, os.path.join(_HERE, "playback.py"), session_dir, "--device", "0", "--interval", "0.05"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env,
        )
        out_reader = _LineReader(proc.stdout)
        err_reader = _LineReader(proc.stderr)
        try:
            mark = out_reader.wait_for(lambda e: e.get("type") == "progress")["elapsed"]
            # Centre pan: a mono direct out is the equal-power sum, so the
            # centred Kick arrives on ch6 at unity.
            moved = _mix_json([_mix_strip("t1", directOut=[6]), _mix_strip("t2", mute=True)], mute=True)
            proc.stdin.write((json.dumps({"type": "set-mix", "mix": moved}) + "\n").encode())
            proc.stdin.write(b'{"type":"set-mix","mix":{"version":9}}\n')
            proc.stdin.flush()
            err_reader.wait_for_text("mix update rejected", timeout=5.0)
            drain = (playback.QUEUE_BLOCKS + 4) * playback.BLOCKSIZE / 48000.0
            out_reader.wait_for(
                lambda e: e.get("type") == "progress" and e["elapsed"] >= mark + drain, timeout=15.0)
            proc.send_signal(signal.SIGTERM)
            self.assertEqual(proc.wait(timeout=5), 0)
            captured = np.load(env["PLAYBACK_CAPTURE"])
            # Before the swap the Kick played on main L; after it, main is muted
            # and the Kick's direct out carries it on ch6. The bad second mix
            # was rejected and left the good one in place.
            self.assertAlmostEqual(float(np.max(captured[:, 0])), 0.5, delta=0.01)
            self.assertAlmostEqual(float(np.max(captured[:, 6])), 0.5, delta=0.01)
            self.assertAlmostEqual(float(np.abs(captured[-1, 0])), 0.0, delta=0.01)
        finally:
            for stream in (proc.stdin, proc.stdout, proc.stderr):
                stream.close()
            if proc.poll() is None:
                proc.kill()
            shutil.rmtree(work, ignore_errors=True)


# ─── Loop, solo and dry analysis (ADR-0176) ─────────────────────────────────

class LoopCommands(unittest.TestCase):
    def test_set_loop_and_clear_loop_and_set_solo_parse(self):
        self.assertEqual(
            playback.command_from_line('{"type":"set-loop","startSecs":0,"endSecs":4}')["endSecs"], 4)
        self.assertEqual(playback.command_from_line('{"type":"clear-loop"}'), {"type": "clear-loop"})
        self.assertEqual(playback.command_from_line('{"type":"set-solo","tracks":[0,2]}')["tracks"], [0, 2])

    def test_bad_loops_raise(self):
        for body in ('"startSecs":1', '"startSecs":"0","endSecs":5', '"startSecs":true,"endSecs":9',
                     '"startSecs":NaN,"endSecs":9', '"startSecs":0,"endSecs":Infinity',
                     '"startSecs":0,"endSecs":1' + "0" * 400, '"startSecs":-1,"endSecs":5',
                     '"startSecs":9,"endSecs":4', '"startSecs":0,"endSecs":3.99',
                     '"startSecs":0,"endSecs":30.01'):
            with self.subTest(body=body[:40]), self.assertRaises(ValueError):
                playback.command_from_line('{"type":"set-loop",' + body + "}")

    def test_bad_solos_raise(self):
        for tracks in ("null", '"0"', "[true]", "[1.5]", "[-1]"):
            with self.subTest(tracks=tracks), self.assertRaises(ValueError):
                playback.command_from_line('{"type":"set-solo","tracks":' + tracks + "}")

    def test_length_limits_are_inclusive_despite_float_error(self):
        self.assertEqual(playback.check_loop_bounds(0.1, 4.1), (0.1, 4.1))
        self.assertEqual(playback.check_loop_bounds(0, 30), (0.0, 30.0))

    def test_loop_from_args(self):
        self.assertIsNone(playback.loop_from_args("", ""))
        self.assertEqual(playback.loop_from_args("1", "5.5"), (1.0, 5.5))
        for pair in (("1", ""), ("", "5"), ("x", "5"), ("0", "2")):
            with self.subTest(pair=pair), self.assertRaises(ValueError):
                playback.loop_from_args(*pair)

    def test_resolve_loop_maps_to_frames_and_rejects_past_the_end(self):
        loop = playback.resolve_loop((1.0, 5.0), 8000, 40000)
        self.assertEqual((loop.start_frame, loop.end_frame), (8000, 40000))
        with self.assertRaises(ValueError):
            playback.resolve_loop((2.0, 6.0), 8000, 40000)

    def test_parse_solo_spec(self):
        self.assertEqual(playback.parse_solo_spec("", 3), frozenset())
        self.assertEqual(playback.parse_solo_spec("0, 2", 3), {0, 2})
        for spec in ("3", "-1", "a", "0,,1"):
            with self.subTest(spec=spec), self.assertRaises(ValueError):
                playback.parse_solo_spec(spec, 3)

    def test_apply_solo_zeroes_inactive_tracks_and_keeps_lengths(self):
        blocks = [np.ones((8, 1), np.float32), np.ones((5, 2), np.float32)]
        self.assertIs(playback.apply_solo(blocks, frozenset()), blocks)
        out = playback.apply_solo(blocks, frozenset({0}))
        self.assertTrue(np.all(out[0] == 1))
        self.assertEqual(out[1].shape, (5, 2))
        self.assertTrue(np.all(out[1] == 0))
        self.assertTrue(np.all(blocks[1] == 1))  # the source block is not modified


class _ArrayStem:
    """The slice of sf.SoundFile that StemReader uses, over an array."""

    def __init__(self, data):
        self._data = np.asarray(data, dtype=np.float32).reshape(len(data), -1)
        self.frames, self.channels = self._data.shape
        self._pos = 0

    def seek(self, frame):
        if frame > self.frames:
            raise RuntimeError("seek past the end")
        self._pos = frame

    def read(self, n, dtype, always_2d):
        out = self._data[self._pos:self._pos + n].copy()
        self._pos += out.shape[0]
        return out


class StemReaderLoop(unittest.TestCase):
    SR = 1000                      # 10 ms fade = 10 frames; 4 s loop = 4000 frames
    N = 1024

    def _read(self, reader, loop, blocks):
        out, jumps, base = [], [], 0
        for _ in range(blocks):
            got, js = reader.read(self.N, loop)
            jumps += [(base + off, wrapped) for off, wrapped in js]
            base += got[0].shape[0]
            out.append(got)
        return [np.concatenate([b[i] for b in out])[:, 0] for i in range(len(out[0]))], jumps

    def test_wraps_on_the_exact_frame_and_every_block_stays_full(self):
        ramp = np.arange(6000) / 6000.0
        reader = playback.StemReader([_ArrayStem(ramp)], 1000, self.SR)
        loop = playback.resolve_loop((1.0, 5.0), self.SR, 6000)
        (out,), jumps = self._read(reader, loop, 12)
        self.assertEqual(out.shape[0], 12 * self.N)
        self.assertEqual(jumps, [(4000, True), (8000, True), (12000, True)])
        want = ramp[1000 + (np.arange(out.shape[0]) % 4000)].astype(np.float32)
        clear = (np.arange(out.shape[0]) < 4000) | (np.arange(out.shape[0]) % 4000 >= 10)
        np.testing.assert_allclose(out[clear], want[clear], atol=1e-6)

    def test_seam_is_a_linear_crossfade(self):
        # 0.8 before and just past the loop end, 0.2 at the loop start.
        data = np.full(6000, 0.2)
        data[3000:] = 0.8
        reader = playback.StemReader([_ArrayStem(data)], 1000, self.SR)
        (out,), _ = self._read(reader, playback.resolve_loop((1.0, 5.0), self.SR, 6000), 5)
        np.testing.assert_allclose(out[3999:4010], np.linspace(0.8, 0.2, 11), atol=1e-6)

    def test_seam_at_the_end_of_the_file_does_not_step(self):
        data = np.full(5000, 0.2)
        data[3000:] = 0.8
        reader = playback.StemReader([_ArrayStem(data)], 1000, self.SR)
        (out,), _ = self._read(reader, playback.resolve_loop((1.0, 5.0), self.SR, 5000), 5)
        self.assertLess(float(np.max(np.abs(np.diff(out[3990:4020])))), 0.07)

    def test_fade_longer_than_a_block_continues_into_the_next(self):
        sr, n = 192000, 1024       # 10 ms = 1920 frames
        data = np.full(5 * sr, 0.2)
        data[4 * sr - 5000:] = 0.8
        reader = playback.StemReader([_ArrayStem(data)], 4 * sr - n, sr)
        loop = playback.resolve_loop((0.0, 4.0), sr, 5 * sr)
        out = np.concatenate([reader.read(n, loop)[0][0] for _ in range(4)])[:, 0]
        np.testing.assert_allclose(out[n - 1:n + 1920], np.linspace(0.8, 0.2, 1921), atol=1e-5)

    def test_short_stem_is_padded_and_rejoins_at_the_loop_start(self):
        long, short = np.full(6000, 0.5), np.full(2000, 0.25)
        reader = playback.StemReader([_ArrayStem(long), _ArrayStem(short)], 1000, self.SR)
        (_, out), _ = self._read(reader, playback.resolve_loop((1.0, 5.0), self.SR, 6000), 6)
        self.assertTrue(np.all(out[1000:4000] == 0))
        np.testing.assert_allclose(out[4010:5000], 0.25, atol=1e-6)

    def test_loop_that_starts_after_a_short_stem_ends(self):
        long, short = np.full(9000, 0.5), np.full(500, 0.25)
        reader = playback.StemReader([_ArrayStem(long), _ArrayStem(short)], 0, self.SR)
        loop = playback.resolve_loop((4.0, 8.0), self.SR, 9000)
        (a, b), jumps = self._read(reader, loop, 5)
        self.assertEqual(jumps, [(0, False), (4000, True)])   # the jump in is not a pass
        self.assertEqual(float(np.abs(b[10:]).max()), 0.0)     # silent once faded out

    def test_clearing_the_loop_plays_on_to_the_end(self):
        reader = playback.StemReader([_ArrayStem(np.arange(6000) / 6000.0)], 1000, self.SR)
        reader.read(self.N, playback.resolve_loop((1.0, 5.0), self.SR, 6000))
        rest = []
        while True:
            (b,), jumps = reader.read(self.N, None)
            self.assertEqual(jumps, [])
            if b.shape[0] == 0:
                break
            rest.append(b)
        self.assertEqual(sum(b.shape[0] for b in rest), 5000 - self.N)


class AudibleTimelineTest(unittest.TestCase):
    def test_marks_take_effect_only_once_audible(self):
        tl = playback.AudibleTimeline(1.0)
        tl.mark(4000, 1.0, {"pass": 1})
        self.assertEqual(tl.advance(3999), (0, 1.0, []))
        self.assertEqual(tl.advance(4000), (4000, 1.0, [{"pass": 1}]))
        self.assertEqual(tl.advance(4100), (4000, 1.0, []))

    def test_one_tick_reports_every_wrap_it_missed(self):
        tl = playback.AudibleTimeline(0.0)
        tl.mark(10, 0.0, {"pass": 1})
        tl.mark(15, 2.0, None)     # a jump that is not a pass
        tl.mark(20, 0.0, {"pass": 2})
        self.assertEqual(tl.advance(25), (20, 0.0, [{"pass": 1}, {"pass": 2}]))


class DryAnalysis(unittest.TestCase):
    SR = 48000

    def _tone(self, frames, ch=1):
        t = np.arange(frames) / self.SR
        return np.repeat((0.5 * np.sin(2 * np.pi * 1000 * t))[:, None], ch, axis=1).astype(np.float32)

    def test_curve_matches_the_live_analyzer(self):
        # The dry curve is only useful next to the room curve, so it has to be
        # stream.py's own numbers, not merely the same shape.
        spec = importlib.util.spec_from_file_location("stream_for_parity", os.path.join(_HERE, "stream.py"))
        stream = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(stream)
        rng = np.random.default_rng(1)
        for frames in (9600, 9999, 4096, 1025, 40):
            with self.subTest(frames=frames):
                block = rng.normal(0, 0.1, (frames, 2)).astype(np.float32)
                want = stream.analyze_signal(block.astype(np.float64).mean(axis=1), self.SR)["curve"]
                got = playback.dry_curve(block, self.SR)
                self.assertEqual(len(got), 48)
                np.testing.assert_allclose(got, want, atol=1e-9)

    def test_too_little_audio_has_no_curve(self):
        self.assertIsNone(playback.dry_curve(np.zeros((8, 1), np.float32), self.SR))

    def test_levels_follow_the_audible_frame_and_skip_silent_tracks(self):
        tracks = _tracks("mono", "mono")
        h = playback.AudibleHistory(tracks, self.SR)
        quiet, loud = self._tone(1024) * 0.01, self._tone(1024)
        h.add(0, [quiet, quiet], [True, False], 0)
        h.add(1024, [loud, loud], [True, False], 0)
        self.assertNotIn("curve", h.levels(0)[0])            # nothing audible yet
        first, second = h.levels(1024)                       # the queued loud block is not heard yet
        self.assertLess(first["peak"], -40)
        self.assertEqual(len(first["curve"]), 48)
        self.assertNotIn("curve", second)
        self.assertGreater(h.levels(2048)[0]["peak"], -7)

    def test_a_newly_soloed_track_curve_ignores_its_silence_before_the_solo(self):
        h = playback.AudibleHistory(_tracks("mono"), self.SR)
        tone = self._tone(4096)
        h.add(0, [np.zeros_like(tone)], [False], 0)
        h.add(4096, [tone], [True], 0)
        self.assertEqual(h.levels(8192)[0]["curve"], playback.dry_curve(tone, self.SR))

    def test_history_is_bounded_by_the_window(self):
        h = playback.AudibleHistory(_tracks("mono"), self.SR)
        for i in range(200):
            h.add(i * 1024, [self._tone(1024)], [True], i * 1024)
        self.assertLess(len(h), 15)

    def test_audible_flags_combine_solo_and_mix_mutes(self):
        self.assertEqual(playback.audible_flags(3, frozenset(), None), [True] * 3)
        self.assertEqual(playback.audible_flags(3, frozenset({1}), None), [False, True, False])
        tracks = [{"id": f"t{i}", "label": "x", "kind": "mono", "file": "x"} for i in range(1, 4)]
        mix = playback.mix_engine.compile_mix(
            _mix_json([_mix_strip("t1", mute=True), _mix_strip("t2"), _mix_strip("t3")]), tracks)
        self.assertEqual(playback.audible_flags(3, frozenset({0, 1}), mix), [False, True, False])


@unittest.skipUnless(HAVE_SOUNDFILE, "soundfile not installed")
class LoopSoloPlayback(unittest.TestCase):
    """The real playback.py process on a 3-track synthetic session. At 16 kHz
    the fake device drains a 4 s pass in under a second."""

    SR = 16000
    SECS = 6
    VALUES = (0.2, 0.4, 0.6)

    def setUp(self):
        self.work = tempfile.mkdtemp()
        self.session = os.path.join(self.work, "session")
        os.makedirs(self.session)
        tracks = []
        for i, v in enumerate(self.VALUES):
            name = f"{i:02d}.wav"
            data = np.full(self.SR * self.SECS, v, np.float32)
            if i == 0:                                       # position-coded, never zero
                data = np.linspace(0.1, 0.7, data.size, dtype=np.float32)
            sf.write(os.path.join(self.session, name), data, self.SR, subtype="PCM_24")
            tracks.append({"id": f"t{i + 1}", "label": f"T{i}", "kind": "mono", "file": name})
        with open(os.path.join(self.session, "session.json"), "w") as f:
            json.dump({"sampleRate": self.SR, "tracks": tracks}, f)
        fake = os.path.join(self.work, "fake")
        os.makedirs(fake)
        with open(os.path.join(fake, "sounddevice.py"), "w") as f:
            f.write(_FAKE_SOUNDDEVICE)
        self.capture = os.path.join(self.work, "capture.npy")
        self.env = dict(os.environ, PYTHONPATH=fake, PLAYBACK_CAPTURE=self.capture, FAKE_DEVICE_CHANNELS="4")
        self.proc = None

    def tearDown(self):
        if self.proc is not None:
            if self.proc.poll() is None:
                self.proc.kill()
                self.proc.wait()
            for stream in (self.proc.stdin, self.proc.stdout, self.proc.stderr):
                stream.close()
        shutil.rmtree(self.work, ignore_errors=True)

    def _start(self, *args, route=True):
        base = ["--route", "0:0,1:1,2:2"] if route else []
        self.proc = subprocess.Popen(
            [sys.executable, os.path.join(_HERE, "playback.py"), self.session, "--device", "0",
             "--interval", "0.02", *base, *args],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=self.env)
        self.out, self.err = _LineReader(self.proc.stdout), _LineReader(self.proc.stderr)

    def _send(self, cmd):
        self.proc.stdin.write((json.dumps(cmd) + "\n").encode())
        self.proc.stdin.flush()

    def _stop(self):
        self.proc.send_signal(signal.SIGTERM)
        self.assertEqual(self.proc.wait(timeout=5), 0)
        self.out.join()
        cap = np.load(self.capture)
        # Drop whole blocks of silence: the fake device's under-runs.
        blocks = [cap[i:i + 1024] for i in range(0, len(cap), 1024)]
        return np.concatenate([b for b in blocks if np.any(b)])

    def _wait_pass(self, n):
        return self.out.wait_for(lambda e: e.get("type") == "loop-pass" and e["pass"] >= n, timeout=30)

    def _wait_level(self, pred):
        return self.out.wait_for(lambda e: e.get("type") == "level" and pred(e["tracks"]), timeout=15)

    def test_five_passes_with_an_event_in_the_tick_of_each_wrap(self):
        t0 = time.time()
        self._start("--loop-start", "1", "--loop-end", "5")
        self._wait_pass(5)
        out = self._stop()
        events = self.out.events()
        passes = [e for e in events if e.get("type") == "loop-pass"]
        self.assertEqual([p["pass"] for p in passes[:5]], [1, 2, 3, 4, 5])
        for p in passes:
            self.assertEqual((p["startSecs"], p["endSecs"]), (1.0, 5.0))
            self.assertTrue(t0 <= p["ts"] <= time.time())
        # elapsed wraps in exactly the ticks that carry a loop-pass.
        last, pending, wraps = None, 0, 0
        for e in events:
            if e.get("type") == "loop-pass":
                pending += 1
            elif e.get("type") == "progress":
                self.assertTrue(1.0 <= e["elapsed"] < 5.0, e)
                self.assertEqual(pending, int(last is not None and e["elapsed"] < last))
                wraps += pending
                last, pending = e["elapsed"], 0
        self.assertGreaterEqual(wraps, 5)
        self.assertNotIn("ended", [e.get("type") for e in events])
        # The audio repeats every 4 s from the loop start.
        period, fade = 4 * self.SR, self.SR // 100
        ramp = np.linspace(0.1, 0.7, self.SR * self.SECS)[self.SR:5 * self.SR]
        self.assertGreaterEqual(len(out), 5 * period)
        for k in range(5):
            np.testing.assert_allclose(out[k * period + fade:(k + 1) * period, 0], ramp[fade:], atol=1e-5)

    def test_solo_flag_silences_the_other_outputs(self):
        self._start("--solo", "1", "--loop-start", "0", "--loop-end", "4", "--analyze")
        level = self._wait_level(lambda t: "curve" in t[1])
        out = self._stop()
        np.testing.assert_allclose(out[:, 1], 0.4, atol=1e-5)
        self.assertEqual(float(np.abs(out[:, [0, 2, 3]]).max()), 0.0)
        self.assertEqual([("curve" in t) for t in level["tracks"]], [False, True, False])
        self.assertEqual(len(level["tracks"][1]["curve"]), 48)

    def test_levels_have_no_curve_without_analyze(self):
        self._start()
        self._wait_level(lambda t: t[1]["peak"] > -20)
        self._stop()
        self.assertFalse(any("curve" in t for e in self.out.events() if e.get("type") == "level"
                             for t in e["tracks"]))

    def test_set_solo_applies_live_in_mix_mode_and_empty_means_all(self):
        with open(os.path.join(self.session, "mix.json"), "w") as f:
            json.dump(_mix_json([_mix_strip("t1", mute=True), _mix_strip("t2", pan=-1),
                                 _mix_strip("t3", pan=1)]), f)
        self._start("--loop-start", "0", "--loop-end", "4", route=False)
        self._wait_level(lambda t: t[1]["peak"] > -20 and t[2]["peak"] > -20)
        self._send({"type": "set-solo", "tracks": [2]})
        self._wait_level(lambda t: t[1]["peak"] < -100 and t[2]["peak"] > -20)
        solo_at = len(self.out.events())
        self._send({"type": "set-solo", "tracks": []})
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline and not any(
                e.get("type") == "level" and e["tracks"][1]["peak"] > -20 for e in self.out.events()[solo_at:]):
            time.sleep(0.02)
        self._wait_pass(1)
        out = self._stop()
        self.assertTrue(np.any((np.abs(out[:, 0]) < 1e-6) & (out[:, 1] > 0.5)))   # only T2 heard
        np.testing.assert_allclose(out[-1, :2], [0.4, 0.6], atol=1e-3)  # both again

    def test_live_loop_commands_and_bad_ones_change_nothing(self):
        self._start("--loop-start", "0", "--loop-end", "4")
        self._send({"type": "set-loop", "startSecs": 0, "endSecs": 2})      # too short
        self._send({"type": "set-loop", "startSecs": 1, "endSecs": 7})      # past the end
        self._send({"type": "set-solo", "tracks": [9]})
        self._send({"type": "set-solo", "tracks": "1"})                     # not a list
        self.err.wait_for_text("loop update rejected: a loop must be 4 to 30 seconds long")
        self.err.wait_for_text("loop update rejected: loop ends at 7 s")
        self.err.wait_for_text("solo update rejected: solo names track 9")
        self.err.wait_for_text("solo update rejected: set-solo requires a list")
        self.assertNotIn("route update rejected", self.err.text())
        first = self._wait_pass(1)
        self.assertEqual((first["startSecs"], first["endSecs"]), (0.0, 4.0))
        self._send({"type": "set-loop", "startSecs": 1.5, "endSecs": 5.5})
        moved = self.out.wait_for(lambda e: e.get("type") == "loop-pass" and e["endSecs"] == 5.5, timeout=15)
        self.assertEqual((moved["pass"], moved["startSecs"]), (1, 1.5))
        self._send({"type": "clear-loop"})
        self.assertEqual(self.proc.wait(timeout=15), 0)
        self.out.wait_for(lambda e: e.get("type") == "ended")

    def test_a_loop_set_after_the_last_block_was_read_is_logged(self):
        # A slower fake device: the last 20 queued blocks take about a second.
        with open(os.path.join(self.work, "fake", "sounddevice.py"), "w") as f:
            f.write(_FAKE_SOUNDDEVICE.replace("time.sleep(0.01)", "time.sleep(0.05)"))
        self._start("--start-at", "4")
        self.out.wait_for(lambda e: e.get("type") == "progress" and e["elapsed"] > 4.9)
        self._send({"type": "set-loop", "startSecs": 0, "endSecs": 4})
        self.err.wait_for_text("set-loop came too late")
        self.assertEqual(self.proc.wait(timeout=15), 0)
        self.out.wait_for(lambda e: e.get("type") == "ended")

    def test_start_at_inside_the_loop_is_kept_and_outside_moves_to_its_start(self):
        for start_at, low in (("3", 3.0), ("5.5", 1.0)):
            with self.subTest(start_at=start_at):
                self._start("--start-at", start_at, "--loop-start", "1", "--loop-end", "5")
                first = self.out.wait_for(lambda e: e.get("type") == "progress")
                self.assertTrue(low <= first["elapsed"] < low + 1.5, first)
                self._stop()
                self.err.join()
                self.assertEqual("--start-at 5.5 is outside the loop" in self.err.text(), start_at == "5.5")
                for stream in (self.proc.stdin, self.proc.stdout, self.proc.stderr):
                    stream.close()

    def test_bad_flags_error_and_exit_1(self):
        for args in (["--loop-start", "1"], ["--loop-start", "0", "--loop-end", "3"],
                     ["--loop-start", "0", "--loop-end", "31"], ["--loop-start", "2", "--loop-end", "7"],
                     ["--solo", "3"]):
            with self.subTest(args=args):
                proc = subprocess.run(
                    [sys.executable, os.path.join(_HERE, "playback.py"), self.session, "--device", "0",
                     "--route", "0:0,1:1,2:2", *args],
                    stdin=subprocess.DEVNULL, capture_output=True, env=self.env, timeout=15)
                self.assertEqual(proc.returncode, 1)
                self.assertIn("error", json.loads(proc.stdout.decode().splitlines()[0]))


if __name__ == "__main__":
    unittest.main()
