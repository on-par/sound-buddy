"""Tests for the App Store submission pack in docs/app-store — run:
python apps/ios/scripts/test_app_store_pack.py

Checks the pack exists, metadata.json fits App Store Connect's field limits,
its URLs are https on soundbuddy.online, and no metadata or review text uses
wording App Review flags: prices, AI claims, SPL / decibel-meter /
hearing-safety claims, "coming soon", competitor names, or purchase words
(guidelines 2.3, 2.3.7, 3.1.1). Stdlib only.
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


def forbidden_terms_in(text: str) -> list[str]:
    hits = [m.group(0) for pattern in FORBIDDEN_PATTERNS for m in re.finditer(pattern, text, re.I)]
    hits += [m.group(0) for pattern in CASE_SENSITIVE_PATTERNS for m in re.finditer(pattern, text)]
    return hits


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


class PackFilesTest(unittest.TestCase):
    def test_every_file_exists_and_is_not_empty(self) -> None:
        for name in REQUIRED_FILES:
            with self.subTest(file=name):
                path = PACK / name
                self.assertTrue(path.is_file(), f"docs/app-store/{name} is missing")
                self.assertTrue(path.read_text().strip(), f"docs/app-store/{name} is empty")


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
