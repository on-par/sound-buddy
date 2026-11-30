"""App Store guards for the SoundBuddy Release sources — run:
python apps/ios/scripts/test_app_store_guards.py

Keeps what App Review and the privacy label rely on true in code:
- no networking API (URLSession, URLRequest, NSURLConnection, WKWebView) in
  Release Swift, so "audio never leaves the device" and "Data Not Collected"
  stay accurate. Web links open in Safari through SwiftUI Link/openURL.

Release sources are apps/ios/SoundBuddy and SoundBuddyKit/Sources with
`#if DEBUG` blocks stripped (see ios_release_sources.py). Stdlib only.
"""

from __future__ import annotations

import re
import unittest

from ios_release_sources import IOS_ROOT, lex_swift, release_sources

FORBIDDEN_NETWORK_APIS = ("URLSession", "URLRequest", "NSURLConnection", "WKWebView")


def network_apis_in(code: str) -> list[str]:
    """Forbidden networking API names used in already-lexed code."""
    return [name for name in FORBIDDEN_NETWORK_APIS if re.search(rf"\b{name}\b", code)]


class NetworkScannerTest(unittest.TestCase):
    def test_flags_each_api_in_code(self) -> None:
        for name in FORBIDDEN_NETWORK_APIS:
            with self.subTest(name=name):
                self.assertEqual(network_apis_in(lex_swift(f"let x = {name}(y)").code), [name])

    def test_ignores_comments_and_strings(self) -> None:
        lexed = lex_swift('// no URLSession here\nlet s = "WKWebView"\n')
        self.assertEqual(network_apis_in(lexed.code), [])


class ReleaseSourceGuardsTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.sources = release_sources()

    def test_scans_a_real_tree(self) -> None:
        self.assertGreater(len(self.sources), 10, "release_sources() found too few files; the scan is broken.")

    def test_no_networking_api_in_release_code(self) -> None:
        offenders = {
            str(path.relative_to(IOS_ROOT)): found
            for path, lexed in self.sources.items()
            if (found := network_apis_in(lexed.code))
        }
        self.assertEqual(
            offenders,
            {},
            "Release Swift must not use networking APIs. Open web pages with SwiftUI Link or "
            "the openURL environment action (Safari), or move the code under #if DEBUG.",
        )


if __name__ == "__main__":
    unittest.main()
