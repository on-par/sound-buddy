#!/usr/bin/env python3
"""
Unit tests for input_volume.py's CoreAudio input-volume logic.

Run: python3 packages/audio-engine/scripts/test_input_volume.py
Every test drives a stubbed CoreAudio layer (FakeCoreAudio below), so no real
hardware is read or changed. test_stream.py imports these cases too, so CI's
existing stream.py step runs them without a workflow change.
"""

import io
import os
import sys
import json
import unittest
import importlib.util
import contextlib

_HERE = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location("input_volume", os.path.join(_HERE, "input_volume.py"))
input_volume = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(input_volume)


class FakeDevice:
    def __init__(self, name, has_input=True, volumes=None, settable=True):
        self.name = name
        self.has_input = has_input
        # element -> scalar; element 0 is the main element.
        self.volumes = dict(volumes or {})
        self.settable = settable


class FakeCoreAudio:
    """The CoreAudio surface input_volume.py needs, backed by plain dicts."""

    def __init__(self, devices, default_input=None, fail_set_status=None, fail_get_status=None):
        self.devices = devices  # id -> FakeDevice
        self.default_input = default_input
        self.fail_set_status = fail_set_status
        self.fail_get_status = fail_get_status
        self.set_calls = []

    def default_input_device(self):
        return self.default_input

    def device_ids(self):
        return list(self.devices)

    def device_name(self, dev):
        return self.devices[dev].name

    def has_input(self, dev):
        return self.devices[dev].has_input

    def has_volume(self, dev, element):
        return element in self.devices[dev].volumes

    def is_volume_settable(self, dev, element):
        return self.devices[dev].settable

    def get_volume(self, dev, element):
        if self.fail_get_status is not None:
            raise input_volume.CoreAudioError("AudioObjectGetPropertyData", self.fail_get_status)
        return self.devices[dev].volumes[element]

    def set_volume(self, dev, element, value):
        if self.fail_set_status is not None:
            raise input_volume.CoreAudioError("AudioObjectSetPropertyData", self.fail_set_status)
        self.set_calls.append((dev, element, value))
        self.devices[dev].volumes[element] = value


def usb_rig():
    return FakeCoreAudio({
        73: FakeDevice("MacBook Pro Speakers", has_input=False, volumes={0: 0.5}),
        94: FakeDevice("USB Audio Device", volumes={0: 0.8}),
        95: FakeDevice("Stereo Interface", volumes={1: 0.4, 2: 0.6}),
        96: FakeDevice("Fixed Gain Mic", volumes={}),
        97: FakeDevice("Locked Mic", volumes={0: 0.7}, settable=False),
    }, default_input=94)


class FourCC(unittest.TestCase):
    def test_volume_scalar_and_input_scope_codes(self):
        # 'volm' and 'inpt' as big-endian UInt32, per CoreAudio's headers.
        self.assertEqual(input_volume.fourcc("volm"), 0x766F6C6D)
        self.assertEqual(input_volume.fourcc("inpt"), 0x696E7074)


class ResolveDevice(unittest.TestCase):
    def test_empty_name_uses_default_input(self):
        self.assertEqual(input_volume.resolve_device(usb_rig(), ""), 94)

    def test_exact_name_match(self):
        self.assertEqual(input_volume.resolve_device(usb_rig(), "Stereo Interface"), 95)

    def test_case_insensitive_fallback(self):
        self.assertEqual(input_volume.resolve_device(usb_rig(), "usb audio device"), 94)

    def test_output_only_device_is_never_matched(self):
        self.assertIsNone(input_volume.resolve_device(usb_rig(), "MacBook Pro Speakers"))

    def test_unknown_name_is_none(self):
        self.assertIsNone(input_volume.resolve_device(usb_rig(), "Nope"))


class ReadState(unittest.TestCase):
    def test_main_element_volume_is_read(self):
        state = input_volume.read_state(usb_rig(), 94)
        self.assertEqual(state["name"], "USB Audio Device")
        self.assertEqual(state["id"], 94)
        self.assertTrue(state["settable"])
        self.assertAlmostEqual(state["volume"], 0.8, places=6)

    def test_per_channel_elements_when_main_absent(self):
        state = input_volume.read_state(usb_rig(), 95)
        self.assertTrue(state["settable"])
        self.assertAlmostEqual(state["volume"], 0.5, places=6)  # mean of 0.4/0.6

    def test_device_without_volume_is_not_settable(self):
        state = input_volume.read_state(usb_rig(), 96)
        self.assertFalse(state["settable"])
        self.assertIsNone(state["volume"])

    def test_read_only_volume_is_not_settable(self):
        state = input_volume.read_state(usb_rig(), 97)
        self.assertFalse(state["settable"])
        self.assertAlmostEqual(state["volume"], 0.7, places=6)


class SetVolume(unittest.TestCase):
    def test_sets_main_element_then_reads_back(self):
        ca = usb_rig()
        state = input_volume.set_volume(ca, 94, 0.25)
        self.assertEqual(ca.set_calls, [(94, 0, 0.25)])
        self.assertAlmostEqual(state["volume"], 0.25, places=6)

    def test_sets_every_channel_element_when_main_absent(self):
        ca = usb_rig()
        input_volume.set_volume(ca, 95, 0.3)
        self.assertEqual(ca.set_calls, [(95, 1, 0.3), (95, 2, 0.3)])

    def test_value_is_clamped_to_unit_range(self):
        ca = usb_rig()
        input_volume.set_volume(ca, 94, 1.7)
        input_volume.set_volume(ca, 94, -0.2)
        self.assertEqual([c[2] for c in ca.set_calls], [1.0, 0.0])

    def test_unsettable_device_raises(self):
        with self.assertRaises(input_volume.NotSettable):
            input_volume.set_volume(usb_rig(), 96, 0.5)
        with self.assertRaises(input_volume.NotSettable):
            input_volume.set_volume(usb_rig(), 97, 0.5)


def run_cli(argv, ca):
    err = io.StringIO()
    with contextlib.redirect_stderr(err):
        result = input_volume.run(argv, ca)
    return result, err.getvalue()


class Cli(unittest.TestCase):
    def test_get_default_device(self):
        result, _ = run_cli(["get"], usb_rig())
        self.assertEqual(result["name"], "USB Audio Device")
        self.assertTrue(result["settable"])

    def test_get_named_device(self):
        result, _ = run_cli(["get", "Fixed Gain Mic"], usb_rig())
        self.assertEqual(result["id"], 96)
        self.assertFalse(result["settable"])

    def test_set_named_device(self):
        ca = usb_rig()
        result, _ = run_cli(["set", "0.5", "USB Audio Device"], ca)
        self.assertAlmostEqual(result["volume"], 0.5, places=6)
        self.assertEqual(ca.set_calls, [(94, 0, 0.5)])

    def test_unknown_device_reports_error(self):
        result, err = run_cli(["get", "Nope"], usb_rig())
        self.assertIn("error", result)
        self.assertIn("Nope", err)

    def test_set_on_unsettable_device_reports_its_state_not_an_error(self):
        # The app moves such a device to the software trim; no error line.
        result, err = run_cli(["set", "0.5", "Fixed Gain Mic"], usb_rig())
        self.assertNotIn("error", result)
        self.assertFalse(result["settable"])
        self.assertEqual(result["id"], 96)
        self.assertIn("device=96", err)
        self.assertIn("status=not-settable", err)

    def test_coreaudio_failure_reports_status_and_device_id(self):
        ca = usb_rig()
        ca.fail_set_status = -50
        result, err = run_cli(["set", "0.5", "USB Audio Device"], ca)
        self.assertEqual(result["status"], -50)
        self.assertEqual(result["id"], 94)
        self.assertIn("device=94", err)
        self.assertIn("status=-50", err)
        # The OSStatus goes to the log and the status field, never the message.
        self.assertNotIn("-50", result["error"])
        self.assertNotIn("OSStatus", result["error"])

    def test_coreaudio_read_failure_uses_the_read_message_not_the_change_one(self):
        ca = usb_rig()
        ca.fail_get_status = -66
        read, err = run_cli(["get", "USB Audio Device"], ca)
        self.assertEqual(read["status"], -66)
        self.assertIn("status=-66", err)
        self.assertNotIn("-66", read["error"])
        self.assertNotIn("OSStatus", read["error"])
        ca = usb_rig()
        ca.fail_set_status = -50
        change, _ = run_cli(["set", "0.5", "USB Audio Device"], ca)
        self.assertNotEqual(read["error"], change["error"])

    def test_bad_arguments_report_usage(self):
        for argv in ([], ["set"], ["set", "loud"], ["frobnicate"]):
            result, _ = run_cli(argv, usb_rig())
            self.assertIn("error", result, argv)

    def test_bad_arguments_are_logged(self):
        _, err = run_cli(["set", "loud"], usb_rig())
        self.assertIn("input_volume:", err)

    def test_non_finite_volume_is_refused_and_never_set(self):
        for value in ("nan", "inf", "-inf"):
            ca = usb_rig()
            result, err = run_cli(["set", value, "USB Audio Device"], ca)
            self.assertIn("error", result, value)
            self.assertEqual(ca.set_calls, [], value)
            self.assertIn("input_volume:", err)

    def test_no_default_input_reports_it_plainly(self):
        ca = usb_rig()
        ca.default_input = None
        result, err = run_cli(["get"], ca)
        self.assertIn("default input", result["error"])
        self.assertNotIn("''", result["error"])
        self.assertIn("device=none", err)

    def test_coreaudio_that_will_not_load_reports_json(self):
        def broken():
            raise OSError(2, "no such framework")
        original = input_volume.CTypesCoreAudio
        input_volume.CTypesCoreAudio = broken
        try:
            out, err = io.StringIO(), io.StringIO()
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                input_volume.main(["get"])
        finally:
            input_volume.CTypesCoreAudio = original
        self.assertIn("error", json.loads(out.getvalue()))
        self.assertIn("errno=2", err.getvalue())

    def test_main_prints_one_json_line(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            input_volume.main(["get"], usb_rig())
        self.assertEqual(json.loads(out.getvalue())["id"], 94)


@unittest.skipUnless(sys.platform == "darwin", "CoreAudio is macOS only")
class CTypesBinding(unittest.TestCase):
    # Loads the frameworks and binds the functions only; it never reads or
    # writes a device property.
    def test_frameworks_load_and_functions_bind(self):
        ca = input_volume.CTypesCoreAudio()
        for fn in ("AudioObjectGetPropertyData", "AudioObjectSetPropertyData",
                   "AudioObjectIsPropertySettable", "AudioObjectHasProperty",
                   "AudioObjectGetPropertyDataSize"):
            self.assertTrue(callable(getattr(ca._ca, fn)))


if __name__ == "__main__":
    unittest.main()
