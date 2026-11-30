"""App Store guards for the SoundBuddy Release sources — run:
python apps/ios/scripts/test_app_store_guards.py

Keeps what App Review and the privacy label rely on true in code:
- no networking API (URLSession, URLRequest, NSURLConnection, WKWebView) in
  Release Swift, so "audio never leaves the device" and "Data Not Collected"
  stay accurate. Web links open in Safari through SwiftUI Link/openURL.
- no purchase wording in Release Swift string literals or Info.plist (App
  Store guidelines 3.1.1 and 3.1.3: the iOS app never sells or steers to the
  Mac app): buy, purchase, Pro, license, subscribe/subscription, price,
  trial, upgrade, premium, checkout, Stripe, "coming soon", unlock, or a $
  amount;
- every URL literal in Release Swift points at soundbuddy.online.

Release sources are apps/ios/SoundBuddy and SoundBuddyKit/Sources with
`#if DEBUG` blocks stripped (see ios_release_sources.py). Stdlib only.
"""

from __future__ import annotations

import plistlib
import re
import unittest
from pathlib import Path

from ios_release_sources import IOS_ROOT, lex_swift, release_sources, strip_debug_blocks

FORBIDDEN_NETWORK_APIS = ("URLSession", "URLRequest", "NSURLConnection", "WKWebView")
INFO_PLIST = IOS_ROOT / "SoundBuddy" / "Info.plist"
ALLOWED_URL_HOST = "soundbuddy.online"

# Case-insensitive purchase words. "Pro" is checked separately, case-sensitive,
# so "program" or "proposed" never match.
_PURCHASE_WORDS = re.compile(
    r"(?i)\b(?:buy\w*|purchas\w*|licen[cs]\w*|subscri\w*|prices?|pricing|priced|trials?|upgrad\w*"
    r"|premium|checkout|stripe|unlock\w*)\b|\bcoming\s+soon\b"
)
_PRO_WORD = re.compile(r"\bPRO\b|\bPro\b")
# A dollar amount ("$9", "$ 79", "$9.99"). Swift closure arguments inside
# interpolations (`\($0)`, `$0.word`) are not amounts.
_DOLLAR_AMOUNT = re.compile(r"(?:^|[^\w(\\])\$\s?\d+(?:[.,]\d+)?(?![\w.)])")

# "Unlock to apply/undo" re-arms the console EQ writer (ADR-0161); it is not
# purchase copy and is only reachable with the console flag on. Allowed by
# constant name in ConsoleCoachingMapper.swift, nowhere else.
UNLOCK_ALLOWLIST: dict[str, frozenset[str]] = {
    "ConsoleCoachingMapper.swift": frozenset({"applyLabelDisarmed", "undoLabelDisarmed"}),
}
_STATIC_LET = re.compile(r"^\s*(?:public\s+)?static\s+let\s+(\w+)\s*=")

_URL = re.compile(r"\b(?:https?|ftp|wss?)://([^/\s\"\\)]+)", re.I)


def purchase_words_in(text: str) -> list[str]:
    found = [match.group(0) for match in _PURCHASE_WORDS.finditer(text)]
    found += [match.group(0) for match in _PRO_WORD.finditer(text)]
    found += [match.group(0).strip() for match in _DOLLAR_AMOUNT.finditer(text)]
    return found


def drop_allowlisted_lines(file_name: str, text: str) -> str:
    """Blank `static let <name> = "..."` lines allowlisted for this file."""
    allowed = UNLOCK_ALLOWLIST.get(file_name, frozenset())
    if not allowed:
        return text
    lines = []
    for line in text.splitlines(keepends=True):
        match = _STATIC_LET.match(line)
        lines.append("\n" if match and match.group(1) in allowed else line)
    return "".join(lines)


def url_hosts_in(text: str) -> list[str]:
    return [host.lower() for host in _URL.findall(text)]


def info_plist_strings(value) -> list[str]:
    if isinstance(value, str):
        return [value]
    if isinstance(value, dict):
        return [s for v in value.values() for s in info_plist_strings(v)]
    if isinstance(value, list):
        return [s for v in value for s in info_plist_strings(v)]
    return []


def release_literals(path: Path) -> tuple[str, ...]:
    text = drop_allowlisted_lines(path.name, strip_debug_blocks(path.read_text()))
    return lex_swift(text).literals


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


class PurchaseWordScannerTest(unittest.TestCase):
    def test_flags_each_forbidden_term(self) -> None:
        for text in (
            "Buy now", "Purchase the Mac app", "Go Pro", "PRO", "Enter your license", "Subscribe",
            "subscription", "See pricing", "Low price", "Free trial", "Upgrade", "Premium", "Checkout",
            "Pay with Stripe", "Mac app coming soon", "Unlock everything", "Only $9", "$ 79/yr", "$9.99",
        ):
            with self.subTest(text=text):
                self.assertTrue(purchase_words_in(text), text)

    def test_lookalikes_pass(self) -> None:
        for text in (
            "Proposed", "program", "profile", "Approve", "mix.segment.\\($0.rawValue)",
            "Band \\($0)", "Contrast", "a prolonged tone", "$0.word", "$0)",
        ):
            with self.subTest(text=text):
                self.assertEqual(purchase_words_in(text), [], text)

    def test_allowlist_is_by_constant_name_and_file(self) -> None:
        source = 'public static let applyLabelDisarmed = "Unlock to apply"\nstatic let other = "Unlock it"\n'
        kept = drop_allowlisted_lines("ConsoleCoachingMapper.swift", source)
        self.assertEqual(lex_swift(kept).literals, ("Unlock it",))
        self.assertEqual(drop_allowlisted_lines("Other.swift", source), source)

    def test_url_hosts(self) -> None:
        self.assertEqual(
            url_hosts_in('"https://soundbuddy.online/privacy" "http://Example.com/x" "app-settings:"'),
            ["soundbuddy.online", "example.com"],
        )

    def test_info_plist_strings_flattens_nested_values(self) -> None:
        self.assertEqual(info_plist_strings({"a": "x", "b": {"c": ["y", 1, True]}}), ["x", "y"])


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

    def test_no_purchase_wording_in_release_string_literals(self) -> None:
        offenders = {
            str(path.relative_to(IOS_ROOT)): hits
            for path in self.sources
            if (hits := [w for literal in release_literals(path) for w in purchase_words_in(literal)])
        }
        self.assertEqual(
            offenders,
            {},
            "Release strings must not sell or steer to a purchase (guidelines 3.1.1/3.1.3). Reword them; "
            "'unlock' is allowed only for the console re-arm labels in UNLOCK_ALLOWLIST.",
        )

    def test_unlock_allowlist_still_matches_real_constants(self) -> None:
        mapper = IOS_ROOT / "SoundBuddyKit/Sources/SoundBuddyKit/Console/ConsoleCoachingMapper.swift"
        names = {m.group(1) for line in mapper.read_text().splitlines() if (m := _STATIC_LET.match(line))}
        self.assertLessEqual(UNLOCK_ALLOWLIST["ConsoleCoachingMapper.swift"], names)

    def test_no_purchase_wording_in_info_plist(self) -> None:
        with INFO_PLIST.open("rb") as handle:
            strings = info_plist_strings(plistlib.load(handle))
        hits = [w for text in strings for w in purchase_words_in(text)]
        self.assertEqual(hits, [], "Info.plist strings must not carry purchase wording.")

    def test_url_literals_point_only_at_soundbuddy_online(self) -> None:
        offenders = {
            str(path.relative_to(IOS_ROOT)): bad
            for path in self.sources
            if (bad := [h for lit in release_literals(path) for h in url_hosts_in(lit) if h != ALLOWED_URL_HOST])
        }
        self.assertEqual(offenders, {}, f"Release URL literals must point at {ALLOWED_URL_HOST} only.")


if __name__ == "__main__":
    unittest.main()
