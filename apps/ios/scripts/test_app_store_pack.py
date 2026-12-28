"""Tests for the App Store submission pack in docs/app-store — run:
python apps/ios/scripts/test_app_store_pack.py

Checks the pack exists, metadata.json fits App Store Connect's field limits,
its URLs are https on soundbuddy.online, and no metadata or review text uses
wording App Review flags: prices, AI claims, SPL / decibel-meter /
hearing-safety claims, "coming soon", competitor names, or purchase words
(guidelines 2.3, 2.3.7, 3.1.1). Also checks the pack describes the app as it
is: no console link, console-preview build or Local Network permission, the
feedback email and rating prompt in the review notes, and the version plan
(0.9.0 on TestFlight, 1.0.0 for the App Store) next to the version in
project.yml. Stdlib only.
"""

from __future__ import annotations

import json
import re
import unittest
from pathlib import Path
from urllib.parse import urlparse

REPO_ROOT = Path(__file__).resolve().parents[3]
PACK = REPO_ROOT / "docs" / "app-store"
METADATA = PACK / "metadata.json"
PROJECT_YML = REPO_ROOT / "apps" / "ios" / "project.yml"

# The version plan the pack documents: TESTFLIGHT_VERSION goes to TestFlight
# only, APP_STORE_VERSION is the first one submitted to the App Store.
TESTFLIGHT_VERSION = "0.9.0"
APP_STORE_VERSION = "1.0.0"

REQUIRED_FILES = (
    "README.md",
    "metadata.json",
    "review-notes.md",
    "screenshots.md",
    "capture-screenshots.sh",
    "mac-messaging.md",
)

# App Store Connect limits, in characters.
LIMITS = {
    "name": 30,
    "subtitle": 30,
    "keywords": 100,
    "promotionalText": 170,
    "description": 4000,
    "whatsNew": 4000,
}
REQUIRED_KEYS = (
    "name", "subtitle", "promotionalText", "description", "keywords", "whatsNew",
    "category", "copyright", "supportUrl", "privacyPolicyUrl", "marketingUrl",
)
URL_KEYS = ("supportUrl", "privacyPolicyUrl", "marketingUrl")
ALLOWED_HOST = "soundbuddy.online"

# Case-insensitive patterns for wording that must not appear in metadata or
# the review notes. "AI" and "Pro" are whole words, case-sensitive.
FORBIDDEN_PATTERNS = (
    r"\$\s?\d", r"\bprices?\b", r"\bpricing\b", r"\bfree forever\b",
    r"\bAI[- ]powered\b", r"\bartificial intelligence\b",
    r"\bSPL\b", r"\bdecibel meter\b", r"\bdB meter\b", r"\bsound level meter\b", r"\bhearing\b",
    r"\bcoming soon\b",
    r"\bbuy\w*\b", r"\bunlock\w*\b", r"\blicen[cs]\w*\b", r"\bsubscri\w*\b", r"\bpurchas\w*\b",
    r"\btrials?\b", r"\bpremium\b", r"\bcheckout\b", r"\bstripe\b",
    # Competitors and other apps App Review treats as competitor references.
    r"\bsmaart\b", r"\baudiotools\b", r"\bstudio six\b", r"\bsonarworks\b", r"\bdecibel x\b",
    r"\bspectroid\b", r"\bandroid\b",
)
CASE_SENSITIVE_PATTERNS = (r"\bAI\b", r"\bPro\b", r"\bPRO\b")

# Wording for things the app no longer has: the console link (removed, kept on
# branch archive/ios-console), its tester-only build and its permission.
REMOVED_FEATURE_PATTERNS = (
    r"console[- ]preview", r"SOUNDBUDDY_CONSOLE_PREVIEW", r"\blocal network\b", r"NSLocalNetworkUsageDescription",
    r"\bX32\b", r"\bM32\b", r"\bBehringer\b", r"\bMidas\b", r"Console \(beta\)", r"soundBuddyFeatures",
    r"\brelease[- ]candidate\b", r"\btester build\b",
)


def forbidden_terms_in(text: str) -> list[str]:
    hits = [m.group(0) for pattern in FORBIDDEN_PATTERNS for m in re.finditer(pattern, text, re.I)]
    hits += [m.group(0) for pattern in CASE_SENSITIVE_PATTERNS for m in re.finditer(pattern, text)]
    return hits


def removed_feature_terms_in(text: str) -> list[str]:
    return [m.group(0) for pattern in REMOVED_FEATURE_PATTERNS for m in re.finditer(pattern, text, re.I)]


def marketing_version(project_yml: str) -> str | None:
    match = re.search(r'^\s*MARKETING_VERSION:\s*"?([0-9]+(?:\.[0-9]+)*)"?\s*$', project_yml, re.M)
    return match.group(1) if match else None


def text_fields(metadata: dict) -> str:
    return "\n".join(str(value) for value in metadata.values())


class ForbiddenTermsHelperTest(unittest.TestCase):
    def test_flags_each_kind(self) -> None:
        for text in (
            "Only $4.99", "AI-powered EQ", "uses AI", "an SPL meter", "a decibel meter", "protect your hearing",
            "Mac app coming soon", "Buy the Mac app", "Go Pro", "license key", "subscription", "like Smaart",
            "free trial", "unlock more",
        ):
            with self.subTest(text=text):
                self.assertTrue(forbidden_terms_in(text), text)

    def test_ordinary_words_pass(self) -> None:
        for text in ("Process audio on the device", "approve", "said", "maintain", "proposed move", "dBFS"):
            with self.subTest(text=text):
                self.assertEqual(forbidden_terms_in(text), [], text)


class RemovedFeatureTermsHelperTest(unittest.TestCase):
    def test_flags_each_kind(self) -> None:
        for text in (
            "testflight.sh --console-preview", "a console preview build", "SOUNDBUDDY_CONSOLE_PREVIEW_CONDITION",
            "The Local Network prompt", "NSLocalNetworkUsageDescription", "Behringer X32", "Midas M32",
            "Console (beta)", "-soundBuddyFeatures none", "the release-candidate build", "a TestFlight tester build",
        ):
            with self.subTest(text=text):
                self.assertTrue(removed_feature_terms_in(text), text)

    def test_ordinary_words_pass(self) -> None:
        for text in ("App Store Connect", "the person at the mixer", "TestFlight testers", "works without a network connection"):
            with self.subTest(text=text):
                self.assertEqual(removed_feature_terms_in(text), [], text)


class MarketingVersionHelperTest(unittest.TestCase):
    def test_reads_quoted_and_bare_versions(self) -> None:
        self.assertEqual(marketing_version('    MARKETING_VERSION: "0.9.0"\n'), "0.9.0")
        self.assertEqual(marketing_version("    MARKETING_VERSION: 1.0.0\n"), "1.0.0")

    def test_missing_version_is_none(self) -> None:
        self.assertIsNone(marketing_version('    CURRENT_PROJECT_VERSION: "1"\n'))


class PackFilesTest(unittest.TestCase):
    def test_every_file_exists_and_is_not_empty(self) -> None:
        for name in REQUIRED_FILES:
            with self.subTest(file=name):
                path = PACK / name
                self.assertTrue(path.is_file(), f"docs/app-store/{name} is missing")
                self.assertTrue(path.read_text().strip(), f"docs/app-store/{name} is empty")

    def test_no_file_describes_a_removed_feature(self) -> None:
        for name in REQUIRED_FILES:
            with self.subTest(file=name):
                self.assertEqual(removed_feature_terms_in((PACK / name).read_text()), [])


class VersionPlanTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.readme = " ".join((PACK / "README.md").read_text().split())
        cls.version = marketing_version(PROJECT_YML.read_text())

    def test_project_version_is_one_the_pack_documents(self) -> None:
        self.assertIn(
            self.version, (TESTFLIGHT_VERSION, APP_STORE_VERSION),
            "apps/ios/project.yml MARKETING_VERSION changed: update the version plan in docs/app-store/README.md",
        )

    def test_readme_says_the_testflight_version_is_testflight_only(self) -> None:
        self.assertIn(TESTFLIGHT_VERSION, self.readme)
        self.assertRegex(self.readme, rf"{re.escape(TESTFLIGHT_VERSION)}[^.]*TestFlight only")

    def test_readme_documents_the_app_store_version_bump_as_a_release_step(self) -> None:
        for needle in (APP_STORE_VERSION, "MARKETING_VERSION", "xcodegen generate", "apps/ios/scripts/testflight.sh"):
            with self.subTest(needle=needle):
                self.assertIn(needle, self.readme)
        bump, generate, archive, submit = (
            self.readme.find(step)
            for step in ("Set `MARKETING_VERSION`", "xcodegen generate", "Make a new archive", "Submit for review")
        )
        self.assertTrue(-1 < bump < generate < archive < submit, "bump, generate, archive, submit, in that order")


class AppPrivacyTest(unittest.TestCase):
    def test_readme_keeps_data_not_collected_and_explains_the_feedback_email(self) -> None:
        readme = " ".join((PACK / "README.md").read_text().split())
        self.assertIn("Data Not Collected", readme)
        self.assertRegex(readme, r"Send feedback[^.]*Mail")


class ReviewNotesTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.notes = " ".join((PACK / "review-notes.md").read_text().split())

    def test_describe_the_feedback_email_and_the_rating_prompt(self) -> None:
        self.assertIn("Send feedback", self.notes)
        self.assertIn("support@soundbuddy.online", self.notes)
        self.assertRegex(self.notes, r"rating prompt")

    def test_say_the_app_talks_to_no_other_device(self) -> None:
        self.assertIn("does not connect to or control any other device", self.notes)
        self.assertIn("Microphone only", self.notes)


class MetadataTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.metadata = json.loads(METADATA.read_text())

    def test_has_every_key_as_a_non_empty_string(self) -> None:
        for key in REQUIRED_KEYS:
            with self.subTest(key=key):
                self.assertIsInstance(self.metadata.get(key), str)
                self.assertTrue(self.metadata[key].strip(), key)

    def test_fields_fit_app_store_connect_limits(self) -> None:
        for key, limit in LIMITS.items():
            with self.subTest(key=key):
                self.assertLessEqual(len(self.metadata[key]), limit, f"{key} is over {limit} characters")

    def test_keywords_are_comma_separated_without_empty_entries(self) -> None:
        keywords = self.metadata["keywords"].split(",")
        self.assertTrue(all(k.strip() == k and k for k in keywords), "no spaces around commas, no empty keywords")
        self.assertEqual(len(keywords), len(set(k.lower() for k in keywords)), "duplicate keyword")

    def test_urls_are_https_on_soundbuddy_online(self) -> None:
        for key in URL_KEYS:
            with self.subTest(key=key):
                url = urlparse(self.metadata[key])
                self.assertEqual(url.scheme, "https")
                self.assertEqual(url.hostname, ALLOWED_HOST)
                self.assertNotIn("download", url.path)
        self.assertEqual(urlparse(self.metadata["privacyPolicyUrl"]).path.rstrip("/"), "/privacy")
        self.assertEqual(urlparse(self.metadata["supportUrl"]).path.rstrip("/"), "/support")

    def test_metadata_has_no_forbidden_terms(self) -> None:
        self.assertEqual(forbidden_terms_in(text_fields(self.metadata)), [])

    def test_review_notes_have_no_forbidden_terms(self) -> None:
        self.assertEqual(forbidden_terms_in((PACK / "review-notes.md").read_text()), [])


if __name__ == "__main__":
    unittest.main()
