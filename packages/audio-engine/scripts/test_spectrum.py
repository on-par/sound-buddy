#!/usr/bin/env python3
"""
Unit tests for spectrum.py's pure numpy DSP helpers (#662 — librosa removal,
#665 — scipy removal).

Run: python3 packages/audio-engine/scripts/test_spectrum.py
Requires numpy. `soundfile`-dependent tests skip when soundfile is
absent (same HAVE_SOUNDFILE guard as test_stream.py/test_playback.py). The
librosa-parity tests skip unless librosa is importable — they run in the dev
venv (which has both librosa and the new deps) and nowhere else; this is the
drift guard that makes the port self-verifying against the library it
replaces.
"""

import io
import os
import sys
import json
import shutil
import tempfile
import subprocess
import unittest
import importlib.util

import numpy as np

try:
    import soundfile as sf
    HAVE_SOUNDFILE = True
except ImportError:
    HAVE_SOUNDFILE = False

def _ffmpeg_runs() -> bool:
    # A present `ffmpeg` binary can still fail to launch (e.g. a missing
    # shared library on a minimal CI image) — probe that it actually runs,
    # matching the toolAvailable() convention in fixtures.test.ts /
    # parser-drift.test.ts, rather than just checking PATH resolution.
    if shutil.which("ffmpeg") is None:
        return False
    try:
        result = subprocess.run(["ffmpeg", "-version"], capture_output=True, timeout=10)
        return result.returncode == 0
    except Exception:
        return False


HAVE_FFMPEG = _ffmpeg_runs()

try:
    import librosa
    HAVE_LIBROSA = True
except ImportError:
    HAVE_LIBROSA = False

_HERE = os.path.dirname(__file__)
_SPECTRUM_PATH = os.path.join(_HERE, "spectrum.py")
_spec = importlib.util.spec_from_file_location("spectrum", _SPECTRUM_PATH)
spectrum = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(spectrum)


def _sine(freq=1000.0, sr=44100, seconds=1.0, amplitude=0.5):
    n = int(sr * seconds)
    t = np.arange(n) / sr
    return (amplitude * np.sin(2 * np.pi * freq * t)).astype(np.float32), sr


class NoLibrosaGuard(unittest.TestCase):
    def test_librosa_not_imported(self):
        # Checked against the spectrum module's own namespace, not
        # sys.modules — this test file itself imports librosa (for the
        # LibrosaParity drift checks below), which would pollute a
        # sys.modules-based check regardless of what spectrum.py does.
        self.assertNotIn("librosa", vars(spectrum))

    def test_source_has_no_librosa_token(self):
        with open(_SPECTRUM_PATH, "r", encoding="utf-8") as fh:
            source = fh.read()
        self.assertNotIn("librosa", source)


class NoScipyGuard(unittest.TestCase):
    """#665: the get_window → numpy port must leave no scipy behind, so the
    packaged runtime can drop scipy entirely. Mirrors NoLibrosaGuard (#662):
    checked against the module's own namespace (this test file does not import
    scipy, so sys.modules would be a no-op here) and the file's source."""

    def test_scipy_not_imported(self):
        self.assertNotIn("scipy", vars(spectrum))

    def test_source_has_no_scipy_token(self):
        with open(_SPECTRUM_PATH, "r", encoding="utf-8") as fh:
            source = fh.read()
        self.assertNotIn("scipy", source)


class StftShape(unittest.TestCase):
    def test_shape_matches_centered_framing(self):
        y, _sr = _sine()
        S = spectrum._stft_mag(y, 4096, 1024)
        expected_frames = 1 + len(y) // 1024
        self.assertEqual(S.shape, (2049, expected_frames))


@unittest.skipUnless(HAVE_LIBROSA, "librosa not installed — parity check skipped")
class LibrosaParity(unittest.TestCase):
    """Drift guard: the numpy port must numerically match librosa 0.11.0."""

    def setUp(self):
        self.y, self.sr = _sine()

    def test_stft_matches_librosa(self):
        ours = spectrum._stft_mag(self.y, 4096, 1024)
        theirs = np.abs(librosa.stft(self.y, n_fft=4096, hop_length=1024))
        self.assertEqual(ours.shape, theirs.shape)
        np.testing.assert_allclose(ours, theirs, atol=1e-4)

    def test_centroid_matches_librosa(self):
        S = spectrum._stft_mag(self.y, 2048, 512)
        freqs = spectrum._fft_freqs(self.sr, 2048)
        ours = spectrum._spectral_centroid(S, freqs)
        theirs = librosa.feature.spectral_centroid(y=self.y, sr=self.sr)[0]
        np.testing.assert_allclose(ours, theirs, atol=1e-4)

    def test_rolloff_matches_librosa(self):
        S = spectrum._stft_mag(self.y, 2048, 512)
        freqs = spectrum._fft_freqs(self.sr, 2048)
        ours = spectrum._spectral_rolloff(S, freqs, 0.85)
        theirs = librosa.feature.spectral_rolloff(y=self.y, sr=self.sr, roll_percent=0.85)[0]
        np.testing.assert_allclose(ours, theirs, atol=1e-4)

    def test_flatness_matches_librosa(self):
        S = spectrum._stft_mag(self.y, 4096, 1024)
        ours = spectrum._spectral_flatness(S)
        theirs = librosa.feature.spectral_flatness(S=S)[0]
        np.testing.assert_allclose(ours, theirs, atol=1e-4)

    def test_rms_matches_librosa(self):
        frame_length = max(1, int(self.sr * 0.1))
        hop_length = max(1, frame_length // 2)
        ours = spectrum._rms_frames(self.y, frame_length, hop_length)
        theirs = librosa.feature.rms(y=self.y, frame_length=frame_length, hop_length=hop_length)[0]
        np.testing.assert_allclose(ours, theirs, atol=1e-4)


class CentroidSanity(unittest.TestCase):
    def test_pure_tone_centroid_near_tone_frequency(self):
        y, sr = _sine(freq=1000.0)
        S = spectrum._stft_mag(y, 2048, 512)
        freqs = spectrum._fft_freqs(sr, 2048)
        centroid = spectrum._spectral_centroid(S, freqs)
        self.assertAlmostEqual(float(np.mean(centroid)), 1000.0, delta=25.0)


class RolloffSanity(unittest.TestCase):
    def test_pure_tone_rolloff_within_one_bin(self):
        y, sr = _sine(freq=1000.0)
        S = spectrum._stft_mag(y, 2048, 512)
        freqs = spectrum._fft_freqs(sr, 2048)
        rolloff = spectrum._spectral_rolloff(S, freqs, 0.85)
        bin_hz = sr / 2048.0  # ~21.5 Hz
        self.assertAlmostEqual(float(np.mean(rolloff)), 1000.0, delta=bin_hz)


class DigitalSilence(unittest.TestCase):
    def test_zero_power_bands_hit_floor(self):
        freqs = spectrum._fft_freqs(44100, 4096)
        mean_power = np.zeros(freqs.shape[0])
        for _name, lo, hi in spectrum.BANDS:
            self.assertEqual(
                spectrum.compute_band_energy(mean_power, freqs, float(lo), float(hi)),
                spectrum.SILENCE_FLOOR_DB,
            )

    @unittest.skipUnless(HAVE_SOUNDFILE, "soundfile not installed")
    def test_end_to_end_silence_wav_hits_floor(self):
        y = np.zeros(44100, dtype=np.float32)
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "zeros.wav")
            sf.write(path, y, 44100)
            out = subprocess.run(
                [sys.executable, _SPECTRUM_PATH, path],
                capture_output=True, text=True, check=True,
            )
            result = json.loads(out.stdout)
            for value in result["bands"].values():
                self.assertEqual(value, spectrum.SILENCE_FLOOR_DB)


class LoadAudio(unittest.TestCase):
    @unittest.skipUnless(HAVE_SOUNDFILE, "soundfile not installed")
    def test_loads_stereo_as_channel_mean_mono(self):
        sr = 44100
        left, _ = _sine(freq=440.0, sr=sr, amplitude=0.4)
        right, _ = _sine(freq=440.0, sr=sr, amplitude=0.2)
        stereo = np.stack([left, right], axis=1)
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "stereo.wav")
            sf.write(path, stereo, sr)
            y, loaded_sr = spectrum._load_audio(path)
        self.assertEqual(loaded_sr, sr)
        self.assertEqual(y.dtype, np.float32)
        np.testing.assert_allclose(y, (left + right) / 2.0, atol=1e-4)

    def test_missing_file_raises(self):
        with self.assertRaises(Exception):
            spectrum._load_audio("/nonexistent/path/does-not-exist.wav")

    @unittest.skipUnless(HAVE_SOUNDFILE and HAVE_FFMPEG, "soundfile+ffmpeg not installed")
    def test_ffmpeg_fallback_decodes_m4a(self):
        # soundfile (libsndfile) can't read m4a/aac — this exercises the
        # subprocess fallback's actual success (decode) path, not just its
        # error path. Uses a committed fixture (not generated at test time,
        # matching the project's other fixtures) so this only depends on
        # ffmpeg's DECODE path — already exercised elsewhere in CI (ebur128
        # fixture tests) — not its AAC ENCODE toolchain, which can be flaky
        # on minimal apt-cached CI runners.
        m4a_path = os.path.join(_HERE, "..", "test-fixtures", "tone.m4a")
        self.assertRaises(Exception, sf.read, m4a_path)  # confirms the fallback is exercised
        y, loaded_sr = spectrum._load_audio(m4a_path)
        self.assertEqual(loaded_sr, 44100)
        self.assertEqual(y.dtype, np.float32)
        self.assertGreater(len(y), 0)
        # 440 Hz tone at 0.5 amplitude: RMS ≈ 0.354 (0.5 / sqrt(2)). Lossy AAC
        # re-encode, so compare RMS level rather than sample-exact.
        self.assertAlmostEqual(
            float(np.sqrt(np.mean(y.astype(np.float64) ** 2))),
            0.5 / np.sqrt(2),
            delta=0.05,
        )

    @unittest.skipUnless(HAVE_FFMPEG, "ffmpeg not installed")
    def test_ffmpeg_fallback_failure_includes_stderr(self):
        # A file soundfile can't read AND ffmpeg can't decode either (not
        # audio at all) — the raised error must carry ffmpeg's actual stderr
        # diagnostic, not just "returned non-zero exit status 1".
        with tempfile.TemporaryDirectory() as tmp:
            bogus_path = os.path.join(tmp, "not-audio.wav")
            with open(bogus_path, "wb") as fh:
                fh.write(b"this is not an audio file at all")
            with self.assertRaises(Exception) as ctx:
                spectrum._load_audio(bogus_path)
        message = str(ctx.exception)
        self.assertIn("ffmpeg could not decode", message)
        self.assertNotIn("no error output from ffmpeg", message)


class DynamicRangeOfZeros(unittest.TestCase):
    def test_zero_signal_dynamic_range_is_zero(self):
        y = np.zeros(44100, dtype=np.float32)
        self.assertEqual(spectrum.compute_dynamic_range(y, 44100), 0.0)

    def test_zero_length_audio_at_odd_frame_length_does_not_crash(self):
        # A header-only/corrupted decode can yield 0 samples. At sr=22050 (a
        # common voice-memo rate), frame_length = int(22050*0.1) = 2205 is
        # odd, so the centered pad lands one sample short of a full window —
        # this used to raise a ValueError out of sliding_window_view instead
        # of the clean 0.0 the empty-rms_frames branch is supposed to give.
        y = np.zeros(0, dtype=np.float32)
        self.assertEqual(spectrum.compute_dynamic_range(y, 22050), 0.0)

    def test_rms_frames_returns_empty_for_zero_length_odd_frame(self):
        rms = spectrum._rms_frames(np.zeros(0, dtype=np.float32), 2205, 1102)
        self.assertEqual(len(rms), 0)


@unittest.skipUnless(HAVE_SOUNDFILE, "soundfile not installed")
class EndToEndJsonShape(unittest.TestCase):
    def test_tone_fixture_output_shape(self):
        fixture = os.path.join(_HERE, "..", "test-fixtures", "tone.wav")
        out = subprocess.run(
            [sys.executable, _SPECTRUM_PATH, fixture],
            capture_output=True, text=True, check=True,
        )
        result = json.loads(out.stdout)

        self.assertEqual(
            set(result["bands"].keys()),
            {"sub_bass", "bass", "low_mid", "mid", "high_mid", "presence", "brilliance"},
        )
        self.assertEqual(len(result["curve"]["freqs"]), 48)
        self.assertEqual(len(result["curve"]["db"]), 48)
        self.assertIn("frames", result)
        self.assertIn("segments", result)
        self.assertIn("content_type", result)
        self.assertIn("spectral_centroid", result)
        self.assertIn("spectral_rolloff_85", result)
        self.assertIn("dynamic_range", result)

        bands = result["bands"]
        mid = bands["mid"]
        for name, value in bands.items():
            if name != "mid":
                self.assertGreater(mid, value + 20)


_LEVELS_PATH = os.path.join(_HERE, "levels.py")


def _run_levels(path, block_frames=None):
    env = dict(os.environ)
    if block_frames is not None:
        env["SB_LEVELS_BLOCK_FRAMES"] = str(block_frames)
    out = subprocess.run(
        [sys.executable, _LEVELS_PATH, path],
        capture_output=True, text=True, env=env,
    )
    return out.returncode, json.loads(out.stdout)


@unittest.skipUnless(HAVE_SOUNDFILE, "soundfile not installed")
class ClipEvents(unittest.TestCase):
    sr = 48000

    def _write(self, tmp, channels):
        path = os.path.join(tmp, "clip.wav")
        sf.write(path, np.stack(channels, axis=1).astype(np.float32), self.sr, subtype="FLOAT")
        return path

    def _noise(self, seconds, amplitude=0.1):
        rng = np.random.default_rng(7)
        return (rng.uniform(-1.0, 1.0, int(seconds * self.sr)) * amplitude).astype(np.float32)

    def test_two_brief_overs_are_two_events_of_three_samples(self):
        y = self._noise(10)
        y[96000:96003] = 1.0
        y[384000:384003] = -1.0
        with tempfile.TemporaryDirectory() as tmp:
            code, clip = _run_levels(self._write(tmp, [y]))
        self.assertEqual(code, 0)
        self.assertEqual(clip["events"], 2)
        self.assertEqual(clip["longestRunSamples"], 3)
        self.assertEqual(clip["totalClippedSamples"], 6)
        self.assertEqual([w["samples"] for w in clip["worst"]], [3, 3])
        self.assertAlmostEqual(clip["worst"][0]["t"], 2.0, places=3)
        self.assertAlmostEqual(clip["worst"][1]["t"], 8.0, places=3)
        self.assertAlmostEqual(clip["durationSeconds"], 10.0, places=3)
        self.assertEqual(clip["sampleRate"], self.sr)

    def test_detects_overs_on_each_channel_before_any_mean(self):
        left = self._noise(2)
        right = -left
        left[1000:1004] = 1.0
        right[1000:1004] = -1.0
        with tempfile.TemporaryDirectory() as tmp:
            code, clip = _run_levels(self._write(tmp, [left, right]))
        self.assertEqual(code, 0)
        self.assertEqual(clip["events"], 1)
        self.assertEqual(clip["longestRunSamples"], 4)

    def test_run_straddling_a_block_boundary_counts_once(self):
        y = self._noise(1)
        y[1022:1027] = 1.0
        with tempfile.TemporaryDirectory() as tmp:
            path = self._write(tmp, [y])
            _, small = _run_levels(path, block_frames=1024)
            _, large = _run_levels(path)
        self.assertEqual(small["events"], 1)
        self.assertEqual(small["longestRunSamples"], 5)
        self.assertEqual(small, large)

    def test_run_spanning_whole_blocks_counts_once(self):
        y = self._noise(1)
        y[1000:5000] = 1.0
        with tempfile.TemporaryDirectory() as tmp:
            _, clip = _run_levels(self._write(tmp, [y]), block_frames=1024)
        self.assertEqual(clip["events"], 1)
        self.assertEqual(clip["longestRunSamples"], 4000)

    def test_sustained_clip_reports_long_run_and_total(self):
        y = self._noise(30)
        y[5 * self.sr:25 * self.sr] = 1.0
        with tempfile.TemporaryDirectory() as tmp:
            _, clip = _run_levels(self._write(tmp, [y]), block_frames=65536)
        self.assertEqual(clip["events"], 1)
        self.assertGreater(clip["totalClippedMs"], 50)
        self.assertAlmostEqual(clip["longestRunMs"], 20000.0, places=3)

    def test_keeps_only_the_longest_worst_events_in_time_order(self):
        y = self._noise(10)
        for i in range(30):
            y[i * 16000:i * 16000 + 1 + (i % 3)] = 1.0
        with tempfile.TemporaryDirectory() as tmp:
            _, clip = _run_levels(self._write(tmp, [y]), block_frames=4096)
        self.assertEqual(clip["events"], 30)
        self.assertEqual(len(clip["worst"]), 20)
        self.assertEqual(sorted(w["samples"] for w in clip["worst"])[0], 2)
        times = [w["t"] for w in clip["worst"]]
        self.assertEqual(times, sorted(times))

    def test_near_full_scale_peak_is_not_an_event(self):
        y = self._noise(2)
        y[500] = 10 ** (-0.3 / 20)
        with tempfile.TemporaryDirectory() as tmp:
            _, clip = _run_levels(self._write(tmp, [y]))
        self.assertEqual(clip["events"], 0)
        self.assertEqual(clip["longestRunSamples"], 0)
        self.assertEqual(clip["worst"], [])

    def test_unreadable_input_prints_error_and_exits_nonzero(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "not-audio.wav")
            with open(path, "wb") as fh:
                fh.write(b"not audio")
            code, out = _run_levels(path)
        self.assertEqual(code, 1)
        self.assertIn("error", out)


if __name__ == "__main__":
    unittest.main()
