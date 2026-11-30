"""Tests for the SoundBuddy privacy manifest — run:
python apps/ios/scripts/test_privacy_manifest.py

Pins SoundBuddy/PrivacyInfo.xcprivacy (no tracking, no tracking domains, no
collected data, UserDefaults declared with reason CA92.1), checks the
generated project bundles it as a resource, and scans the Release Swift
sources for Apple's required-reason API families: using one without
declaring its category in the manifest fails. Stdlib only.
"""

from __future__ import annotations

import plistlib
import re
import unittest
from pathlib import Path

from ios_release_sources import IOS_ROOT, lex_swift, release_sources, strip_debug_blocks

MANIFEST = IOS_ROOT / "SoundBuddy" / "PrivacyInfo.xcprivacy"
PBXPROJ = IOS_ROOT / "SoundBuddy.xcodeproj" / "project.pbxproj"

USER_DEFAULTS = "NSPrivacyAccessedAPICategoryUserDefaults"
# Apple's reason for reading and writing data only this app can access.
USER_DEFAULTS_REASON = "CA92.1"

# Apple's required-reason API families, by manifest category. A pattern match
# in Release code (comments and string literals excluded) needs that category
# declared in PrivacyInfo.xcprivacy.
REQUIRED_REASON_APIS: dict[str, tuple[str, ...]] = {
    USER_DEFAULTS: (r"\bUserDefaults\b", r"\bNSUserDefaults\b", r"@AppStorage\b"),
    "NSPrivacyAccessedAPICategorySystemBootTime": (r"\bsystemUptime\b", r"\bmach_absolute_time\b"),
    "NSPrivacyAccessedAPICategoryFileTimestamp": (
        r"\.creationDate\b",
        r"\.modificationDate\b",
        r"\bfileModificationDate\b",
        r"\bcontentModificationDateKey\b",
        r"\bcreationDateKey\b",
        r"\bgetattrlist\w*\b",
        r"(?<![\w.])[fl]?stat(?:at)?\s*\(",
    ),
    "NSPrivacyAccessedAPICategoryDiskSpace": (
        r"\bvolumeAvailableCapacity\w*\b",
        r"\bvolumeTotalCapacityKey\b",
        r"\bsystemFreeSize\b",
        r"\bsystemSize\b",
        r"(?<![\w.])f?statv?fs\s*\(",
    ),
    "NSPrivacyAccessedAPICategoryActiveKeyboards": (r"\bactiveInputModes\b",),
}


def used_categories(code: str) -> set[str]:
    """Required-reason categories whose APIs appear in already-lexed code."""
    return {
        category
        for category, patterns in REQUIRED_REASON_APIS.items()
        if any(re.search(pattern, code) for pattern in patterns)
    }


def declared_categories(manifest: dict) -> dict[str, list[str]]:
    return {
        entry["NSPrivacyAccessedAPIType"]: list(entry.get("NSPrivacyAccessedAPITypeReasons", []))
        for entry in manifest.get("NSPrivacyAccessedAPITypes", [])
    }


class StripDebugBlocksTest(unittest.TestCase):
    def test_drops_debug_branch_and_keeps_else(self) -> None:
        text = "a\n#if DEBUG\nb\n#else\nc\n#endif\nd\n"
        self.assertEqual(strip_debug_blocks(text), "a\nc\nd\n")

    def test_handles_nesting_inside_and_around_debug(self) -> None:
        text = (
            "top\n"
            "#if canImport(UIKit)\n"
            "  ui\n"
            "  #if DEBUG\n"
            "    #if os(iOS)\n"
            "      debugIOS\n"
            "    #endif\n"
            "    debug\n"
            "  #else\n"
            "    release\n"
            "  #endif\n"
            "  ui2\n"
            "#endif\n"
        )
        self.assertEqual(strip_debug_blocks(text), "top\n  ui\n    release\n  ui2\n")

    def test_other_conditions_keep_every_branch(self) -> None:
        text = "#if SOUNDBUDDY_CONSOLE_PREVIEW\np\n#else\nq\n#endif\n"
        self.assertEqual(strip_debug_blocks(text), "p\nq\n")

    def test_debug_and_x_is_debug_only_but_debug_or_x_is_not(self) -> None:
        self.assertEqual(strip_debug_blocks("#if DEBUG && os(iOS)\nx\n#endif\n"), "")
        self.assertEqual(strip_debug_blocks("#if DEBUG || targetEnvironment(simulator)\nx\n#endif\n"), "x\n")

    def test_elseif_after_debug_is_release_code(self) -> None:
        self.assertEqual(strip_debug_blocks("#if DEBUG\na\n#elseif os(iOS)\nb\n#endif\n"), "b\n")

    def test_directive_mentioned_in_a_comment_is_not_a_directive(self) -> None:
        text = "/// wrapped in `#if DEBUG` elsewhere\nkeep\n"
        self.assertEqual(strip_debug_blocks(text), text)


class LexSwiftTest(unittest.TestCase):
    def test_comments_are_removed_and_literals_collected(self) -> None:
        lexed = lex_swift('let a = "UserDefaults" // UserDefaults\n/* systemUptime /* nested */ */ let b = 1\n')
        self.assertNotIn("UserDefaults", lexed.code)
        self.assertNotIn("systemUptime", lexed.code)
        self.assertIn("let b = 1", lexed.code)
        self.assertEqual(lexed.literals, ("UserDefaults",))

    def test_escapes_and_multiline_strings(self) -> None:
        lexed = lex_swift('x("a \\"q\\" b")\nlet m = """\nline one\n"""\nUserDefaults.standard')
        self.assertEqual(lexed.literals, ('a \\"q\\" b', "\nline one\n"))
        self.assertIn("UserDefaults.standard", lexed.code)


class ScannerTest(unittest.TestCase):
    def test_finds_each_family(self) -> None:
        cases = {
            "UserDefaults.standard.bool(forKey: k)": USER_DEFAULTS,
            "@AppStorage(\"k\") var x = 1": USER_DEFAULTS,
            "ProcessInfo.processInfo.systemUptime": "NSPrivacyAccessedAPICategorySystemBootTime",
            "let t = mach_absolute_time()": "NSPrivacyAccessedAPICategorySystemBootTime",
            "attrs[.modificationDate]": "NSPrivacyAccessedAPICategoryFileTimestamp",
            "stat(path, &info)": "NSPrivacyAccessedAPICategoryFileTimestamp",
            "values.volumeAvailableCapacityForImportantUsage": "NSPrivacyAccessedAPICategoryDiskSpace",
            "statfs(path, &fs)": "NSPrivacyAccessedAPICategoryDiskSpace",
            "UITextInputMode.activeInputModes": "NSPrivacyAccessedAPICategoryActiveKeyboards",
        }
        for code, category in cases.items():
            with self.subTest(code=code):
                self.assertIn(category, used_categories(lex_swift(code).code))

    def test_lookalikes_do_not_match(self) -> None:
        for code in ("let status = phase.status(x)", "self.stat(x)", "updateStatistics()", "isSystemSized"):
            with self.subTest(code=code):
                self.assertEqual(used_categories(lex_swift(code).code), set())


class PrivacyManifestTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        with MANIFEST.open("rb") as handle:
            cls.manifest = plistlib.load(handle)

    def test_no_tracking_and_no_collected_data(self) -> None:
        self.assertIs(self.manifest.get("NSPrivacyTracking"), False)
        self.assertEqual(self.manifest.get("NSPrivacyTrackingDomains"), [])
        self.assertEqual(self.manifest.get("NSPrivacyCollectedDataTypes"), [])

    def test_user_defaults_is_the_one_declared_api_with_ca92_1(self) -> None:
        self.assertEqual(declared_categories(self.manifest), {USER_DEFAULTS: [USER_DEFAULTS_REASON]})

    def test_pbxproj_bundles_the_manifest_as_a_resource(self) -> None:
        pbx = PBXPROJ.read_text()
        self.assertRegex(
            pbx,
            r"/\* PrivacyInfo\.xcprivacy in Resources \*/",
            "PrivacyInfo.xcprivacy must be in the app's Resources build phase; run "
            "`cd apps/ios && xcodegen generate` (or add it under the target's resources in project.yml).",
        )

    def test_every_required_reason_api_in_release_code_is_declared(self) -> None:
        declared = set(declared_categories(self.manifest))
        offenders: dict[str, list[str]] = {}
        for path, lexed in release_sources().items():
            for category in used_categories(lexed.code) - declared:
                offenders.setdefault(category, []).append(str(path.relative_to(IOS_ROOT)))
        self.assertEqual(
            offenders,
            {},
            "Release code uses a required-reason API whose category is not declared in "
            "SoundBuddy/PrivacyInfo.xcprivacy. Declare the category with an approved reason, "
            "or move the call under #if DEBUG.",
        )

    def test_release_code_does_use_user_defaults(self) -> None:
        # Guards the scanner itself: if this ever finds nothing, the scan is broken.
        used = set().union(*(used_categories(lexed.code) for lexed in release_sources().values()))
        self.assertIn(USER_DEFAULTS, used)


if __name__ == "__main__":
    unittest.main()
