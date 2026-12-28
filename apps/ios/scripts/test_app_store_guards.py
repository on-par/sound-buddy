"""App Store guards for the SoundBuddy Release sources — run:
python apps/ios/scripts/test_app_store_guards.py

Keeps what App Review and the privacy label rely on true in code:
- no networking API (URLSession, URLRequest, NSURLConnection, WKWebView) in
  Release Swift, so analysis stays on the device and "Data Not Collected"
  stays accurate. Web links open in Safari through SwiftUI Link/openURL.
- no local network access either: no `import Network` (or NetworkExtension,
  MultipeerConnectivity) in Release Swift, and no local network key
  (NSLocalNetworkUsageDescription, NSBonjourServices, the multicast
  entitlement) in Info.plist, project.yml, the generated project or an
  entitlements file. The mixing-console link was removed for the 0.9.0
  launch (ADR-0161; archived on branch archive/ios-console).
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
import shutil
import tempfile
import unittest
from pathlib import Path

from ios_release_sources import IOS_ROOT, lex_swift, release_sources, strip_debug_blocks

FORBIDDEN_NETWORK_APIS = ("URLSession", "URLRequest", "NSURLConnection", "WKWebView")
# Frameworks that talk to devices on the local network.
FORBIDDEN_NETWORK_MODULES = ("Network", "NetworkExtension", "MultipeerConnectivity")
# Info.plist keys and the entitlement that make iOS ask for (or allow) local
# network access.
LOCAL_NETWORK_KEYS = (
    "NSLocalNetworkUsageDescription",
    "NSBonjourServices",
    "com.apple.developer.networking.multicast",
)
INFO_PLIST = IOS_ROOT / "SoundBuddy" / "Info.plist"
PROJECT_YML = IOS_ROOT / "project.yml"
PBXPROJ = IOS_ROOT / "SoundBuddy.xcodeproj" / "project.pbxproj"
# Build output and package checkouts are not project configuration.
_SKIPPED_DIRS = frozenset({".build", "build", "DerivedData"})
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

_URL = re.compile(r"\b(?:https?|ftp|wss?)://([^/\s\"\\)]+)", re.I)


def purchase_words_in(text: str) -> list[str]:
    found = [match.group(0) for match in _PURCHASE_WORDS.finditer(text)]
    found += [match.group(0) for match in _PRO_WORD.finditer(text)]
    found += [match.group(0).strip() for match in _DOLLAR_AMOUNT.finditer(text)]
    return found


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
    return lex_swift(strip_debug_blocks(path.read_text())).literals


def network_apis_in(code: str) -> list[str]:
    """Forbidden networking API names used in already-lexed code."""
    return [name for name in FORBIDDEN_NETWORK_APIS if re.search(rf"\b{name}\b", code)]


# `import Network`, `@preconcurrency import Network`, `import class Network.NWConnection`.
_IMPORT_KINDS = "typealias|struct|class|enum|protocol|let|var|func"
_IMPORT = re.compile(rf"^\s*(?:@\w+\s+)*import\s+(?:(?:{_IMPORT_KINDS})\s+)?(\w+)", re.M)


def network_imports_in(code: str) -> list[str]:
    """Forbidden local-network modules imported in already-lexed code."""
    return [name for name in _IMPORT.findall(code) if name in FORBIDDEN_NETWORK_MODULES]


def plist_keys(value) -> list[str]:
    """Every dictionary key in a parsed plist, at any depth."""
    if isinstance(value, dict):
        return [k for key, v in value.items() for k in (key, *plist_keys(v))]
    if isinstance(value, list):
        return [k for v in value for k in plist_keys(v)]
    return []


def strip_yaml_comments(text: str) -> str:
    """Drop whole-line and trailing `#` comments (project.yml quotes no `#`)."""
    return "\n".join(line.split("#", 1)[0] for line in text.splitlines())


def local_network_keys_in(text: str) -> list[str]:
    return [key for key in LOCAL_NETWORK_KEYS if key in text]


def entitlements_files(root: Path) -> list[Path]:
    return sorted(
        path for path in root.rglob("*.entitlements") if not _SKIPPED_DIRS.intersection(path.relative_to(root).parts)
    )


def local_network_offenders(info_plist: Path, project_yml: Path, pbxproj: Path, root: Path) -> dict[str, list[str]]:
    """Local network keys per project file (file name -> keys). Empty = clean."""
    with info_plist.open("rb") as handle:
        plist = plistlib.load(handle)
    found = {
        info_plist.name: [key for key in plist_keys(plist) if key in LOCAL_NETWORK_KEYS],
        project_yml.name: local_network_keys_in(strip_yaml_comments(project_yml.read_text())),
        pbxproj.name: local_network_keys_in(pbxproj.read_text()),
    }
    for path in entitlements_files(root):
        found[str(path.relative_to(root))] = local_network_keys_in(path.read_text())
    return {name: keys for name, keys in found.items() if keys}


class NetworkScannerTest(unittest.TestCase):
    def test_flags_each_api_in_code(self) -> None:
        for name in FORBIDDEN_NETWORK_APIS:
            with self.subTest(name=name):
                self.assertEqual(network_apis_in(lex_swift(f"let x = {name}(y)").code), [name])

    def test_ignores_comments_and_strings(self) -> None:
        lexed = lex_swift('// no URLSession here\nlet s = "WKWebView"\n')
        self.assertEqual(network_apis_in(lexed.code), [])


class LocalNetworkScannerTest(unittest.TestCase):
    """Seeded fixtures: each way local network access could come back fails."""

    CLEAN_PLIST = {"NSMicrophoneUsageDescription": "mic", "UILaunchScreen": {"UIColorName": "LaunchBackground"}}

    def seed(self, plist: dict, yml: str = "name: SoundBuddy\n", pbx: str = "", entitlements: str | None = None):
        root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, root)
        info = root / "Info.plist"
        with info.open("wb") as handle:
            plistlib.dump(plist, handle)
        (root / "project.yml").write_text(yml)
        (root / "project.pbxproj").write_text(pbx)
        if entitlements is not None:
            (root / "App.entitlements").write_text(entitlements)
        return local_network_offenders(info, root / "project.yml", root / "project.pbxproj", root)

    def test_flags_import_network_in_code(self) -> None:
        for source in (
            "import Network\n",
            "@preconcurrency import Network\n",
            "import class Network.NWConnection\n",
            "  import NetworkExtension\n",
            "import MultipeerConnectivity\n",
        ):
            with self.subTest(source=source):
                self.assertTrue(network_imports_in(lex_swift(source).code), source)

    def test_other_imports_comments_and_debug_blocks_pass(self) -> None:
        for source in (
            "import Foundation\nimport SwiftUI\n",
            "// import Network\n",
            'let s = "import Network"\n',
            "#if DEBUG\nimport Network\n#endif\n",
            "let networkImport = 1\n",
        ):
            with self.subTest(source=source):
                self.assertEqual(network_imports_in(lex_swift(strip_debug_blocks(source)).code), [])

    def test_clean_project_files_pass(self) -> None:
        self.assertEqual(self.seed(self.CLEAN_PLIST), {})

    def test_flags_each_local_network_key_in_info_plist(self) -> None:
        for key, value in (
            ("NSLocalNetworkUsageDescription", "Sound Buddy connects to your mixer."),
            ("NSBonjourServices", ["_osc._udp"]),
        ):
            with self.subTest(key=key):
                self.assertEqual(self.seed({**self.CLEAN_PLIST, key: value}), {"Info.plist": [key]})

    def test_flags_a_nested_plist_key(self) -> None:
        self.assertEqual(
            self.seed({"Outer": [{"NSBonjourServices": ["_x._udp"]}]}), {"Info.plist": ["NSBonjourServices"]}
        )

    def test_flags_local_network_keys_in_project_yml(self) -> None:
        yml = "settings:\n  INFOPLIST_KEY_NSLocalNetworkUsageDescription: Reads your mixer\n"
        self.assertEqual(self.seed(self.CLEAN_PLIST, yml=yml), {"project.yml": ["NSLocalNetworkUsageDescription"]})
        yml = "entitlements:\n  properties:\n    com.apple.developer.networking.multicast: true\n"
        self.assertEqual(
            self.seed(self.CLEAN_PLIST, yml=yml), {"project.yml": ["com.apple.developer.networking.multicast"]}
        )

    def test_a_yml_comment_naming_a_key_passes(self) -> None:
        yml = "name: SoundBuddy # no NSBonjourServices here\n# NSLocalNetworkUsageDescription is gone\n"
        self.assertEqual(self.seed(self.CLEAN_PLIST, yml=yml), {})

    def test_flags_the_generated_project_and_entitlements_files(self) -> None:
        pbx = 'INFOPLIST_KEY_NSLocalNetworkUsageDescription = "x";\n'
        self.assertEqual(self.seed(self.CLEAN_PLIST, pbx=pbx), {"project.pbxproj": ["NSLocalNetworkUsageDescription"]})
        entitlements = "<key>com.apple.developer.networking.multicast</key><true/>"
        self.assertEqual(
            self.seed(self.CLEAN_PLIST, entitlements=entitlements),
            {"App.entitlements": ["com.apple.developer.networking.multicast"]},
        )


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

    def test_no_local_network_import_in_release_code(self) -> None:
        offenders = {
            str(path.relative_to(IOS_ROOT)): found
            for path, lexed in self.sources.items()
            if (found := network_imports_in(lexed.code))
        }
        self.assertEqual(
            offenders,
            {},
            "Release Swift must not import a local network framework: the iOS app has no mixing-console "
            "link (ADR-0161; archived on branch archive/ios-console). Remove the import.",
        )

    def test_no_local_network_key_in_project_files(self) -> None:
        self.assertEqual(
            local_network_offenders(INFO_PLIST, PROJECT_YML, PBXPROJ, IOS_ROOT),
            {},
            "The iOS app must not ask for local network access (ADR-0161; the console link is archived on "
            "branch archive/ios-console). Remove these keys from the files named.",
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
            "Release strings must not sell or steer to a purchase (guidelines 3.1.1/3.1.3). Reword them.",
        )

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
