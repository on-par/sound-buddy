"""App Store project-settings guards for SoundBuddy — run:
python apps/ios/scripts/test_app_store_project_settings.py

Pins, in project.yml and in both the Debug and Release configurations of the
generated app target in project.pbxproj:
- SUPPORTS_MAC_DESIGNED_FOR_IPHONE_IPAD and SUPPORTS_XR_DESIGNED_FOR_IPHONE_IPAD
  are NO (v1 is iPhone and iPad only);
- the console-preview compile condition is plumbed through
  $(SOUNDBUDDY_CONSOLE_PREVIEW_CONDITION) and never hard-set, so the default
  archive is the App Store release candidate (ADR-0161 §8 amendment);
and that Info.plist's UILaunchScreen names a dark color from the asset
catalog (no white flash before the dark UI). Stdlib only.
"""

from __future__ import annotations

import json
import plistlib
import re
import unittest
from pathlib import Path

IOS_ROOT = Path(__file__).resolve().parent.parent
PROJECT_YML = IOS_ROOT / "project.yml"
PBXPROJ = IOS_ROOT / "SoundBuddy.xcodeproj" / "project.pbxproj"
INFO_PLIST = IOS_ROOT / "SoundBuddy" / "Info.plist"
ASSETS = IOS_ROOT / "SoundBuddy" / "Assets.xcassets"

APP_BUNDLE_ID = "com.soundbuddy.ios"
DESIGNED_FOR_SETTINGS = ("SUPPORTS_MAC_DESIGNED_FOR_IPHONE_IPAD", "SUPPORTS_XR_DESIGNED_FOR_IPHONE_IPAD")
PREVIEW_VARIABLE = "SOUNDBUDDY_CONSOLE_PREVIEW_CONDITION"
PREVIEW_CONDITION = "SOUNDBUDDY_CONSOLE_PREVIEW"
PREVIEW_CONDITIONS_VALUE = f"$(inherited) $({PREVIEW_VARIABLE})"
# WCAG relative luminance; the app's background (0x0B0C0F) is about 0.004.
# Anything above this would flash noticeably before the dark UI.
MAX_LAUNCH_LUMINANCE = 0.05

_BUILD_CONFIG = re.compile(
    r"isa = XCBuildConfiguration;\s*buildSettings = \{(?P<settings>.*?)\n\t\t\t\};\s*name = (?P<name>\w+);",
    re.S,
)


def app_target_configs(pbxproj: str) -> dict[str, str]:
    """Build-settings text of the app target's configurations, keyed by name."""
    return {
        match.group("name"): match.group("settings")
        for match in _BUILD_CONFIG.finditer(pbxproj)
        if f"PRODUCT_BUNDLE_IDENTIFIER = {APP_BUNDLE_ID};" in match.group("settings")
    }


def pbx_setting(settings: str, key: str) -> str | None:
    match = re.search(rf"\b{key} = (\"[^\"]*\"|[^;]*);", settings)
    return match.group(1).strip('"') if match else None


def yml_setting(text: str, key: str) -> list[str]:
    return [value.strip().strip('"') for value in re.findall(rf"^\s*{key}:\s*(.+?)\s*$", text, re.M)]


def _component(value: str) -> float:
    value = value.strip()
    if value.lower().startswith("0x"):
        return int(value, 16) / 255
    number = float(value)
    return number / 255 if number > 1 else number


def relative_luminance(components: dict[str, str]) -> float:
    def linear(channel: float) -> float:
        return channel / 12.92 if channel <= 0.04045 else ((channel + 0.055) / 1.055) ** 2.4

    r, g, b = (linear(_component(components[key])) for key in ("red", "green", "blue"))
    return 0.2126 * r + 0.7152 * g + 0.0722 * b


class HelpersTest(unittest.TestCase):
    PBX = (
        "\t\tA /* Debug */ = {\n\t\t\tisa = XCBuildConfiguration;\n\t\t\tbuildSettings = {\n"
        "\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = com.soundbuddy.ios;\n"
        '\t\t\t\tSWIFT_ACTIVE_COMPILATION_CONDITIONS = "$(inherited) X";\n'
        "\t\t\t};\n\t\t\tname = Debug;\n\t\t};\n"
        "\t\tB /* Release */ = {\n\t\t\tisa = XCBuildConfiguration;\n\t\t\tbuildSettings = {\n"
        "\t\t\t\tSDKROOT = iphoneos;\n"
        "\t\t\t};\n\t\t\tname = Release;\n\t\t};\n"
    )

    def test_app_target_configs_picks_only_the_app_target(self) -> None:
        configs = app_target_configs(self.PBX)
        self.assertEqual(list(configs), ["Debug"])
        self.assertEqual(pbx_setting(configs["Debug"], "SWIFT_ACTIVE_COMPILATION_CONDITIONS"), "$(inherited) X")
        self.assertIsNone(pbx_setting(configs["Debug"], "SUPPORTS_MAC_DESIGNED_FOR_IPHONE_IPAD"))

    def test_luminance_reads_hex_and_float_components(self) -> None:
        self.assertLess(relative_luminance({"red": "0x0B", "green": "0x0C", "blue": "0x0F"}), MAX_LAUNCH_LUMINANCE)
        self.assertGreater(relative_luminance({"red": "1.000", "green": "1.000", "blue": "1.000"}), 0.99)
        self.assertGreater(relative_luminance({"red": "255", "green": "255", "blue": "255"}), 0.99)


class ProjectSettingsTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.yml = PROJECT_YML.read_text()
        cls.pbx = PBXPROJ.read_text()
        cls.configs = app_target_configs(cls.pbx)

    def test_app_target_has_debug_and_release(self) -> None:
        self.assertEqual(set(self.configs), {"Debug", "Release"})

    def test_designed_for_iphone_ipad_is_off_everywhere(self) -> None:
        for key in DESIGNED_FOR_SETTINGS:
            with self.subTest(key=key):
                self.assertEqual(yml_setting(self.yml, key), ["NO"], f"set {key}: NO on the app target in project.yml")
                for name, settings in self.configs.items():
                    self.assertEqual(
                        pbx_setting(settings, key), "NO", f"{key} in {name}; rerun `cd apps/ios && xcodegen generate`"
                    )

    def test_console_preview_condition_is_plumbed_through_the_variable(self) -> None:
        self.assertEqual(yml_setting(self.yml, "SWIFT_ACTIVE_COMPILATION_CONDITIONS"), [PREVIEW_CONDITIONS_VALUE])
        for name, settings in self.configs.items():
            with self.subTest(config=name):
                self.assertEqual(pbx_setting(settings, "SWIFT_ACTIVE_COMPILATION_CONDITIONS"), PREVIEW_CONDITIONS_VALUE)

    def test_console_preview_is_never_hard_set(self) -> None:
        # The variable must stay undefined so the default archive is the
        # release candidate; only testflight.sh --console-preview defines it.
        for label, text in (("project.yml", self.yml), ("project.pbxproj", self.pbx)):
            with self.subTest(file=label):
                self.assertNotRegex(text, rf"^\s*{PREVIEW_VARIABLE}\s*[:=]", f"{PREVIEW_VARIABLE} is hard-set in {label}")
                conditions = re.findall(r"SWIFT_ACTIVE_COMPILATION_CONDITIONS\s*[:=]\s*([^;\n]+)", text)
                for value in conditions:
                    self.assertNotRegex(value, rf"(?<!\(){PREVIEW_CONDITION}\b(?!_)", f"hard-set condition in {label}")

    def test_launch_screen_is_not_the_generated_white_one(self) -> None:
        self.assertNotIn("UILaunchScreen_Generation", self.yml)


class LaunchScreenTest(unittest.TestCase):
    def test_launch_screen_names_a_dark_catalog_color(self) -> None:
        with INFO_PLIST.open("rb") as handle:
            plist = plistlib.load(handle)
        launch = plist.get("UILaunchScreen")
        self.assertIsInstance(launch, dict, "Info.plist needs a UILaunchScreen dict")
        name = launch.get("UIColorName")
        self.assertTrue(name, "UILaunchScreen needs a UIColorName")
        colorset = ASSETS / f"{name}.colorset" / "Contents.json"
        self.assertTrue(colorset.exists(), f"{name} is not a color set in Assets.xcassets")
        colors = json.loads(colorset.read_text())["colors"]
        self.assertTrue(colors)
        for entry in colors:
            self.assertLess(relative_luminance(entry["color"]["components"]), MAX_LAUNCH_LUMINANCE)


if __name__ == "__main__":
    unittest.main()
