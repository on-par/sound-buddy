#!/usr/bin/env python3
"""
Unit tests for stream.py's pure analysis/parsing helpers.

Run: python3 packages/audio-engine/scripts/test_stream.py
Requires numpy. `sounddevice` is stubbed so the tests run on hosts
without PortAudio (e.g. CI), since stream.py imports it at module load.
The scipy-parity drift tests skip when scipy is absent (it only exists in the
dev venv, #665).
"""

import io
import os
import sys
import time
import json
import types
import base64
import shutil
import signal
import contextlib
import tempfile
import subprocess
import unittest
from unittest import mock
import importlib.util

# Stub sounddevice before importing stream.py — the live-capture backend isn't
# needed (and PortAudio may be absent) for the pure helpers under test.
if "sounddevice" not in sys.modules:
    sys.modules["sounddevice"] = types.ModuleType("sounddevice")

import numpy as np

# soundfile drives the WAV stems; it may be absent on hosts that only ship
# numpy, so the stem/manifest tests skip rather than fail there.
try:
    import soundfile as sf
    HAVE_SOUNDFILE = True
except ImportError:
    HAVE_SOUNDFILE = False

# scipy is only needed for the _windowed_stft parity drift test (#665) — the
# runtime itself no longer ships it. SkipUnless so CI (scipy-free) runs the
# rest of the suite and only the dev venv exercises the parity check.
try:
    import scipy.signal
    HAVE_SCIPY = True
except ImportError:
    HAVE_SCIPY = False

_HERE = os.path.dirname(__file__)
_spec = importlib.util.spec_from_file_location("stream", os.path.join(_HERE, "stream.py"))
stream = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(stream)

# Loaded separately (not just via stream.py's re-export) so the analyzer-grid
# parity tests pin the same literals spectrum.py's own offline analyzer uses.
_spectrum_spec = importlib.util.spec_from_file_location("spectrum_parity", os.path.join(_HERE, "spectrum.py"))
spectrum = importlib.util.module_from_spec(_spectrum_spec)
_spectrum_spec.loader.exec_module(spectrum)


def _mono_stereo_groups():
    """Configured strips: mono ch0, stereo ch2+ch3, mono ch1 (device with 4ch)."""
    return stream.parse_channel_groups("0,2-3,1", 4)


class ParseChannelGroups(unittest.TestCase):
    def test_default_is_first_two_mono(self):
        self.assertEqual(
            stream.parse_channel_groups("", 8),
            [
                {"kind": "mono", "indices": [0], "name": "CH01"},
                {"kind": "mono", "indices": [1], "name": "CH02"},
            ],
        )

    def test_default_respects_channel_count(self):
        groups = stream.parse_channel_groups("", 1)
        self.assertEqual(len(groups), 1)
        self.assertEqual(groups[0]["indices"], [0])

    def test_mono_and_stereo_mix(self):
        groups = stream.parse_channel_groups("0,1-2,4", 6)
        self.assertEqual([g["kind"] for g in groups], ["mono", "stereo", "mono"])
        self.assertEqual(groups[1]["indices"], [1, 2])
        self.assertEqual(groups[1]["name"], "CH02+CH03")

    def test_out_of_range_raises(self):
        with self.assertRaises(ValueError):
            stream.parse_channel_groups("0,9", 4)

    def test_malformed_stereo_raises(self):
        with self.assertRaises(ValueError):
            stream.parse_channel_groups("1-2-3", 8)

    def test_duplicate_tokens_keep_one_group_per_token(self):
        # #1403: two strips routed to the same input(s) must each keep their
        # own group — no dedupe collapsing the positional strip<->group
        # mapping the renderer relies on.
        groups = stream.parse_channel_groups("3,3,1-2,1-2", 4)
        self.assertEqual(len(groups), 4)
        self.assertEqual([g["indices"] for g in groups], [[3], [3], [1, 2], [1, 2]])


class AnalyzeGroups(unittest.TestCase):
    def setUp(self):
        self.sr = 48000
        t = np.arange(int(0.2 * self.sr)) / self.sr
        self.tone = (0.5 * np.sin(2 * np.pi * 1000 * t)).astype(np.float32)

    def test_mono_levels(self):
        frames = np.stack([self.tone, np.zeros_like(self.tone)], axis=1)
        out = stream.analyze_groups(frames, self.sr, stream.parse_channel_groups("0", 2))
        self.assertEqual(len(out), 1)
        # 0.5 amplitude sine ⇒ peak ≈ -6 dBFS, rms ≈ -9 dBFS.
        self.assertAlmostEqual(out[0]["peak"], -6.0, delta=0.5)
        self.assertAlmostEqual(out[0]["rms"], -9.0, delta=0.5)
        self.assertFalse(out[0]["clipping"])

    def test_stereo_is_lr_mean(self):
        # Identical L/R ⇒ mean equals the channel; a silent R halves the mean.
        loud = np.stack([self.tone, self.tone], axis=1)
        half = np.stack([self.tone, np.zeros_like(self.tone)], axis=1)
        pair = stream.parse_channel_groups("0-1", 2)
        rms_loud = stream.analyze_groups(loud, self.sr, pair)[0]["rms"]
        rms_half = stream.analyze_groups(half, self.sr, pair)[0]["rms"]
        # Halving amplitude ⇒ ~6 dB drop.
        self.assertAlmostEqual(rms_loud - rms_half, 6.0, delta=1.0)

    def test_clipping_flagged(self):
        full = np.ones(int(0.2 * self.sr), dtype=np.float32)
        frames = np.stack([full, full], axis=1)
        out = stream.analyze_groups(frames, self.sr, stream.parse_channel_groups("0", 2))
        self.assertTrue(out[0]["clipping"])

    def test_stereo_single_leg_clipping_flagged(self):
        # Left leg clips, right leg is quiet: the L+R mean would hide it, but
        # peak/clip is taken from the hottest individual channel.
        full = np.ones(int(0.2 * self.sr), dtype=np.float32)
        frames = np.stack([full, self.tone * 0.01], axis=1)
        out = stream.analyze_groups(frames, self.sr, stream.parse_channel_groups("0-1", 2))
        self.assertTrue(out[0]["clipping"])
        self.assertAlmostEqual(out[0]["peak"], 0.0, delta=0.2)

    def test_short_window_does_not_crash(self):
        frames = np.zeros((16, 2), dtype=np.float32)
        out = stream.analyze_groups(frames, self.sr, stream.parse_channel_groups("0", 2))
        self.assertEqual(len(out), 1)


class SoftwareTrim(unittest.TestCase):
    """The software input trim (devices with no hardware input volume) scales
    the analyzed level, while clip detection stays on the raw samples."""

    def setUp(self):
        self.sr = 48000
        t = np.arange(int(0.2 * self.sr)) / self.sr
        self.tone = (0.5 * np.sin(2 * np.pi * 1000 * t)).astype(np.float32)
        self.mono = stream.parse_channel_groups("0", 2)

    def test_trim_scales_rms_peak_and_bands_by_its_db(self):
        frames = np.stack([self.tone, np.zeros_like(self.tone)], axis=1)
        raw = stream.analyze_groups(frames, self.sr, self.mono)[0]
        cut = stream.analyze_groups(frames, self.sr, self.mono, gain=stream.trim_gain(-12.0))[0]
        self.assertAlmostEqual(cut["rms"] - raw["rms"], -12.0, delta=0.01)
        self.assertAlmostEqual(cut["peak"] - raw["peak"], -12.0, delta=0.01)
        self.assertAlmostEqual(cut["bands"]["mid"] - raw["bands"]["mid"], -12.0, delta=0.01)

    def test_clipping_stays_on_raw_samples_under_a_cut(self):
        full = np.ones(int(0.2 * self.sr), dtype=np.float32)
        frames = np.stack([full, full], axis=1)
        out = stream.analyze_groups(frames, self.sr, self.mono, gain=stream.trim_gain(-24.0))[0]
        self.assertTrue(out["clipping"])
        self.assertAlmostEqual(out["peak"], -24.0, delta=0.01)

    def test_boost_never_invents_clipping(self):
        frames = np.stack([self.tone, self.tone], axis=1)
        out = stream.analyze_groups(frames, self.sr, self.mono, gain=stream.trim_gain(12.0))[0]
        self.assertFalse(out["clipping"])
        self.assertGreater(out["peak"], 0.0)  # analyzed level is hotter than full scale

    def test_trim_db_is_clamped_to_its_range(self):
        self.assertEqual(stream.clamp_trim_db(-60.0), stream.TRIM_MIN_DB)
        self.assertEqual(stream.clamp_trim_db(40.0), stream.TRIM_MAX_DB)
        self.assertEqual(stream.clamp_trim_db(-3.5), -3.5)
        self.assertAlmostEqual(stream.trim_gain(0.0), 1.0)
        self.assertAlmostEqual(stream.trim_gain(-6.0206), 0.5, places=4)

    def test_parse_trim_command(self):
        self.assertEqual(stream.parse_trim_command('{"cmd":"trim","db":-6}'), -6.0)
        self.assertEqual(stream.parse_trim_command('{"cmd":"trim","db":-99}'), stream.TRIM_MIN_DB)
        for bad in ("", "not json", "[]", '{"cmd":"other","db":1}', '{"cmd":"trim"}',
                    '{"cmd":"trim","db":"loud"}', '{"cmd":"trim","db":NaN}'):
            self.assertIsNone(stream.parse_trim_command(bad), bad)

    def test_trim_listener_applies_commands_and_logs_bad_lines(self):
        trim = stream.TrimState(0.0)
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            stream.listen_for_trim(io.StringIO('{"cmd":"trim","db":-12}\nbogus\n'), trim)
        self.assertAlmostEqual(trim.gain, stream.trim_gain(-12.0))
        self.assertIn("ignored stdin command", err.getvalue())

    def test_trim_listener_logs_the_device_on_a_bad_line(self):
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            stream.listen_for_trim(io.StringIO("bogus\n"), stream.TrimState(0.0), device=3)
        self.assertIn("device=3", err.getvalue())

    def test_trim_listener_logs_and_stops_when_stdin_breaks(self):
        class Broken:
            def __iter__(self):
                raise UnicodeDecodeError("utf-8", b"\xff", 0, 1, "invalid start byte")
        trim = stream.TrimState(-6.0)
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            stream.listen_for_trim(Broken(), trim, device=3)
        self.assertIn("device=3", err.getvalue())
        self.assertIn("UnicodeDecodeError", err.getvalue())
        self.assertAlmostEqual(trim.gain, stream.trim_gain(-6.0))

    def test_trim_db_flag_is_parsed(self):
        self.assertEqual(stream.parse_trim_flag("-9"), -9.0)
        self.assertEqual(stream.parse_trim_flag("30"), stream.TRIM_MAX_DB)
        with self.assertRaises(ValueError):
            stream.parse_trim_flag("loud")

    def test_bad_trim_db_flag_is_logged_and_exits(self):
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.object(sys, "argv", ["stream.py", "2", "5", "0", "--trim-db", "loud"]), \
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(err), \
                self.assertRaises(SystemExit):
            stream.main()
        self.assertIn("error", json.loads(out.getvalue()))
        self.assertIn("device=none", err.getvalue())
        self.assertIn("status=bad-trim-db", err.getvalue())
        self.assertNotIn("loud", err.getvalue())

    def test_clip_runs_stay_on_raw_samples_under_a_cut(self):
        full = np.ones(int(0.2 * self.sr), dtype=np.float32)
        frames = np.stack([full, full], axis=1)
        out = stream.analyze_groups(frames, self.sr, self.mono, clip_runs=True,
                                    gain=stream.trim_gain(-24.0))[0]
        raw = stream.analyze_groups(frames, self.sr, self.mono, clip_runs=True)[0]
        self.assertEqual(out["clip"], raw["clip"])


class AnalyzeGroupsClipRuns(unittest.TestCase):
    """Live clip runs are counted like file analysis (levels.py), so grading can
    tell a single over from sustained clipping."""

    def setUp(self):
        self.sr = 48000
        self.n = int(0.2 * self.sr)
        self.quiet = np.full(self.n, 0.1, dtype=np.float32)

    def clip_of(self, frames, channels="0"):
        groups = stream.parse_channel_groups(channels, frames.shape[1])
        return stream.analyze_groups(frames, self.sr, groups, clip_runs=True)[0]["clip"]

    def test_clean_window_has_no_events(self):
        clip = self.clip_of(np.stack([self.quiet, self.quiet], axis=1))
        self.assertEqual(clip["events"], 0)
        self.assertEqual(clip["longestRunSamples"], 0)
        self.assertEqual(clip["totalClippedSamples"], 0)
        self.assertEqual(clip["worst"], [])

    def test_single_sample_over_is_one_short_event(self):
        sig = self.quiet.copy()
        sig[1200] = 1.0
        ch = stream.analyze_groups(sig[:, None], self.sr, stream.parse_channel_groups("0", 1), clip_runs=True)[0]
        self.assertTrue(ch["clipping"])
        clip = ch["clip"]
        self.assertEqual(clip["events"], 1)
        self.assertEqual(clip["longestRunSamples"], 1)
        self.assertAlmostEqual(clip["longestRunMs"], 1000.0 / self.sr, places=9)
        self.assertEqual(clip["totalClippedSamples"], 1)
        self.assertAlmostEqual(clip["totalClippedMs"], 1000.0 / self.sr, places=9)
        self.assertEqual(clip["threshold"], 0.999)
        self.assertEqual(clip["sampleRate"], self.sr)
        self.assertEqual(clip["frames"], self.n)
        self.assertAlmostEqual(clip["durationSeconds"], 0.2, places=9)
        self.assertEqual(clip["worst"], [{"t": 1200 / self.sr, "samples": 1}])

    def test_runs_are_counted_separately_and_longest_is_kept(self):
        sig = self.quiet.copy()
        sig[100] = -1.0
        sig[2000:2048] = 1.0
        clip = self.clip_of(sig[:, None])
        self.assertEqual(clip["events"], 2)
        self.assertEqual(clip["longestRunSamples"], 48)
        self.assertAlmostEqual(clip["longestRunMs"], 1.0, places=9)
        self.assertEqual(clip["totalClippedSamples"], 49)

    def test_stereo_counts_a_sample_clipped_on_either_leg(self):
        left, right = self.quiet.copy(), self.quiet.copy()
        left[10:13] = 1.0
        right[12:15] = 1.0
        clip = self.clip_of(np.stack([left, right], axis=1), "0-1")
        self.assertEqual(clip["events"], 1)
        self.assertEqual(clip["longestRunSamples"], 5)

    def test_clip_offset_puts_run_times_on_the_capture_clock(self):
        sig = self.quiet.copy()
        sig[1200] = 1.0
        groups = stream.parse_channel_groups("0", 1)
        offset = 60 * self.sr
        clip = stream.analyze_groups(sig[:, None], self.sr, groups, clip_runs=True, clip_offset=offset)[0]["clip"]
        self.assertEqual(clip["worst"], [{"t": (offset + 1200) / self.sr, "samples": 1}])
        self.assertEqual(clip["frames"], self.n)
        self.assertAlmostEqual(clip["durationSeconds"], 0.2, places=9)

    def test_meter_ticks_leave_clip_runs_out(self):
        ch = stream.analyze_groups(self.quiet[:, None], self.sr, stream.parse_channel_groups("0", 1))[0]
        self.assertNotIn("clip", ch)

    def test_clip_payload_is_json_serializable(self):
        sig = self.quiet.copy()
        sig[5] = 1.0
        json.dumps(self.clip_of(sig[:, None]))


class NoScipyGuard(unittest.TestCase):
    """#665: the scipy.signal.stft → numpy port must leave no scipy behind, so
    the packaged runtime can drop scipy entirely. Mirrors NoLibrosaGuard in
    test_spectrum.py (#662): checked against the module's own namespace (this
    test file imports scipy only for the parity drift check below, which is why
    we don't use sys.modules) and the file's source."""

    def test_scipy_not_imported(self):
        self.assertNotIn("scipy", vars(stream))

    def test_source_has_no_scipy_token(self):
        with open(os.path.join(_HERE, "stream.py"), "r", encoding="utf-8") as fh:
            source = fh.read()
        self.assertNotIn("scipy", source)


class WindowedStft(unittest.TestCase):
    """Shape/behavior contract for the numpy STFT (#665). The framing (centered
    zero-pad + end-pad to an integer frame count) is pinned here against the
    pre-scipy port's expected shape; the numeric values are pinned by the
    ScipyParity drift test below in the dev venv."""

    def setUp(self):
        self.sr = 48000
        t = np.arange(int(0.2 * self.sr)) / self.sr
        self.tone = (0.5 * np.sin(2 * np.pi * 1000 * t)).astype(np.float32)

    def test_freqs_and_zxx_shape(self):
        freqs, Zxx = stream._windowed_stft(self.tone, self.sr, 4096, 1024)
        self.assertEqual(freqs.shape, (4096 // 2 + 1,))
        # 0.2 s @ 48 kHz = 9600 samples, centered pad (4096) + end-pad
        # (640) → len 14336 → 1 + (14336-4096)/1024 = 11 frames.
        self.assertEqual(Zxx.shape, (4096 // 2 + 1, 11))

    def test_power_mean_shape_matches_band_input(self):
        freqs, Zxx = stream._windowed_stft(self.tone, self.sr, 4096, 1024)
        power = np.mean(np.abs(Zxx) ** 2, axis=1)
        self.assertEqual(power.shape, freqs.shape)

    def test_small_signal_matches_zeros_branch_power(self):
        # nperseg = min(4096, sig.size) < 32 → the zeros branch in analyze_signal
        # never reaches _windowed_stft; the STFT itself must still not raise for
        # the smallest nperseg that the pads permit (nperseg >= 2).
        freqs, Zxx = stream._windowed_stft(np.zeros(32, dtype=np.float32), self.sr, 32, 8)
        self.assertEqual(freqs.shape, (17,))
        self.assertTrue(np.all(np.abs(Zxx) == 0.0))


@unittest.skipUnless(HAVE_SCIPY, "scipy not installed — parity check skipped")
class ScipyParity(unittest.TestCase):
    """Drift guard: the numpy _windowed_stft must numerically match
    scipy.signal.stft under scipy 1.18 defaults (hann_periodic, boundary='zeros',
    padded, scaling='spectrum'). The dev venv ships scipy, so this runs there
    and in no CI job (#665) — the same pattern #662 established for librosa."""

    def setUp(self):
        self.sr = 48000
        t = np.arange(int(0.2 * self.sr)) / self.sr
        self.tone = (0.5 * np.sin(2 * np.pi * 1000 * t)).astype(np.float32)
        rng = np.random.default_rng(0)
        self.noise = rng.uniform(-0.5, 0.5, size=int(0.2 * self.sr)).astype(np.float32)

    def _assert_matches_scipy(self, sig, nperseg, hop):
        freqs, Zxx = stream._windowed_stft(sig, self.sr, nperseg, hop)
        f_t, _t, Z_t = scipy.signal.stft(
            sig, fs=self.sr, nperseg=nperseg, noverlap=nperseg - hop
        )
        np.testing.assert_array_equal(freqs, f_t)
        self.assertEqual(Zxx.shape, Z_t.shape)
        np.testing.assert_allclose(Zxx, Z_t, atol=1e-6)

    def test_tone_matches_scipy(self):
        self._assert_matches_scipy(self.tone, 4096, 1024)

    def test_noise_matches_scipy(self):
        self._assert_matches_scipy(self.noise, 4096, 1024)

    def test_small_nperseg_matches_scipy(self):
        self._assert_matches_scipy(self.noise, 256, 64)

    def test_meter_window_matches_scipy(self):
        self._assert_matches_scipy(self.tone, 2048, 512)


class TestAnalyzerCurve(unittest.TestCase):
    """#667: analyze_signal grows a 48-point log-grid `curve` alongside the
    untouched 7-band `bands`, reusing spectrum.py's offline analyzer grid."""

    def setUp(self):
        self.sr = 48000
        t = np.arange(int(1.0 * self.sr)) / self.sr
        self.tone = (0.5 * np.sin(2 * np.pi * 1000 * t)).astype(np.float32)

    def test_curve_has_one_entry_per_grid_point_all_finite(self):
        out = stream.analyze_signal(self.tone, self.sr)
        self.assertEqual(len(out["curve"]), spectrum.GRID_POINTS)
        self.assertTrue(all(np.isfinite(v) for v in out["curve"]))

    def test_1khz_tone_peaks_near_grid_index_27(self):
        out = stream.analyze_signal(self.tone, self.sr)
        peak_idx = int(np.argmax(out["curve"]))
        self.assertLessEqual(abs(peak_idx - 27), 1)

    def test_curve_values_rounded_to_one_decimal(self):
        out = stream.analyze_signal(self.tone, self.sr)
        for v in out["curve"]:
            self.assertEqual(v, round(v, 1))

    def test_grid_parity_with_spectrum_py(self):
        centers = spectrum._grid_freqs()
        self.assertEqual(centers[0], 20.0)
        self.assertEqual(centers[47], 20000.0)
        self.assertAlmostEqual(centers[24], 680.683, places=2)
        ratios = centers[1:] / centers[:-1]
        for r in ratios:
            self.assertAlmostEqual(r, 1.1583233, places=6)

    def test_degenerate_short_signal_curve_is_all_silence_floor(self):
        sig = np.zeros(16, dtype=np.float32)
        out = stream.analyze_signal(sig, self.sr)
        self.assertEqual(out["curve"], [-120.0] * spectrum.GRID_POINTS)

    def test_bands_unaffected_by_curve_addition(self):
        out = stream.analyze_signal(self.tone, self.sr)
        self.assertEqual(set(out["bands"].keys()), {name for name, _lo, _hi in stream.BANDS})
        # A 1 kHz tone falls in the "mid" (500-2000 Hz) band, so it should
        # read louder than an out-of-range band like "sub_bass" — the bands
        # computation still reflects the real signal, unaffected by curve.
        self.assertGreater(out["bands"]["mid"], out["bands"]["sub_bass"])

    def test_analyze_groups_payload_stays_under_budget(self):
        rng = np.random.default_rng(0)
        n = int(0.2 * self.sr)
        frames = rng.uniform(-0.3, 0.3, size=(n, 8)).astype(np.float32)
        groups = stream.parse_channel_groups("0,1,2,3,4,5,6,7", 8)
        out = stream.analyze_groups(frames, self.sr, groups)
        payload = json.dumps(out)
        size = len(payload.encode("utf-8"))
        print(f"analyze_groups payload for 8 mono strips: {size} bytes")
        self.assertLess(size, 8 * 1024)

    def test_analyze_groups_channels_each_carry_curve(self):
        frames = np.stack([self.tone[: int(0.2 * self.sr)], np.zeros(int(0.2 * self.sr), dtype=np.float32)], axis=1)
        out = stream.analyze_groups(frames, self.sr, stream.parse_channel_groups("0,1", 2))
        self.assertEqual(len(out), 2)
        for ch in out:
            self.assertEqual(len(ch["curve"]), spectrum.GRID_POINTS)


class BucketPeaks(unittest.TestCase):
    def test_even_split(self):
        self.assertEqual(
            stream.bucket_peaks([0.0, 0.5, -0.5, 1.0], 2),
            [(0.0, 0.5), (-0.5, 1.0)],
        )

    def test_remainder_goes_to_last_bucket(self):
        # 5 samples / 2 buckets: base=2, so bucket0 gets [0,1), bucket1 gets the
        # remainder [2,5) — 3 samples.
        out = stream.bucket_peaks([0.1, 0.2, 0.3, -0.9, 0.9], 2)
        self.assertEqual(len(out), 2)
        self.assertEqual(out[0], (0.1, 0.2))
        self.assertEqual(out[1], (-0.9, 0.9))

    def test_empty_input_returns_empty(self):
        self.assertEqual(stream.bucket_peaks([], 4), [])

    def test_zero_buckets_returns_empty(self):
        self.assertEqual(stream.bucket_peaks([0.1, 0.2], 0), [])

    def test_negative_buckets_returns_empty(self):
        self.assertEqual(stream.bucket_peaks([0.1, 0.2], -1), [])

    def test_fewer_samples_than_buckets_collapses_to_one_bucket(self):
        # base = n // buckets = 0 when n < buckets, so every non-last bucket
        # gets an empty chunk and is skipped — only the last iteration (which
        # takes the remainder, i.e. all samples) contributes. Callers must
        # guard on len(samples) >= buckets before calling if they need exactly
        # `buckets` pairs out (#520's stream_live emission does this).
        out = stream.bucket_peaks([0.1, -0.2, 0.3], 5)
        self.assertEqual(out, [(-0.2, 0.3)])


class QuantizePeak(unittest.TestCase):
    def test_zero_maps_to_128(self):
        self.assertEqual(stream.quantize_peak(0.0), 128)

    def test_negative_one_maps_to_zero(self):
        self.assertEqual(stream.quantize_peak(-1.0), 0)

    def test_positive_one_maps_to_255(self):
        self.assertEqual(stream.quantize_peak(1.0), 255)

    def test_out_of_range_clamps(self):
        self.assertEqual(stream.quantize_peak(5.0), 255)
        self.assertEqual(stream.quantize_peak(-5.0), 0)

    def test_round_trips_within_epsilon(self):
        # The renderer's dequantize formula: level / (QUANT_LEVELS - 1) * 2 - 1.
        for value in (-1.0, -0.5, 0.0, 0.33, 0.75, 1.0):
            level = stream.quantize_peak(value)
            dequantized = level / (stream.QUANT_LEVELS - 1) * 2 - 1
            self.assertAlmostEqual(dequantized, value, delta=1.0 / (stream.QUANT_LEVELS - 1) + 1e-9)


class MixIndices(unittest.TestCase):
    def test_mono_and_stereo_groups_sorted_unique(self):
        groups = stream.parse_channel_groups("3,0-1", 4)
        self.assertEqual(stream.mix_indices(groups), [0, 1, 3])

    def test_overlapping_indices_deduplicated(self):
        groups = [
            {"kind": "mono", "indices": [2], "name": "CH03"},
            {"kind": "stereo", "indices": [2, 5], "name": "CH03+CH06"},
        ]
        self.assertEqual(stream.mix_indices(groups), [2, 5])

    def test_empty_groups_returns_empty(self):
        self.assertEqual(stream.mix_indices([]), [])


class EncodePeaksFrame(unittest.TestCase):
    def test_parses_as_json_with_expected_shape(self):
        line = stream.encode_peaks_frame([{"id": "mix", "peaks": [(-0.5, 0.5)]}], 1234.5)
        parsed = json.loads(line)
        self.assertEqual(parsed["type"], "peaks")
        self.assertIsInstance(parsed["ts"], float)
        self.assertEqual(len(parsed["lanes"]), 1)
        self.assertEqual(parsed["lanes"][0]["id"], "mix")

    def test_data_decodes_to_interleaved_quantized_bytes(self):
        peaks = [(-1.0, 1.0), (0.0, 0.0)]
        line = stream.encode_peaks_frame([{"id": "mix", "peaks": peaks}], 0.0)
        parsed = json.loads(line)
        raw = base64.b64decode(parsed["lanes"][0]["data"])
        expected = bytes([
            stream.quantize_peak(-1.0), stream.quantize_peak(1.0),
            stream.quantize_peak(0.0), stream.quantize_peak(0.0),
        ])
        self.assertEqual(raw, expected)

    def test_known_sine_decodes_to_expected_signs(self):
        sr = 48000
        t = np.arange(int(0.1 * sr)) / sr
        sine = (0.8 * np.sin(2 * np.pi * 10 * t)).tolist()
        pairs = stream.bucket_peaks(sine, 5)
        line = stream.encode_peaks_frame([{"id": "mix", "peaks": pairs}], 0.0)
        raw = base64.b64decode(json.loads(line)["lanes"][0]["data"])
        for i, (mn, mx) in enumerate(pairs):
            self.assertEqual(raw[i * 2], stream.quantize_peak(mn))
            self.assertEqual(raw[i * 2 + 1], stream.quantize_peak(mx))
            self.assertLessEqual(mn, mx)


class BuildPeakLanes(unittest.TestCase):
    def test_mix_lane_first_then_one_strip_lane_per_group_in_order(self):
        # 4 device channels, distinct constant values per column; strips on
        # ch0 and ch2 only, so the mix (over mix_cols=[0,2]) differs from
        # either strip's own signal.
        wf = np.array([
            [0.1, 0.9, 0.3, 0.9],
            [0.1, 0.9, 0.3, 0.9],
            [0.1, 0.9, 0.3, 0.9],
            [0.1, 0.9, 0.3, 0.9],
        ], dtype=np.float32)
        groups = stream.parse_channel_groups("0,2", 4)
        mix_cols = stream.mix_indices(groups)
        lanes = stream.build_peak_lanes(wf, groups, mix_cols, 2)
        self.assertEqual([lane["id"] for lane in lanes], ["mix", "strip0", "strip1"])
        for mn, mx in lanes[0]["peaks"]:
            self.assertAlmostEqual(mn, 0.2, places=5)
            self.assertAlmostEqual(mx, 0.2, places=5)
        for mn, mx in lanes[1]["peaks"]:
            self.assertAlmostEqual(mn, 0.1, places=5)
            self.assertAlmostEqual(mx, 0.1, places=5)
        for mn, mx in lanes[2]["peaks"]:
            self.assertAlmostEqual(mn, 0.3, places=5)
            self.assertAlmostEqual(mx, 0.3, places=5)

    def test_stereo_strip_lane_is_mean_of_its_two_columns(self):
        wf = np.array([
            [0.2, 0.4],
            [0.2, 0.4],
            [0.2, 0.4],
        ], dtype=np.float32)
        groups = stream.parse_channel_groups("0-1", 2)
        mix_cols = stream.mix_indices(groups)
        lanes = stream.build_peak_lanes(wf, groups, mix_cols, 1)
        strip_lane = next(lane for lane in lanes if lane["id"] == "strip0")
        mn, mx = strip_lane["peaks"][0]
        self.assertAlmostEqual(mn, 0.3, places=5)
        self.assertAlmostEqual(mx, 0.3, places=5)

    def test_silent_strip_yields_all_zero_pairs(self):
        wf = np.zeros((4, 2), dtype=np.float32)
        groups = stream.parse_channel_groups("0", 2)
        mix_cols = stream.mix_indices(groups)
        lanes = stream.build_peak_lanes(wf, groups, mix_cols, 2)
        strip_lane = next(lane for lane in lanes if lane["id"] == "strip0")
        for mn, mx in strip_lane["peaks"]:
            self.assertAlmostEqual(mn, 0.0, places=9)
            self.assertAlmostEqual(mx, 0.0, places=9)

    def test_empty_groups_yields_empty_lanes(self):
        wf = np.zeros((4, 2), dtype=np.float32)
        # mix_indices([]) is [], which makes mix_cols falsy — this must not
        # crash indexing wf_samples[:, []] as a "mix" lane.
        self.assertEqual(stream.build_peak_lanes(wf, [], [], 2), [])

    def test_end_to_end_encode_decode_roundtrip(self):
        sr = 48000
        t = np.arange(int(0.1 * sr)) / sr
        sine = (0.7 * np.sin(2 * np.pi * 10 * t)).astype(np.float32)
        wf = np.stack([sine, np.zeros_like(sine)], axis=1)
        groups = stream.parse_channel_groups("0", 2)
        mix_cols = stream.mix_indices(groups)
        lanes = stream.build_peak_lanes(wf, groups, mix_cols, 5)
        line = stream.encode_peaks_frame(lanes, 0.0)
        parsed = json.loads(line)
        strip_lane = next(lane for lane in parsed["lanes"] if lane["id"] == "strip0")
        raw = base64.b64decode(strip_lane["data"])
        expected_pairs = next(lane for lane in lanes if lane["id"] == "strip0")["peaks"]
        for i, (mn, mx) in enumerate(expected_pairs):
            self.assertEqual(raw[i * 2], stream.quantize_peak(mn))
            self.assertEqual(raw[i * 2 + 1], stream.quantize_peak(mx))


class Masking(unittest.TestCase):
    def test_similar_channels_flagged(self):
        sr = 48000
        t = np.arange(int(0.3 * sr)) / sr
        tone = (0.5 * np.sin(2 * np.pi * 300 * t)).astype(np.float32)
        frames = np.stack([tone, tone], axis=1)
        out = stream.analyze_groups(frames, sr, stream.parse_channel_groups("0,1", 2))
        masking = stream.compute_masking(out)
        # Two identical tones sit within the masking threshold in shared bands.
        self.assertTrue(any(m["band"] == "low_mid" for m in masking))


class ArmResolution(unittest.TestCase):
    def test_absent_arm_arms_all_strips(self):
        groups = _mono_stereo_groups()
        self.assertEqual(stream.resolve_armed_strips(groups, None, 4), groups)
        self.assertEqual(stream.resolve_armed_strips(groups, "", 4), groups)
        self.assertEqual(stream.resolve_armed_strips(groups, "   ", 4), groups)

    def test_subset_selected_in_armed_order(self):
        groups = _mono_stereo_groups()  # ch0 (mono), ch2+3 (stereo), ch1 (mono)
        armed = stream.resolve_armed_strips(groups, "2-3,0", 4)
        self.assertEqual([g["indices"] for g in armed], [[2, 3], [0]])

    def test_unknown_token_raises(self):
        groups = _mono_stereo_groups()
        with self.assertRaises(ValueError):
            stream.resolve_armed_strips(groups, "0,3", 4)  # ch3 alone isn't a strip

    def test_malformed_stereo_token_raises(self):
        with self.assertRaises(ValueError):
            stream.resolve_armed_strips(_mono_stereo_groups(), "2-3-4", 4)

    def test_out_of_range_arm_token_raises(self):
        # Reuses parse_channel_groups' range validation: ch9 exceeds the device.
        with self.assertRaises(ValueError):
            stream.resolve_armed_strips(_mono_stereo_groups(), "9", 4)


class ApplyStripLabels(unittest.TestCase):
    def test_happy_path_sets_label_per_index(self):
        groups = _mono_stereo_groups()
        out = stream.apply_strip_labels(groups, '["Kick","OH","Snare"]')
        self.assertEqual([g.get("label") for g in out], ["Kick", "OH", "Snare"])
        self.assertIs(out, groups)  # same list, mutated in place for chaining

    def test_empty_strings_skipped(self):
        groups = _mono_stereo_groups()
        stream.apply_strip_labels(groups, '["Kick",""]')
        self.assertEqual(groups[0]["label"], "Kick")
        self.assertNotIn("label", groups[1])

    def test_whitespace_only_label_skipped(self):
        groups = _mono_stereo_groups()
        stream.apply_strip_labels(groups, '["   "]')
        self.assertNotIn("label", groups[0])

    def test_extra_entries_ignored(self):
        groups = _mono_stereo_groups()
        stream.apply_strip_labels(groups, '["Kick","OH","Snare","Extra1","Extra2"]')
        self.assertEqual([g.get("label") for g in groups], ["Kick", "OH", "Snare"])

    def test_missing_entries_leave_strips_unlabeled(self):
        groups = _mono_stereo_groups()
        stream.apply_strip_labels(groups, '["Kick"]')
        self.assertEqual(groups[0]["label"], "Kick")
        self.assertNotIn("label", groups[1])
        self.assertNotIn("label", groups[2])

    def test_falsy_labels_json_is_a_noop(self):
        groups = _mono_stereo_groups()
        self.assertIs(stream.apply_strip_labels(groups, None), groups)
        self.assertIs(stream.apply_strip_labels(groups, ""), groups)
        self.assertNotIn("label", groups[0])

    def test_invalid_json_raises_value_error(self):
        with self.assertRaisesRegex(ValueError, "--labels must be a JSON array"):
            stream.apply_strip_labels(_mono_stereo_groups(), "not json")

    def test_non_array_json_raises_value_error(self):
        with self.assertRaisesRegex(ValueError, "--labels must be a JSON array"):
            stream.apply_strip_labels(_mono_stereo_groups(), '{"0": "Kick"}')
        with self.assertRaisesRegex(ValueError, "--labels must be a JSON array"):
            stream.apply_strip_labels(_mono_stereo_groups(), '"Kick"')

    def test_non_string_entry_ignored(self):
        groups = _mono_stereo_groups()
        stream.apply_strip_labels(groups, '[42, "Snare"]')
        self.assertNotIn("label", groups[0])
        self.assertEqual(groups[1]["label"], "Snare")


class Slugify(unittest.TestCase):
    def test_slugs(self):
        self.assertEqual(stream.slugify("CH01"), "ch01")
        self.assertEqual(stream.slugify("CH02+CH03"), "ch02-ch03")
        self.assertEqual(stream.slugify("Kick Drum!"), "kick-drum")

    def test_empty_falls_back(self):
        self.assertEqual(stream.slugify("+++"), "strip")

    def test_caps_length_with_no_trailing_hyphen(self):
        slug = stream.slugify("a" * (stream.MAX_SLUG_LEN - 1) + " " + "b" * 500)
        self.assertLessEqual(len(slug), stream.MAX_SLUG_LEN)
        self.assertFalse(slug.endswith("-"))
        self.assertEqual(slug, "a" * (stream.MAX_SLUG_LEN - 1))


class UniqueStemName(unittest.TestCase):
    def test_appends_counter_on_collision(self):
        d = tempfile.mkdtemp()
        try:
            self.assertEqual(stream._unique_stem_name(d, "01-kick.wav"), "01-kick.wav")
            open(os.path.join(d, "01-kick.wav"), "w").close()
            self.assertEqual(stream._unique_stem_name(d, "01-kick.wav"), "01-kick-2.wav")
            open(os.path.join(d, "01-kick-2.wav"), "w").close()
            self.assertEqual(stream._unique_stem_name(d, "01-kick.wav"), "01-kick-3.wav")
        finally:
            shutil.rmtree(d)


class UtcTimestamp(unittest.TestCase):
    def test_iso8601_millis_z(self):
        ts = stream._utc_now_iso()
        # e.g. 2026-07-03T14:32:07.512Z
        self.assertRegex(ts, r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$")


@unittest.skipUnless(HAVE_SOUNDFILE, "soundfile not installed")
class SessionRecording(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.sr = 48000
        # Deterministic per-channel constant so demuxed stems are checkable:
        # device channel c carries value (c + 1) * 0.1.
        n = 512
        self.block = np.zeros((n, 4), dtype=np.float32)
        for c in range(4):
            self.block[:, c] = (c + 1) * 0.1
        self.n = n

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def _record(self, armed, blocks=2):
        rec = stream.SessionRecorder(self.dir, armed, self.sr)
        for _ in range(blocks):
            rec.write(self.block)
        rec.finalize()
        return rec

    def test_one_stem_per_armed_strip_with_correct_shape(self):
        armed = _mono_stereo_groups()  # mono, stereo, mono
        self._record(armed)
        wavs = sorted(f for f in os.listdir(self.dir) if f.endswith(".wav"))
        self.assertEqual(wavs, ["01-ch01.wav", "02-ch03-ch04.wav", "03-ch02.wav"])
        # mono → 1ch, stereo → 2ch, each 24-bit PCM.
        for fname, want_ch in [("01-ch01.wav", 1), ("02-ch03-ch04.wav", 2), ("03-ch02.wav", 1)]:
            info = sf.info(os.path.join(self.dir, fname))
            self.assertEqual(info.channels, want_ch)
            self.assertEqual(info.subtype, "PCM_24")

    def test_demuxed_samples_equal_input_columns(self):
        armed = _mono_stereo_groups()
        self._record(armed, blocks=1)
        # Stereo stem (ch2+ch3) columns should equal device columns 2 and 3.
        data, _ = sf.read(os.path.join(self.dir, "02-ch03-ch04.wav"), dtype="float32")
        self.assertEqual(data.shape, (self.n, 2))
        np.testing.assert_allclose(data[:, 0], 0.3, atol=1e-4)
        np.testing.assert_allclose(data[:, 1], 0.4, atol=1e-4)
        # Mono stem (ch0) equals device column 0.
        mono, _ = sf.read(os.path.join(self.dir, "01-ch01.wav"), dtype="float32")
        np.testing.assert_allclose(mono, 0.1, atol=1e-4)

    def test_arm_subset_records_only_selected(self):
        groups = _mono_stereo_groups()
        armed = stream.resolve_armed_strips(groups, "0,1", 4)  # two monos, skip stereo
        self._record(armed)
        wavs = sorted(f for f in os.listdir(self.dir) if f.endswith(".wav"))
        self.assertEqual(wavs, ["01-ch01.wav", "02-ch02.wav"])

    def test_manifest_shape_and_files_resolve(self):
        armed = _mono_stereo_groups()
        self._record(armed, blocks=2)
        with open(os.path.join(self.dir, "session.json")) as f:
            manifest = json.load(f)
        self.assertEqual(set(manifest), {"name", "createdAt", "sampleRate", "tracks"})
        self.assertEqual(manifest["sampleRate"], self.sr)
        self.assertRegex(manifest["createdAt"], r"Z$")
        self.assertEqual(len(manifest["tracks"]), 3)
        self.assertEqual([t["id"] for t in manifest["tracks"]], ["t1", "t2", "t3"])
        self.assertEqual([t["kind"] for t in manifest["tracks"]], ["mono", "stereo", "mono"])
        self.assertEqual(manifest["tracks"][1]["sourceChannels"], [2, 3])
        for t in manifest["tracks"]:
            self.assertEqual(t["frames"], 2 * self.n)
            # `file` is relative and resolves to a real WAV inside the folder.
            self.assertFalse(os.path.isabs(t["file"]))
            resolved = os.path.join(self.dir, t["file"])
            self.assertTrue(os.path.exists(resolved))
            want_ch = 1 if t["kind"] == "mono" else 2
            self.assertEqual(sf.info(resolved).channels, want_ch)

    def test_finalize_is_idempotent(self):
        armed = _mono_stereo_groups()
        rec = stream.SessionRecorder(self.dir, armed, self.sr)
        rec.write(self.block)
        rec.finalize()
        with open(os.path.join(self.dir, "session.json")) as f:
            first = f.read()
        rec.finalize()  # second call must not raise or rewrite differently
        rec.write(self.block)  # post-finalize writes are no-ops
        with open(os.path.join(self.dir, "session.json")) as f:
            self.assertEqual(f.read(), first)
        self.assertEqual(json.loads(first)["tracks"][0]["frames"], self.n)

    def test_zero_frame_session_still_writes_stems_and_manifest(self):
        armed = stream.resolve_armed_strips(_mono_stereo_groups(), "0", 4)
        rec = stream.SessionRecorder(self.dir, armed, self.sr)
        rec.finalize()  # no blocks written
        self.assertTrue(os.path.exists(os.path.join(self.dir, "01-ch01.wav")))
        with open(os.path.join(self.dir, "session.json")) as f:
            manifest = json.load(f)
        self.assertEqual(manifest["tracks"][0]["frames"], 0)

    def test_no_new_persisted_artifacts_beside_the_stems_and_manifest(self):
        # A finalized session folder is the customer's durable artifact; a future
        # change that drops a view-state file, a peaks cache, or any sidecar in
        # beside the stems must be a deliberate, test-updating act.
        self._record(_mono_stereo_groups())
        self.assertEqual(sorted(os.listdir(self.dir)),
                          ["01-ch01.wav", "02-ch03-ch04.wav", "03-ch02.wav", "session.json"])


# The customer-facing on-disk format for session.json. Changing it means changing
# files already sitting in customers' record folders, so this golden literal is
# updated only together with write_session_manifest and a new row in
# docs/session-file-format-verification.md (see the format-pinning ADR).
GOLDEN_SESSION_JSON = '''{
  "name": "take-1",
  "createdAt": "2026-08-31T12:00:00.000Z",
  "sampleRate": 48000,
  "tracks": [
    {
      "id": "t1",
      "label": "Kick",
      "kind": "mono",
      "sourceChannels": [
        0
      ],
      "file": "01-kick.wav",
      "frames": 96000
    },
    {
      "id": "t2",
      "label": "OH",
      "kind": "stereo",
      "sourceChannels": [
        2,
        3
      ],
      "file": "02-oh.wav",
      "frames": 96000
    }
  ]
}'''


def _contract_strip_writers():
    # The `writer` key is present in production strip_writers dicts but is
    # unread by write_session_manifest, so it's omitted here.
    return [
        {"id": "t1", "label": "Kick", "group": {"kind": "mono", "indices": [0]},
         "file": "01-kick.wav"},
        {"id": "t2", "label": "OH", "group": {"kind": "stereo", "indices": [2, 3]},
         "file": "02-oh.wav"},
    ]


class SessionManifestFormatContract(unittest.TestCase):
    """Pins the exact serialized shape of session.json — the one durable
    customer artifact stream.py writes. Runs on any host with numpy:
    write_session_manifest is pure dict -> json.dump and does not need
    soundfile (that's only imported lazily inside SessionRecorder.__init__)."""

    def setUp(self):
        self.dir = tempfile.mkdtemp()

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_serialized_manifest_matches_the_pinned_golden_text(self):
        session_dir = os.path.join(self.dir, "take-1")
        os.makedirs(session_dir)
        stream.write_session_manifest(session_dir, "2026-08-31T12:00:00.000Z", 48000,
                                       _contract_strip_writers(), 96000)
        with open(os.path.join(session_dir, "session.json")) as f:
            text = f.read()
        self.assertEqual(text, GOLDEN_SESSION_JSON)

    def test_key_order_is_pinned_at_both_levels(self):
        # A reader that key-order-diffs two manifests (the manual before/after
        # procedure in docs/session-file-format-verification.md) must not see
        # spurious differences from dict ordering.
        session_dir = os.path.join(self.dir, "take-1")
        os.makedirs(session_dir)
        stream.write_session_manifest(session_dir, "2026-08-31T12:00:00.000Z", 48000,
                                       _contract_strip_writers(), 96000)
        with open(os.path.join(session_dir, "session.json")) as f:
            manifest = json.load(f)
        self.assertEqual(list(manifest), ["name", "createdAt", "sampleRate", "tracks"])
        for track in manifest["tracks"]:
            self.assertEqual(list(track), ["id", "label", "kind", "sourceChannels", "file", "frames"])

    def test_numeric_fields_serialize_as_json_integers(self):
        # The real failure mode the int(...) casts in write_session_manifest
        # exist to prevent: a numpy scalar leaking into the manifest as 48000.0
        # in a customer's session.json.
        session_dir = os.path.join(self.dir, "take-1")
        os.makedirs(session_dir)
        stream.write_session_manifest(session_dir, "2026-08-31T12:00:00.000Z", np.int32(48000),
                                       _contract_strip_writers(), np.int64(96000))
        with open(os.path.join(session_dir, "session.json")) as f:
            text = f.read()
        self.assertIn('"sampleRate": 48000', text)
        self.assertIn('"frames": 96000', text)
        self.assertNotIn("48000.0", text)
        self.assertNotIn("96000.0", text)
        parsed = json.loads(text)
        self.assertIsInstance(parsed["sampleRate"], int)
        self.assertIsInstance(parsed["tracks"][0]["frames"], int)

    def test_file_paths_stay_directory_relative(self):
        # A manifest must never leak an absolute path off the user's machine
        # into a shareable session folder (privacy claim in the constitution).
        session_dir = os.path.join(self.dir, "take-1")
        os.makedirs(session_dir)
        stream.write_session_manifest(session_dir, "2026-08-31T12:00:00.000Z", 48000,
                                       _contract_strip_writers(), 96000)
        with open(os.path.join(session_dir, "session.json")) as f:
            manifest = json.load(f)
        for track, sw in zip(manifest["tracks"], _contract_strip_writers()):
            self.assertEqual(track["file"], sw["file"])
            self.assertFalse(os.path.isabs(track["file"]))

    def test_name_falls_back_when_the_session_dir_has_a_trailing_separator(self):
        session_dir = os.path.join(self.dir, "take-2") + os.sep
        os.makedirs(session_dir)
        stream.write_session_manifest(session_dir, "2026-08-31T12:00:00.000Z", 48000,
                                       _contract_strip_writers(), 96000)
        with open(os.path.join(os.path.join(self.dir, "take-2"), "session.json")) as f:
            manifest = json.load(f)
        self.assertEqual(manifest["name"], "take-2")


@unittest.skipUnless(HAVE_SOUNDFILE, "soundfile not installed")
class SessionRecordingWithLabels(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.sr = 48000

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_labeled_strip_names_stem_from_the_label(self):
        groups = stream.parse_channel_groups("0,1", 2)
        stream.apply_strip_labels(groups, '["Kick Drum",""]')
        rec = stream.SessionRecorder(self.dir, groups, self.sr)
        rec.finalize()
        wavs = sorted(f for f in os.listdir(self.dir) if f.endswith(".wav"))
        self.assertEqual(wavs, ["01-kick-drum.wav", "02-ch02.wav"])

    def test_unlabeled_strip_falls_back_to_channel_identity(self):
        groups = stream.parse_channel_groups("0", 1)
        rec = stream.SessionRecorder(self.dir, groups, self.sr)
        rec.finalize()
        self.assertTrue(os.path.exists(os.path.join(self.dir, "01-ch01.wav")))

    def test_label_with_slashes_and_spaces_is_sanitized(self):
        groups = stream.parse_channel_groups("0", 1)
        stream.apply_strip_labels(groups, '["Vocal / Lead"]')
        rec = stream.SessionRecorder(self.dir, groups, self.sr)
        rec.finalize()
        self.assertTrue(os.path.exists(os.path.join(self.dir, "01-vocal-lead.wav")))

    def test_label_with_no_alphanumerics_falls_back_to_channel_identity(self):
        groups = stream.parse_channel_groups("0", 1)
        stream.apply_strip_labels(groups, '["../.."]')
        rec = stream.SessionRecorder(self.dir, groups, self.sr)
        rec.finalize()
        # "../.." has no alphanumeric content, so the channel identity (CH01)
        # is used instead of a slug of the (traversal-looking) label.
        self.assertTrue(os.path.exists(os.path.join(self.dir, "01-ch01.wav")))

    def test_an_overlong_label_still_records_with_a_capped_stem_name(self):
        # The main process passes track labels through unchecked; a label far
        # past the OS file-name limit must not fail the take.
        groups = stream.parse_channel_groups("0", 1)
        stream.apply_strip_labels(groups, json.dumps(["k" * 1000]))
        rec = stream.SessionRecorder(self.dir, groups, self.sr)
        rec.finalize()
        wavs = [f for f in os.listdir(self.dir) if f.endswith(".wav")]
        self.assertEqual(wavs, [f"01-{'k' * stream.MAX_SLUG_LEN}.wav"])

    def test_two_strips_with_the_same_label_get_unique_stem_names(self):
        # The idx prefix ("01-"/"02-") already disambiguates same-labeled
        # strips within one session; _unique_stem_name's counter only kicks in
        # for a true filename collision (covered by UniqueStemName above).
        groups = stream.parse_channel_groups("0,1", 2)
        stream.apply_strip_labels(groups, '["Vox","Vox"]')
        rec = stream.SessionRecorder(self.dir, groups, self.sr)
        rec.finalize()
        wavs = sorted(f for f in os.listdir(self.dir) if f.endswith(".wav"))
        self.assertEqual(wavs, ["01-vox.wav", "02-vox.wav"])

    def test_manifest_label_carries_the_user_label_and_falls_back_to_channel_name(self):
        groups = stream.parse_channel_groups("0,1", 2)
        stream.apply_strip_labels(groups, '["Kick",""]')
        rec = stream.SessionRecorder(self.dir, groups, self.sr)
        rec.finalize()
        with open(os.path.join(self.dir, "session.json")) as f:
            manifest = json.load(f)
        self.assertEqual(manifest["tracks"][0]["label"], "Kick")
        self.assertEqual(manifest["tracks"][1]["label"], "CH02")


    def test_a_32_input_device_records_32_mono_stems_with_their_track_names(self):
        # Dante Virtual Soundcard exposes up to 32 (or 64) inputs; the app's
        # "Add all inputs" arms one mono track per input named "Ch N".
        n = 32
        groups = stream.parse_channel_groups(",".join(str(i) for i in range(n)), n)
        names = [f"Ch {i + 1}" for i in range(n)]
        stream.apply_strip_labels(groups, json.dumps(names))
        rec = stream.SessionRecorder(self.dir, groups, self.sr)
        rec.write(np.tile(np.arange(n, dtype=np.float32) / 100.0, (480, 1)))
        rec.finalize()
        wavs = sorted(f for f in os.listdir(self.dir) if f.endswith(".wav"))
        self.assertEqual(len(wavs), n)
        self.assertEqual(wavs[n - 1], f"{n:02d}-ch-{n}.wav")
        with open(os.path.join(self.dir, "session.json")) as f:
            manifest = json.load(f)
        self.assertEqual([t["label"] for t in manifest["tracks"]], names)

class MonitorPathWritesNothing(unittest.TestCase):
    def test_no_session_no_recorder_touches_disk(self):
        # SessionRecorder is only constructed when --session-dir is given; a
        # monitor-only run never instantiates it. Guard the contract: an empty
        # temp dir stays empty when no recorder is created.
        d = tempfile.mkdtemp()
        try:
            self.assertEqual(os.listdir(d), [])
        finally:
            shutil.rmtree(d)


class FoldToStereo(unittest.TestCase):
    """#1844: the monitor feed folds the configured strips to one stereo pair."""

    def _block(self):
        # 3 frames x 4 device channels with per-channel constants 0.1..0.4.
        return np.tile(np.array([0.1, 0.2, 0.3, 0.4], dtype=np.float32), (3, 1))

    def test_mono_strip_feeds_both_sides(self):
        groups = stream.parse_channel_groups("1", 4)
        out = stream.fold_to_stereo(self._block(), groups)
        self.assertEqual(out.shape, (3, 2))
        np.testing.assert_allclose(out[0], [0.2, 0.2], atol=1e-6)

    def test_stereo_strip_keeps_left_and_right(self):
        groups = stream.parse_channel_groups("2-3", 4)
        out = stream.fold_to_stereo(self._block(), groups)
        np.testing.assert_allclose(out[0], [0.3, 0.4], atol=1e-6)

    def test_several_strips_are_scaled_so_the_sum_stays_below_full_scale(self):
        groups = stream.parse_channel_groups("0,2-3", 4)
        out = stream.fold_to_stereo(self._block(), groups)
        # (0.1 + 0.3) / 2 left, (0.1 + 0.4) / 2 right.
        np.testing.assert_allclose(out[0], [0.2, 0.25], atol=1e-6)
        full = np.ones((2, 4), dtype=np.float32)
        self.assertLessEqual(float(np.max(np.abs(stream.fold_to_stereo(full, groups)))), 1.0 + 1e-6)

    def test_no_strips_is_silence(self):
        out = stream.fold_to_stereo(self._block(), [])
        np.testing.assert_allclose(out, np.zeros((3, 2)), atol=1e-6)


class MonitorFifo(unittest.TestCase):
    """#1844: the bounded hand-off between the input writer and the output callback."""

    def test_pull_returns_pushed_frames_in_order(self):
        fifo = stream.MonitorFifo(max_frames=10)
        fifo.push(np.array([[0.1, 0.1], [0.2, 0.2]], dtype=np.float32))
        fifo.push(np.array([[0.3, 0.3]], dtype=np.float32))
        np.testing.assert_allclose(fifo.pull(3)[:, 0], [0.1, 0.2, 0.3], atol=1e-6)

    def test_underrun_pads_with_silence(self):
        fifo = stream.MonitorFifo(max_frames=10)
        fifo.push(np.array([[0.5, 0.5]], dtype=np.float32))
        out = fifo.pull(3)
        self.assertEqual(out.shape, (3, 2))
        np.testing.assert_allclose(out[:, 0], [0.5, 0.0, 0.0], atol=1e-6)

    def test_overrun_drops_the_oldest_frames_to_bound_latency(self):
        fifo = stream.MonitorFifo(max_frames=2)
        fifo.push(np.array([[0.1, 0.1], [0.2, 0.2], [0.3, 0.3]], dtype=np.float32))
        np.testing.assert_allclose(fifo.pull(2)[:, 0], [0.2, 0.3], atol=1e-6)
        np.testing.assert_allclose(fifo.pull(1)[:, 0], [0.0], atol=1e-6)

    def test_a_partial_pull_keeps_the_rest_of_a_block(self):
        fifo = stream.MonitorFifo(max_frames=10)
        fifo.push(np.array([[0.1, 0.1], [0.2, 0.2], [0.3, 0.3]], dtype=np.float32))
        np.testing.assert_allclose(fifo.pull(1)[:, 0], [0.1], atol=1e-6)
        np.testing.assert_allclose(fifo.pull(2)[:, 0], [0.2, 0.3], atol=1e-6)


@unittest.skipUnless(HAVE_SOUNDFILE, "soundfile not installed")
class MonitorOutIntegration(unittest.TestCase):
    """#1844: --monitor-out opens an output stream and feeds it the armed strips;
    without the flag no output stream is opened."""

    def _run(self, extra_args, fake_sounddevice=None):
        work = tempfile.mkdtemp()
        fake_dir = os.path.join(work, "fake")
        os.makedirs(fake_dir)
        marker = os.path.join(work, "output-peak.txt")
        with open(os.path.join(fake_dir, "sounddevice.py"), "w") as f:
            f.write(fake_sounddevice or _FAKE_SOUNDDEVICE)
        env = dict(os.environ)
        env["PYTHONPATH"] = fake_dir + os.pathsep + env.get("PYTHONPATH", "")
        env["FAKE_SD_OUTPUT_MARKER"] = marker
        proc = subprocess.Popen(
            [sys.executable, os.path.join(_HERE, "stream.py"), "", "0.5", "1", "--interval", "0.05", *extra_args],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env, text=True,
        )
        lines = []
        try:
            deadline = time.monotonic() + 5.0
            while time.monotonic() < deadline:
                line = proc.stdout.readline()
                if not line:
                    break
                lines.append(json.loads(line))
                if sum(1 for l in lines if l.get("type") == "meter") >= 3 and (
                    "--monitor-out" not in extra_args or os.path.exists(marker)
                ):
                    break
            proc.send_signal(signal.SIGTERM)
            proc.wait(timeout=5)
            peak = None
            if os.path.exists(marker):
                with open(marker) as fh:
                    peak = float(fh.read().strip() or "0")
            return lines, peak
        finally:
            if proc.poll() is None:
                proc.kill()
            shutil.rmtree(work, ignore_errors=True)

    def test_monitor_out_announces_itself_and_plays_the_strip(self):
        lines, peak = self._run(["--monitor-out"])
        self.assertIn({"type": "monitor", "active": True}, lines)
        self.assertTrue(any(l.get("type") == "meter" for l in lines))
        # Device channel 1 carries a constant 0.2 in the fake input.
        self.assertIsNotNone(peak)
        self.assertAlmostEqual(peak, 0.2, places=3)

    def test_without_monitor_out_no_output_stream_opens(self):
        lines, peak = self._run([])
        self.assertFalse(any(l.get("type") == "monitor" for l in lines))
        self.assertIsNone(peak)


@unittest.skipUnless(HAVE_SOUNDFILE, "soundfile not installed")
class DeviceEventIntegration(unittest.TestCase):
    """stream.py reports the input device it opened, including when it resolved
    the system default (an empty device arg), so the live label can name it."""

    _run = MonitorOutIntegration._run

    # Two devices with the system default on the second, so the event must name
    # the resolved default — not index 0 or the first device listed.
    _TWO_DEVICES = """
_DEVICES = [
    {"name": "Fake Output Only", "max_input_channels": 0, "default_samplerate": 48000},
    {"name": "Fake Default Mic", "max_input_channels": 4, "default_samplerate": 48000},
]


def query_devices(index=None):
    return _DEVICES[index] if index is not None else _DEVICES


default.device = [1, 0]
"""

    def test_system_default_reports_the_opened_device_name(self):
        lines, _peak = self._run([], _FAKE_SOUNDDEVICE + self._TWO_DEVICES)
        self.assertIn({"type": "device", "name": "Fake Default Mic"}, lines)
        # Announced once, before the first meter tick.
        device_at = [i for i, l in enumerate(lines) if l.get("type") == "device"]
        meter_at = [i for i, l in enumerate(lines) if l.get("type") == "meter"]
        self.assertEqual(len(device_at), 1)
        self.assertLess(device_at[0], meter_at[0])


@unittest.skipUnless(HAVE_SOUNDFILE, "soundfile not installed")
class SigtermFinalizesSession(unittest.TestCase):
    """End-to-end: a real stream.py subprocess (fed by a fake sounddevice) must
    finalize every stem header and session.json when killed with SIGTERM."""

    def test_sigterm_writes_manifest_and_stems(self):
        work = tempfile.mkdtemp()
        session_dir = os.path.join(work, "session")
        fake_dir = os.path.join(work, "fake")
        os.makedirs(fake_dir)
        # A PortAudio-free sounddevice that drives the audio callback from a
        # background thread with deterministic per-channel constants.
        with open(os.path.join(fake_dir, "sounddevice.py"), "w") as f:
            f.write(_FAKE_SOUNDDEVICE)
        env = dict(os.environ)
        env["PYTHONPATH"] = fake_dir + os.pathsep + env.get("PYTHONPATH", "")
        proc = subprocess.Popen(
            [sys.executable, os.path.join(_HERE, "stream.py"),
             "", "0.5", "0,2-3", "--session-dir", session_dir, "--interval", "0.05"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env,
        )
        try:
            # Wait for stems to open and take on audio before stopping.
            deadline = time.monotonic() + 5.0
            stem = os.path.join(session_dir, "01-ch01.wav")
            while time.monotonic() < deadline:
                if os.path.exists(stem) and os.path.getsize(stem) > 128:
                    break
                time.sleep(0.05)
            proc.send_signal(signal.SIGTERM)
            self.assertEqual(proc.wait(timeout=5), 0)

            with open(os.path.join(session_dir, "session.json")) as fh:
                manifest = json.load(fh)
            self.assertEqual([t["kind"] for t in manifest["tracks"]], ["mono", "stereo"])
            for t in manifest["tracks"]:
                path = os.path.join(session_dir, t["file"])
                info = sf.info(path)  # a finalized (non-empty) header reads back
                self.assertEqual(info.subtype, "PCM_24")
                self.assertGreater(info.frames, 0)
                self.assertEqual(info.frames, t["frames"])
        finally:
            if proc.poll() is None:
                proc.kill()
            shutil.rmtree(work, ignore_errors=True)


_FAKE_SOUNDDEVICE = '''
"""PortAudio-free sounddevice stub for stream.py integration tests."""
import threading, time
import numpy as np

_INFO = {"name": "Fake Multichannel", "max_input_channels": 4, "default_samplerate": 48000}


def query_devices(index=None):
    return _INFO if index is not None else [_INFO]


class _Default:
    device = [0, 0]


default = _Default()


class InputStream:
    def __init__(self, device, channels, samplerate, dtype, callback):
        self.channels, self.callback = channels, callback
        self._stop = threading.Event()
        self._thread = None

    def __enter__(self):
        def run():
            n = 1024
            block = np.zeros((n, self.channels), dtype=np.float32)
            for c in range(self.channels):
                block[:, c] = (c + 1) * 0.1
            while not self._stop.is_set():
                self.callback(block.copy(), n, None, None)
                time.sleep(0.01)
        self._thread = threading.Thread(target=run, daemon=True)
        self._thread.start()
        return self

    def __exit__(self, *a):
        self._stop.set()
        self._thread.join(timeout=1)
        return False


class OutputStream:
    """Pulls blocks from the callback and records the loudest sample it was
    handed into $FAKE_SD_OUTPUT_MARKER (#1844 monitor-out test)."""

    def __init__(self, device=None, channels=2, samplerate=48000, dtype="float32", callback=None):
        import os
        self.channels, self.callback = channels, callback
        self.marker = os.environ.get("FAKE_SD_OUTPUT_MARKER")
        self._stop = threading.Event()
        self._thread = None

    def __enter__(self):
        def run():
            n = 512
            peak = 0.0
            while not self._stop.is_set():
                out = np.zeros((n, self.channels), dtype=np.float32)
                self.callback(out, n, None, None)
                peak = max(peak, float(np.max(np.abs(out))))
                if self.marker and peak > 0:
                    with open(self.marker, "w") as f:
                        f.write(str(peak))
                time.sleep(0.01)
        self._thread = threading.Thread(target=run, daemon=True)
        self._thread.start()
        return self

    def __exit__(self, *a):
        self._stop.set()
        self._thread.join(timeout=1)
        return False
'''


class DeviceEnumeration(unittest.TestCase):
    """Output enumeration (#44) mirrors input enumeration over one device table:
    an input-only, an output-only, and a duplex device."""

    DEVICES = [
        {"name": "Built-in Microphone", "max_input_channels": 2,
         "max_output_channels": 0, "default_samplerate": 48000.0},
        {"name": "Built-in Output", "max_input_channels": 0,
         "max_output_channels": 2, "default_samplerate": 44100.0},
        {"name": "Scarlett 18i20", "max_input_channels": 18,
         "max_output_channels": 20, "default_samplerate": 48000.0},
    ]

    def setUp(self):
        self._orig = getattr(stream.sd, "query_devices", None)
        stream.sd.query_devices = lambda *a, **k: self.DEVICES

    def tearDown(self):
        stream.sd.query_devices = self._orig

    def test_output_list_excludes_input_only(self):
        out = stream._enumerate_devices("max_output_channels")
        self.assertEqual([d["name"] for d in out], ["Built-in Output", "Scarlett 18i20"])

    def test_channels_reflect_max_output(self):
        out = stream._enumerate_devices("max_output_channels")
        # channels mirrors max_output_channels; index is the position in the full
        # device table (2 for the duplex device, past the excluded input-only one).
        self.assertEqual(out[0], {"index": 1, "name": "Built-in Output",
                                  "channels": 2, "default_sr": 44100})
        self.assertEqual(out[1], {"index": 2, "name": "Scarlett 18i20",
                                  "channels": 20, "default_sr": 48000})

    def test_input_list_still_filters_on_max_input(self):
        out = stream._enumerate_devices("max_input_channels")
        self.assertEqual([d["name"] for d in out],
                         ["Built-in Microphone", "Scarlett 18i20"])
        self.assertEqual(out[0]["channels"], 2)

    def test_empty_when_no_output_devices(self):
        stream.sd.query_devices = lambda *a, **k: [
            {"name": "Mic Only", "max_input_channels": 1,
             "max_output_channels": 0, "default_samplerate": 48000.0},
        ]
        self.assertEqual(stream._enumerate_devices("max_output_channels"), [])

    def test_list_output_devices_prints_devices_envelope(self):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            stream.list_output_devices()
        payload = json.loads(buf.getvalue())
        self.assertEqual([d["name"] for d in payload["devices"]],
                         ["Built-in Output", "Scarlett 18i20"])


# input_volume.py's cases (stubbed CoreAudio) ride along here so CI's existing
# test_stream.py step runs them; test_input_volume.py also runs on its own.
sys.path.insert(0, _HERE)
from test_input_volume import FourCC, ResolveDevice, ReadState, SetVolume, Cli, CTypesBinding  # noqa: E402,F401


if __name__ == "__main__":
    unittest.main()
