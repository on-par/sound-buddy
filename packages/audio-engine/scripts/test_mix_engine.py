#!/usr/bin/env python3
"""
Unit tests for mix_engine.py — the numpy SessionMix renderer shared by
playback.py and bounce.py (ADR-0168, ADR-0173).

Run: python3 packages/audio-engine/scripts/test_mix_engine.py
Requires numpy only.
"""

import os
import json
import math
import unittest
import importlib.util

import numpy as np

_HERE = os.path.dirname(__file__)
_spec = importlib.util.spec_from_file_location("mix_engine", os.path.join(_HERE, "mix_engine.py"))
mix_engine = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(mix_engine)

PARITY_FIXTURE = os.path.join(_HERE, "..", "..", "shared", "src", "mix-model.parity.json")
RT_HALF = math.sqrt(0.5)


def _tracks(*kinds):
    return [{"id": f"t{i + 1}", "label": f"T{i + 1}", "kind": k} for i, k in enumerate(kinds)]


def _strip(track_id, **kw):
    s = {"trackId": track_id, "gainDb": 0, "pan": 0, "mute": False, "solo": False,
         "destination": "main", "sends": [], "inserts": [], "directOut": None}
    s.update(kw)
    return s


def _bus(bus_id, kind, **kw):
    b = {"id": bus_id, "name": bus_id.upper(), "kind": kind, "gainDb": 0, "mute": False,
         "output": "main", "inserts": [], "print": False}
    b.update(kw)
    return b


def _mix(strips, buses=(), **main):
    m = {"gainDb": 0, "mute": False, "output": [0, 1], "inserts": []}
    m.update(main)
    return {"version": 1, "tracks": list(strips), "buses": list(buses), "main": m}


def _const(frames, *values):
    """A (frames, len(values)) block holding each value constant in its column."""
    return np.tile(np.array(values, dtype=np.float32), (frames, 1))


class Parity(unittest.TestCase):
    """The TS mix-model.ts laws, asserted from the same fixture as
    packages/shared/src/mix-model.parity.test.ts."""

    @classmethod
    def setUpClass(cls):
        with open(PARITY_FIXTURE) as f:
            cls.fixture = json.load(f)

    def test_db_to_gain_matches_ts(self):
        tol = self.fixture["tolerance"]
        for case in self.fixture["dbToGain"]:
            self.assertLess(abs(mix_engine.db_to_gain(case["db"]) - case["gain"]), tol, case)

    def test_pan_gains_match_ts(self):
        tol = self.fixture["tolerance"]
        for case in self.fixture["panGains"]:
            left, right = mix_engine.pan_gains(case["pan"])
            self.assertLess(abs(left - case["left"]), tol, case)
            self.assertLess(abs(right - case["right"]), tol, case)


class Laws(unittest.TestCase):
    def test_silence_floor_is_exactly_zero(self):
        self.assertEqual(mix_engine.db_to_gain(-144), 0.0)
        self.assertEqual(mix_engine.db_to_gain(-200), 0.0)


    def test_effective_mutes_is_solo_in_place(self):
        strips = [{"mute": False, "solo": True}, {"mute": False, "solo": False},
                  {"mute": True, "solo": True}]
        self.assertEqual(mix_engine.effective_mutes(strips), [False, True, True])
        self.assertEqual(mix_engine.effective_mutes([{"mute": False, "solo": False}]), [False])


class CompileMix(unittest.TestCase):
    def test_strips_are_aligned_to_manifest_order_by_track_id(self):
        tracks = _tracks("mono", "mono")
        compiled = mix_engine.compile_mix(_mix([_strip("t2", gainDb=-6), _strip("t1")]), tracks)
        self.assertAlmostEqual(compiled["tracks"][0]["gain"], 1.0, places=12)
        self.assertAlmostEqual(compiled["tracks"][1]["gain"], 10 ** (-6 / 20))

    def test_muted_track_compiles_to_zero_gain(self):
        compiled = mix_engine.compile_mix(_mix([_strip("t1", mute=True)]), _tracks("mono"))
        self.assertEqual(compiled["tracks"][0]["gain"], 0.0)

    def test_muted_bus_and_main_compile_to_zero_gain(self):
        compiled = mix_engine.compile_mix(
            _mix([_strip("t1")], [_bus("g", "group", mute=True)], mute=True), _tracks("mono"))
        self.assertEqual(compiled["buses"][0]["gain"], 0.0)
        self.assertEqual(compiled["main"]["gain"], 0.0)

    def test_inserts_are_flagged_not_rendered(self):
        ins = [{"kind": "au", "componentId": "aufx:dcmp:appl", "name": "Comp", "bypass": False}]
        self.assertTrue(mix_engine.compile_mix(_mix([_strip("t1", inserts=ins)]), _tracks("mono"))["hasInserts"])
        self.assertTrue(mix_engine.compile_mix(_mix([_strip("t1")], [_bus("a", "aux", inserts=ins)]), _tracks("mono"))["hasInserts"])
        self.assertTrue(mix_engine.compile_mix(_mix([_strip("t1")], inserts=ins), _tracks("mono"))["hasInserts"])
        self.assertFalse(mix_engine.compile_mix(_mix([_strip("t1")]), _tracks("mono"))["hasInserts"])

    def test_rejects_a_non_v1_mix(self):
        with self.assertRaises(ValueError):
            mix_engine.compile_mix({"version": 2, "tracks": [], "buses": [], "main": {}}, _tracks("mono"))

    def test_rejects_a_missing_strip(self):
        with self.assertRaises(ValueError):
            mix_engine.compile_mix(_mix([_strip("t1")]), _tracks("mono", "mono"))

    def test_rejects_a_track_feeding_an_aux(self):
        with self.assertRaises(ValueError):
            mix_engine.compile_mix(_mix([_strip("t1", destination="a")], [_bus("a", "aux")]), _tracks("mono"))

    def test_rejects_a_track_feeding_an_unknown_bus(self):
        with self.assertRaises(ValueError):
            mix_engine.compile_mix(_mix([_strip("t1", destination="nope")]), _tracks("mono"))

    def test_rejects_a_send_to_a_group(self):
        with self.assertRaises(ValueError):
            mix_engine.compile_mix(
                _mix([_strip("t1", sends=[{"busId": "g", "levelDb": 0, "timing": "post"}])], [_bus("g", "group")]),
                _tracks("mono"))

    def test_rejects_bad_device_channels(self):
        with self.assertRaises(ValueError):
            mix_engine.compile_mix(_mix([_strip("t1")], output=[0, 1, 2]), _tracks("mono"))
        with self.assertRaises(ValueError):
            mix_engine.compile_mix(_mix([_strip("t1", directOut=[-1])]), _tracks("mono"))
        with self.assertRaises(ValueError):
            mix_engine.compile_mix(_mix([_strip("t1")], [_bus("g", "group", output=[])]), _tracks("mono"))

    def test_rejects_duplicate_and_reserved_bus_ids(self):
        with self.assertRaises(ValueError):
            mix_engine.compile_mix(_mix([_strip("t1")], [_bus("g", "group"), _bus("g", "aux")]), _tracks("mono"))
        with self.assertRaises(ValueError):
            mix_engine.compile_mix(_mix([_strip("t1")], [_bus("main", "group")]), _tracks("mono"))


class RequiredChannels(unittest.TestCase):
    def test_counts_main_bus_and_direct_outputs(self):
        tracks = _tracks("mono", "stereo")
        compiled = mix_engine.compile_mix(
            _mix([_strip("t1", directOut=[9]), _strip("t2", destination="g")],
                 [_bus("g", "group", output=[4, 5])]), tracks)
        self.assertEqual(mix_engine.required_channels(compiled), 10)

    def test_main_only_needs_two(self):
        compiled = mix_engine.compile_mix(_mix([_strip("t1")]), _tracks("mono"))
        self.assertEqual(mix_engine.required_channels(compiled), 2)


class RenderMono(unittest.TestCase):
    def _render(self, mix, kinds, blocks, n_out=8):
        compiled = mix_engine.compile_mix(mix, _tracks(*kinds))
        return mix_engine.render_block(compiled, blocks, n_out)

    def test_centre_panned_mono_lands_at_minus_3db_per_side(self):
        out, meters = self._render(_mix([_strip("t1")]), ["mono"], [_const(4, 0.5)])
        self.assertAlmostEqual(float(out[0, 0]), 0.5 * RT_HALF, places=6)
        self.assertAlmostEqual(float(out[0, 1]), 0.5 * RT_HALF, places=6)
        self.assertEqual(float(np.max(np.abs(out[:, 2:]))), 0.0)
        self.assertEqual(meters["main"].shape, (4, 2))

    def test_hard_left_pan(self):
        out, _ = self._render(_mix([_strip("t1", pan=-1)]), ["mono"], [_const(4, 0.5)])
        self.assertAlmostEqual(float(out[0, 0]), 0.5, places=6)
        self.assertAlmostEqual(float(out[0, 1]), 0.0, places=6)

    def test_fader_and_main_gain_multiply(self):
        out, _ = self._render(_mix([_strip("t1", gainDb=-6, pan=-1)], gainDb=-6), ["mono"], [_const(2, 0.5)])
        self.assertAlmostEqual(float(out[0, 0]), 0.5 * 10 ** (-12 / 20), places=6)

    def test_stereo_track_pans_its_sides_with_the_pan_law(self):
        out, _ = self._render(_mix([_strip("t1", pan=1)]), ["stereo"], [_const(2, 0.3, 0.7)])
        self.assertAlmostEqual(float(out[0, 0]), 0.0, places=6)
        self.assertAlmostEqual(float(out[0, 1]), 0.7, places=6)

    def test_solo_in_place_silences_unsoloed_tracks(self):
        out, _ = self._render(
            _mix([_strip("t1", pan=-1, solo=True), _strip("t2", pan=1)]), ["mono", "mono"],
            [_const(2, 0.5), _const(2, 0.5)])
        self.assertAlmostEqual(float(out[0, 0]), 0.5, places=6)
        self.assertAlmostEqual(float(out[0, 1]), 0.0, places=6)

    def test_muted_main_is_silent(self):
        out, _ = self._render(_mix([_strip("t1")], mute=True), ["mono"], [_const(2, 0.5)])
        self.assertEqual(float(np.max(np.abs(out))), 0.0)

    def test_main_on_a_mono_device_channel_is_the_equal_power_sum(self):
        out, _ = self._render(_mix([_strip("t1")], output=[3]), ["mono"], [_const(2, 0.5)])
        self.assertAlmostEqual(float(out[0, 3]), 0.5, places=6)  # centre mono back to unity
        self.assertEqual(float(np.max(np.abs(out[:, :3]))), 0.0)

    def test_direct_out_copies_the_post_fader_signal(self):
        out, _ = self._render(_mix([_strip("t1", gainDb=-6, directOut=[5])], mute=True), ["mono"], [_const(2, 0.5)])
        self.assertAlmostEqual(float(out[0, 5]), 0.5 * 10 ** (-6 / 20), places=6)

    def test_muted_track_drops_its_direct_out(self):
        out, _ = self._render(_mix([_strip("t1", mute=True, directOut=[5])]), ["mono"], [_const(2, 0.5)])
        self.assertEqual(float(np.max(np.abs(out))), 0.0)

    def test_output_is_hard_clipped(self):
        out, _ = self._render(_mix([_strip("t1", gainDb=12, pan=-1)]), ["mono"], [_const(2, 0.9)])
        self.assertEqual(float(out[0, 0]), 1.0)

    def test_ended_tracks_are_padded_with_silence(self):
        out, _ = self._render(
            _mix([_strip("t1", pan=-1), _strip("t2", pan=1)]), ["mono", "mono"],
            [_const(4, 0.5), np.zeros((0, 1), np.float32)])
        self.assertEqual(out.shape, (4, 8))
        self.assertAlmostEqual(float(out[0, 0]), 0.5, places=6)
        self.assertEqual(float(np.max(np.abs(out[:, 1]))), 0.0)

    def test_channels_past_the_stream_width_are_dropped(self):
        out, _ = self._render(_mix([_strip("t1", directOut=[12])]), ["mono"], [_const(2, 0.5)], n_out=2)
        self.assertEqual(out.shape, (2, 2))


class RenderBuses(unittest.TestCase):
    def test_group_sums_its_tracks_and_feeds_main_through_its_fader(self):
        compiled = mix_engine.compile_mix(
            _mix([_strip("t1", pan=-1, destination="g"), _strip("t2", pan=-1, destination="g")],
                 [_bus("g", "group", gainDb=-6)]), _tracks("mono", "mono"))
        out, meters = mix_engine.render_block(compiled, [_const(2, 0.25), _const(2, 0.25)], 2)
        self.assertAlmostEqual(float(out[0, 0]), 0.5 * 10 ** (-6 / 20), places=6)
        self.assertAlmostEqual(float(meters["g"][0, 0]), 0.5 * 10 ** (-6 / 20), places=6)

    def test_group_routed_to_device_channels_bypasses_main(self):
        compiled = mix_engine.compile_mix(
            _mix([_strip("t1", pan=-1, destination="g")], [_bus("g", "group", output=[4, 5])]),
            _tracks("mono"))
        out, _ = mix_engine.render_block(compiled, [_const(2, 0.5)], 8)
        self.assertEqual(float(np.max(np.abs(out[:, :2]))), 0.0)
        self.assertAlmostEqual(float(out[0, 4]), 0.5, places=6)

    def test_post_fader_send_follows_the_fader_and_pan(self):
        sends = [{"busId": "a", "levelDb": 0, "timing": "post"}]
        compiled = mix_engine.compile_mix(
            _mix([_strip("t1", gainDb=-6, pan=-1, sends=sends)], [_bus("a", "aux", output=[2, 3])], mute=True),
            _tracks("mono"))
        out, _ = mix_engine.render_block(compiled, [_const(2, 0.5)], 4)
        self.assertAlmostEqual(float(out[0, 2]), 0.5 * 10 ** (-6 / 20), places=6)
        self.assertAlmostEqual(float(out[0, 3]), 0.0, places=6)

    def test_pre_fader_send_ignores_the_fader_and_pan(self):
        sends = [{"busId": "a", "levelDb": -6, "timing": "pre"}]
        compiled = mix_engine.compile_mix(
            _mix([_strip("t1", gainDb=-144, pan=-1, sends=sends)], [_bus("a", "aux", output=[2, 3])]),
            _tracks("mono"))
        out, _ = mix_engine.render_block(compiled, [_const(2, 0.5)], 4)
        self.assertEqual(float(np.max(np.abs(out[:, :2]))), 0.0)  # fader down: nothing on main
        expected = 0.5 * 10 ** (-6 / 20)  # unpanned: the mono signal on both sides at the send level
        self.assertAlmostEqual(float(out[0, 2]), expected, places=6)
        self.assertAlmostEqual(float(out[0, 3]), expected, places=6)

    def test_muted_track_silences_its_pre_fader_send(self):
        sends = [{"busId": "a", "levelDb": 0, "timing": "pre"}]
        compiled = mix_engine.compile_mix(
            _mix([_strip("t1", mute=True, sends=sends)], [_bus("a", "aux", output=[2, 3])]), _tracks("mono"))
        out, _ = mix_engine.render_block(compiled, [_const(2, 0.5)], 4)
        self.assertEqual(float(np.max(np.abs(out))), 0.0)

    def test_aux_return_to_main(self):
        sends = [{"busId": "a", "levelDb": 0, "timing": "post"}]
        compiled = mix_engine.compile_mix(
            _mix([_strip("t1", pan=-1, gainDb=-144, sends=sends)], [_bus("a", "aux")]), _tracks("mono"))
        out, _ = mix_engine.render_block(compiled, [_const(2, 0.5)], 2)
        # Post-fader with the fader at the floor: nothing reaches the aux either.
        self.assertEqual(float(np.max(np.abs(out))), 0.0)
        sends[0]["timing"] = "pre"
        compiled = mix_engine.compile_mix(
            _mix([_strip("t1", gainDb=-144, sends=sends)], [_bus("a", "aux")]), _tracks("mono"))
        out, _ = mix_engine.render_block(compiled, [_const(2, 0.5)], 2)
        self.assertAlmostEqual(float(out[0, 0]), 0.5, places=6)


class NativeEngineParityRules(unittest.TestCase):
    """ADR-0171 §4: the semantics the native (AVAudioEngine) engine also
    implements, so both engines render the same mix.json identically."""

    def test_rule1_stereo_pan_is_the_pan_law_per_side_centre_is_minus_3db(self):
        compiled = mix_engine.compile_mix(_mix([_strip("t1")]), _tracks("stereo"))
        out, _ = mix_engine.render_block(compiled, [_const(2, 0.4, 0.8)], 2)
        self.assertAlmostEqual(float(out[0, 0]), 0.4 * RT_HALF, places=6)
        self.assertAlmostEqual(float(out[0, 1]), 0.8 * RT_HALF, places=6)
        compiled = mix_engine.compile_mix(_mix([_strip("t1", pan=-0.5)]), _tracks("stereo"))
        left, right = mix_engine.pan_gains(-0.5)
        out, _ = mix_engine.render_block(compiled, [_const(2, 0.4, 0.8)], 2)
        self.assertAlmostEqual(float(out[0, 0]), 0.4 * left, places=6)
        self.assertAlmostEqual(float(out[0, 1]), 0.8 * right, places=6)

    def test_rule2_pre_fader_sends_are_unpanned(self):
        sends = [{"busId": "a", "levelDb": -6, "timing": "pre"}]
        aux = [_bus("a", "aux", output=[2, 3])]
        level = 10 ** (-6 / 20)
        compiled = mix_engine.compile_mix(_mix([_strip("t1", pan=1, sends=sends)], aux, mute=True), _tracks("mono"))
        out, _ = mix_engine.render_block(compiled, [_const(2, 0.5)], 4)
        self.assertAlmostEqual(float(out[0, 2]), 0.5 * level, places=6)  # mono: both sides
        self.assertAlmostEqual(float(out[0, 3]), 0.5 * level, places=6)
        compiled = mix_engine.compile_mix(_mix([_strip("t1", pan=1, sends=sends)], aux, mute=True), _tracks("stereo"))
        out, _ = mix_engine.render_block(compiled, [_const(2, 0.3, 0.7)], 4)
        self.assertAlmostEqual(float(out[0, 2]), 0.3 * level, places=6)  # stereo: L→L
        self.assertAlmostEqual(float(out[0, 3]), 0.7 * level, places=6)  # R→R

    def test_rule3_mute_and_solo_silence_pre_and_post_sends(self):
        sends = [{"busId": "a", "levelDb": 0, "timing": "pre"}, {"busId": "b", "levelDb": 0, "timing": "post"}]
        buses = [_bus("a", "aux", output=[2, 3]), _bus("b", "aux", output=[4, 5])]
        for strips in ([_strip("t1", mute=True, sends=sends)],
                       [_strip("t1", sends=sends), _strip("t2", solo=True)]):
            compiled = mix_engine.compile_mix(_mix(strips, buses), _tracks(*["mono"] * len(strips)))
            blocks = [_const(2, 0.5)] + [np.zeros((2, 1), np.float32)] * (len(strips) - 1)
            out, _ = mix_engine.render_block(compiled, blocks, 6)
            self.assertEqual(float(np.max(np.abs(out[:, 2:]))), 0.0)

    def test_rule4_a_bus_on_device_channels_does_not_reach_main(self):
        sends = [{"busId": "a", "levelDb": 0, "timing": "post"}]
        compiled = mix_engine.compile_mix(
            _mix([_strip("t1", pan=-1, destination="g", sends=sends)],
                 [_bus("g", "group", output=[2, 3]), _bus("a", "aux", output=[4, 5])]), _tracks("mono"))
        out, meters = mix_engine.render_block(compiled, [_const(2, 0.5)], 6)
        self.assertEqual(float(np.max(np.abs(out[:, :2]))), 0.0)
        self.assertEqual(float(np.max(np.abs(meters["main"]))), 0.0)
        self.assertAlmostEqual(float(out[0, 2]), 0.5, places=6)
        self.assertAlmostEqual(float(out[0, 4]), 0.5, places=6)

    def test_rule5_no_latency_compensation_output_is_sample_aligned(self):
        ramp = np.arange(8, dtype=np.float32).reshape(8, 1) / 10
        sends = [{"busId": "a", "levelDb": 0, "timing": "pre"}]
        compiled = mix_engine.compile_mix(
            _mix([_strip("t1", pan=-1, sends=sends)], [_bus("a", "aux", output=[2, 3])]), _tracks("mono"))
        out, _ = mix_engine.render_block(compiled, [ramp], 4)
        np.testing.assert_allclose(out[:, 0], ramp[:, 0], atol=1e-6)  # no delay on main
        np.testing.assert_allclose(out[:, 2], ramp[:, 0], atol=1e-6)  # nor on the aux


class Fold(unittest.TestCase):
    def test_fold_sends_every_device_output_into_main_on_0_1(self):
        compiled = mix_engine.compile_mix(
            _mix([_strip("t1", pan=-1, destination="g", directOut=[9])],
                 [_bus("g", "group", output=[6, 7])], output=[4, 5]), _tracks("mono"))
        folded = mix_engine.fold_to_stereo(compiled)
        self.assertEqual(mix_engine.required_channels(folded), 2)
        out, _ = mix_engine.render_block(folded, [_const(2, 0.5)], 2)
        self.assertAlmostEqual(float(out[0, 0]), 0.5, places=6)  # once: the direct out is dropped
        # the original is untouched
        self.assertEqual(mix_engine.required_channels(compiled), 10)


class Levels(unittest.TestCase):
    def test_bus_levels_cover_main_and_every_bus(self):
        compiled = mix_engine.compile_mix(
            _mix([_strip("t1", pan=-1, destination="g")], [_bus("g", "group")]), _tracks("mono"))
        _out, meters = mix_engine.render_block(compiled, [_const(4, 0.5)], 2)
        levels = mix_engine.bus_levels(compiled, meters)
        self.assertEqual([l["id"] for l in levels], ["main", "g"])
        self.assertEqual(levels[1]["name"], "G")
        self.assertAlmostEqual(levels[0]["peak"], 20 * math.log10(0.5), places=4)
        self.assertFalse(levels[0]["clipping"])

    def test_silent_bus_reads_the_floor(self):
        compiled = mix_engine.compile_mix(_mix([_strip("t1")], [_bus("a", "aux")]), _tracks("mono"))
        _out, meters = mix_engine.render_block(compiled, [_const(4, 0.5)], 2)
        levels = mix_engine.bus_levels(compiled, meters)
        self.assertLess(levels[1]["peak"], -200)


class LoadMixFile(unittest.TestCase):
    def test_reads_json_from_disk(self):
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "mix.json")
            with open(path, "w") as f:
                json.dump(_mix([_strip("t1")]), f)
            self.assertEqual(mix_engine.load_mix_file(path)["version"], 1)

    def test_unreadable_file_raises_value_error(self):
        with self.assertRaises(ValueError):
            mix_engine.load_mix_file("/nonexistent/mix.json")

    def test_default_mix_routes_every_track_to_main(self):
        mix = mix_engine.default_mix(_tracks("mono", "stereo"))
        compiled = mix_engine.compile_mix(mix, _tracks("mono", "stereo"))
        self.assertEqual([t["dest"] for t in compiled["tracks"]], [-1, -1])
        self.assertEqual(compiled["main"]["output"], [0, 1])


if __name__ == "__main__":
    unittest.main()
