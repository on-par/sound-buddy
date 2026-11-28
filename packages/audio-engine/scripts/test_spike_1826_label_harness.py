#!/usr/bin/env python3
"""
Unit tests for spike_1826_label_harness.py's pure helpers (#1826).

Run: python3 packages/audio-engine/scripts/test_spike_1826_label_harness.py
Needs numpy only. No YAMNet model, LiteRT, sox, `say`, or probe directory is
required. The one golden DSP check shells out to node + the built
audio-engine dist and is skipped when either is missing.
"""

import json
import math
import os
import shutil
import subprocess
import tempfile
import unittest
import importlib.util

import numpy as np

_HERE = os.path.dirname(__file__)
_spec = importlib.util.spec_from_file_location(
    "spike_1826_label_harness", os.path.join(_HERE, "spike_1826_label_harness.py")
)
spike = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(spike)

TONE_WAV = os.path.join(_HERE, "..", "test-fixtures", "tone.wav")
DIST_INDEX = os.path.join(_HERE, "..", "dist", "index.js")
SINE_CREST_DB = 20 * math.log10(math.sqrt(2))


def block(**overrides):
    base = {name: 1.0 for name in spike.DSP_FEATURES}
    base.update(overrides)
    return base


class SplitTakes(unittest.TestCase):
    def test_deterministic_for_a_seed(self):
        ids = [f"t{i}" for i in range(30)]
        self.assertEqual(spike.split_takes(ids, 1 / 3, 7), spike.split_takes(ids, 1 / 3, 7))

    def test_different_seeds_give_different_splits(self):
        ids = [f"t{i}" for i in range(30)]
        self.assertNotEqual(spike.split_takes(ids, 1 / 3, 1), spike.split_takes(ids, 1 / 3, 2))

    def test_test_fraction_is_respected_and_every_take_assigned_once(self):
        ids = [f"t{i}" for i in range(48)]
        splits = spike.split_takes(ids, 1 / 3, 1826)
        self.assertEqual(set(splits), set(ids))
        self.assertEqual(sum(1 for s in splits.values() if s == "test"), 16)

    def test_duplicate_ids_collapse_to_one_take(self):
        splits = spike.split_takes(["a", "a", "b", "c"], 0.5, 0)
        self.assertEqual(sorted(splits), ["a", "b", "c"])

    def test_always_leaves_at_least_one_train_take(self):
        splits = spike.split_takes(["a", "b"], 0.9, 0)
        self.assertEqual(sorted(splits.values()), ["test", "train"])

    def test_rejects_bad_fraction_with_actionable_message(self):
        with self.assertRaises(ValueError) as ctx:
            spike.split_takes(["a", "b"], 1.0, 0)
        self.assertIn("pass e.g.", str(ctx.exception))

    def test_rejects_single_take(self):
        with self.assertRaises(ValueError) as ctx:
            spike.split_takes(["a"], 0.5, 0)
        self.assertIn("--takes", str(ctx.exception))


class SplitPool(unittest.TestCase):
    def test_pools_are_disjoint_and_complete(self):
        pools = spike.split_pool(spike.VOICES, 1 / 3, 1826)
        self.assertFalse(set(pools["train"]) & set(pools["test"]))
        self.assertEqual(sorted(pools["train"] + pools["test"]), sorted(spike.VOICES))
        self.assertGreaterEqual(len(pools["test"]), 1)


class EncodeLabels(unittest.TestCase):
    def test_ok_is_derived_absence_of_defects(self):
        self.assertEqual(spike.encode_labels("ok"), [0, 0, 0, 0, 1])

    def test_single_defect(self):
        self.assertEqual(spike.encode_labels("harsh"), [0, 1, 0, 0, 0])
        self.assertEqual(spike.encode_labels("boomy"), [0, 0, 0, 1, 0])

    def test_over_compressed_and_harsh_co_occur(self):
        self.assertEqual(spike.encode_labels("over-compressed+harsh"), [1, 1, 0, 0, 0])

    def test_unknown_condition_raises(self):
        with self.assertRaises(ValueError) as ctx:
            spike.encode_labels("muddy")
        self.assertIn("expected one of", str(ctx.exception))

    def test_ok_from_defects(self):
        self.assertEqual(spike.ok_from_defects([0, 0, 0, 0]), 1)
        self.assertEqual(spike.ok_from_defects([0, 0, 1, 0]), 0)


class DspVector(unittest.TestCase):
    def test_block_local_features_average_and_history_features_take_last(self):
        blocks = [block(crestDb=10.0, psrDb=5.0), block(crestDb=20.0, psrDb=7.0)]
        vec = spike.dsp_vector(blocks)
        self.assertAlmostEqual(vec[spike.DSP_FEATURES.index("crestDb")], 15.0)
        self.assertAlmostEqual(vec[spike.DSP_FEATURES.index("psrDb")], 7.0)

    def test_flatness_is_log10_scaled(self):
        vec = spike.dsp_vector([block(spectralFlatness=0.01)])
        self.assertAlmostEqual(vec[spike.DSP_FEATURES.index("spectralFlatness")], -2.0)

    def test_null_blocks_are_skipped_for_block_local_features(self):
        vec = spike.dsp_vector([block(crestDb=None), block(crestDb=12.0)])
        self.assertAlmostEqual(vec[spike.DSP_FEATURES.index("crestDb")], 12.0)

    def test_all_null_feature_encodes_nan(self):
        vec = spike.dsp_vector([block(presenceToBodyDb=None, plrDb=None)])
        self.assertTrue(math.isnan(vec[spike.DSP_FEATURES.index("presenceToBodyDb")]))
        self.assertTrue(math.isnan(vec[spike.DSP_FEATURES.index("plrDb")]))

    def test_empty_blocks_raise(self):
        with self.assertRaises(ValueError):
            spike.dsp_vector([])


class Standardizer(unittest.TestCase):
    def test_nan_is_imputed_to_train_mean(self):
        X = np.array([[1.0, 2.0], [3.0, np.nan], [5.0, 4.0]])
        mean, std = spike.fit_standardizer(X)
        Z = spike.apply_standardizer(X, mean, std)
        self.assertAlmostEqual(mean[1], 3.0)
        self.assertEqual(Z[1, 1], 0.0)

    def test_zero_variance_column_gets_unit_std(self):
        mean, std = spike.fit_standardizer(np.array([[0.0], [0.0], [0.0]]))
        self.assertEqual(std[0], 1.0)

    def test_all_nan_column_imputes_zero(self):
        mean, std = spike.fit_standardizer(np.array([[np.nan], [np.nan]]))
        self.assertEqual(mean[0], 0.0)
        self.assertEqual(std[0], 1.0)


class Logistic(unittest.TestCase):
    def test_learns_a_separable_rule_and_generalizes(self):
        rng = np.random.default_rng(0)
        X = rng.standard_normal((200, 3))
        y = (X[:, 0] - 0.5 * X[:, 2] > 0).astype(float)
        w = spike.fit_logistic(X, y, 1.0, spike.balanced_weights(y))
        Xt = rng.standard_normal((200, 3))
        yt = Xt[:, 0] - 0.5 * Xt[:, 2] > 0
        acc = np.mean((spike.predict_logistic(w, Xt) >= 0.5) == yt)
        self.assertGreater(acc, 0.95)

    def test_strong_l2_shrinks_weights_toward_zero(self):
        rng = np.random.default_rng(1)
        X = rng.standard_normal((100, 2))
        y = (X[:, 0] > 0).astype(float)
        weak = spike.fit_logistic(X, y, 0.01)
        strong = spike.fit_logistic(X, y, 1000.0)
        self.assertLess(abs(strong[0]), abs(weak[0]))

    def test_balanced_weights_equalize_class_mass(self):
        w = spike.balanced_weights([1, 0, 0, 0])
        self.assertAlmostEqual(w[0], 2.0)
        self.assertAlmostEqual(sum(w[1:]), 2.0)

    def test_balanced_weights_single_class_falls_back_to_ones(self):
        self.assertEqual(list(spike.balanced_weights([0, 0, 0])), [1.0, 1.0, 1.0])


class Metrics(unittest.TestCase):
    def test_prf_known_counts(self):
        m = spike.prf([1, 1, 0, 0, 1], [1, 0, 1, 0, 1])
        self.assertAlmostEqual(m["precision"], 2 / 3)
        self.assertAlmostEqual(m["recall"], 2 / 3)
        self.assertAlmostEqual(m["f1"], 2 / 3)
        self.assertEqual(m["support"], 3)

    def test_prf_no_predictions_reports_zero_not_error(self):
        m = spike.prf([1, 0], [0, 0])
        self.assertEqual((m["precision"], m["recall"], m["f1"]), (0.0, 0.0, 0.0))

    def test_oc_harsh_confusion_and_cross_rate(self):
        conds = ["harsh", "harsh", "over-compressed", "over-compressed", "ok"]
        oc = [1, 0, 1, 1, 0]
        harsh = [1, 1, 0, 1, 0]
        table = spike.oc_harsh_confusion(conds, oc, harsh)
        self.assertEqual(table["harsh"], {"neither": 0, "oc-only": 0, "harsh-only": 1, "both": 1})
        self.assertEqual(table["over-compressed"], {"neither": 0, "oc-only": 1, "harsh-only": 0, "both": 1})
        self.assertEqual(table["ok"]["neither"], 1)
        self.assertAlmostEqual(spike.cross_confusion_rate(table), 0.5)

    def test_cross_rate_without_single_defect_rows_is_zero(self):
        self.assertEqual(spike.cross_confusion_rate({"ok": {"neither": 3}}), 0.0)

    def test_best_stump_picks_the_informative_feature_and_direction(self):
        rng = np.random.default_rng(2)
        X = rng.standard_normal((120, 3))
        y = (X[:, 1] < -0.2).astype(int)
        stump = spike.best_stump(X, y, ("a", "b", "c"))
        self.assertEqual((stump["feature"], stump["direction"]), ("b", "<"))
        self.assertGreater(spike.prf(list(y), list(spike.apply_stump(stump, X)))["f1"], 0.9)

    def test_masker_kind_and_recall_by_masker(self):
        clips = [{"params": {"masker": "talker:Fred"}}, {"params": {"masker": "pad"}}, {"params": {}}]
        kinds = [spike.masker_kind(c) for c in clips]
        self.assertEqual(kinds, ["talker", "pad", None])
        out = spike.masked_recall_by_masker(kinds, ["masked", "masked", "ok"], [1, 0, 1])
        self.assertEqual(out, {"pad": {"n": 1, "hit": 0, "recall": 0.0}, "talker": {"n": 1, "hit": 1, "recall": 1.0}})


class SignalHelpers(unittest.TestCase):
    def test_decimate_keeps_passband_and_rejects_alias_band(self):
        t = np.arange(spike.SR) / spike.SR
        low = spike.decimate(np.sin(2 * np.pi * 1000 * t))
        high = spike.decimate(np.sin(2 * np.pi * 12000 * t))
        self.assertEqual(len(low), spike.YAMNET_SR)
        core = slice(200, -200)
        self.assertAlmostEqual(np.sqrt(np.mean(low[core] ** 2)), 1 / math.sqrt(2), places=2)
        self.assertLess(np.sqrt(np.mean(high[core] ** 2)), 0.01)

    def test_normalize_level_hits_target_rms_below_ceiling(self):
        t = np.arange(spike.SR) / spike.SR
        y = spike.normalize_level(0.01 * np.sin(2 * np.pi * 440 * t), -20.0)
        self.assertAlmostEqual(spike.rms_dbfs(y), -20.0, places=3)

    def test_normalize_level_pulls_down_to_peak_ceiling(self):
        x = np.zeros(1000)
        x[0] = 1.0
        y = spike.normalize_level(x, -10.0)
        self.assertAlmostEqual(20 * math.log10(np.max(np.abs(y))), spike.PEAK_CEILING_DBFS, places=6)

    def test_normalize_level_leaves_silence_alone(self):
        self.assertEqual(list(spike.normalize_level(np.zeros(4), -20.0)), [0.0, 0.0, 0.0, 0.0])

    def test_tone_fixture_reads_as_a_sine(self):
        x, rate = spike.read_wav_mono(TONE_WAV)
        self.assertEqual((rate, len(x)), (44100, 44100))
        crest = 20 * math.log10(np.max(np.abs(x)) / np.sqrt(np.mean(x * x)))
        self.assertAlmostEqual(crest, SINE_CREST_DB, delta=0.05)

    def test_wav_round_trip(self):
        x = 0.5 * np.sin(2 * np.pi * 220 * np.arange(4800) / spike.SR)
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "rt.wav")
            spike.write_wav_mono(path, x)
            y, rate = spike.read_wav_mono(path)
        self.assertEqual(rate, spike.SR)
        self.assertLess(np.max(np.abs(x - y)), 1e-4)

    def test_middle_block_is_centered_one_second(self):
        x = np.arange(3 * spike.SR, dtype=float)
        mid = spike.middle_block(x)
        self.assertEqual((len(mid), mid[0]), (spike.SR, float(spike.SR)))


@unittest.skipUnless(shutil.which("node") and os.path.exists(DIST_INDEX), "needs node and a built audio-engine dist")
class GoldenDspFixture(unittest.TestCase):
    def test_real_extractor_on_tone_fixture(self):
        out = subprocess.run(["node", os.path.join(_HERE, "spike_1826_dsp_features.mjs"), "--fixture"],
                             capture_output=True, text=True, check=True)
        result = json.loads(out.stdout)
        features = result["features"]
        self.assertEqual(result["sampleRate"], 44100)
        self.assertAlmostEqual(features["crestDb"], SINE_CREST_DB, delta=0.05)
        self.assertEqual(features["lraDb"], 0)
        self.assertEqual(features["transientDensityPerSec"], 0)
        self.assertLess(features["presenceToBodyDb"], -20)
        vec = spike.dsp_vector([features])
        self.assertEqual(len(vec), len(spike.DSP_FEATURES))


if __name__ == "__main__":
    unittest.main()
