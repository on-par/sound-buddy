"""Read the Swift that ships in a Release build, for the App Store guard tests.

Stdlib only. Used by test_privacy_manifest.py and test_app_store_guards.py,
which also unit-test these helpers.

"Release sources" are the Swift files under apps/ios/SoundBuddy and
apps/ios/SoundBuddyKit/Sources, with every `#if DEBUG` branch removed (the
`#else` branch of an `#if DEBUG` is kept, and any other `#if` keeps every
branch, which errs toward scanning more code, not less).
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from pathlib import Path

IOS_ROOT = Path(__file__).resolve().parent.parent
RELEASE_SOURCE_DIRS = (
    IOS_ROOT / "SoundBuddy",
    IOS_ROOT / "SoundBuddyKit" / "Sources",
)

_DIRECTIVE = re.compile(r"^\s*#(if|elseif|else|endif)\b(.*)$")


def _is_debug_only(condition: str) -> bool:
    """True when a `#if` condition can only hold in a Debug build."""
    compact = re.sub(r"\s+", "", condition)
    if compact == "DEBUG":
        return True
    if "||" in compact:
        return False
    return "DEBUG" in compact.split("&&")


def strip_debug_blocks(text: str) -> str:
    """Remove lines that compile only under DEBUG. Handles nesting and #else.

    Directive lines themselves are dropped. A `#elseif` after a Debug-only
    `#if` is kept (it is a non-Debug branch).
    """
    # Each frame: (debug_only_if, branch_active).
    stack: list[tuple[bool, bool]] = []
    out: list[str] = []
    for line in text.splitlines(keepends=True):
        match = _DIRECTIVE.match(line)
        if match:
            kind, rest = match.group(1), match.group(2)
            if kind == "if":
                debug_only = _is_debug_only(rest)
                stack.append((debug_only, not debug_only))
            elif kind in ("elseif", "else") and stack:
                debug_only, _ = stack[-1]
                # After a Debug-only `#if`, the other branches are Release code;
                # after any other `#if`, every branch is scanned.
                stack[-1] = (debug_only, True)
            elif kind == "endif" and stack:
                stack.pop()
            continue
        if all(active for _, active in stack):
            out.append(line)
    return "".join(out)


@dataclass(frozen=True)
class Lexed:
    """Swift source split into code (comments and literals blanked) and literals."""

    code: str
    literals: tuple[str, ...]


def lex_swift(text: str) -> Lexed:
    """Separate comments, string literals and code.

    Handles `//` and nested `/* */` comments, `"..."` with escapes, and
    `\"\"\"` multi-line strings. Interpolations stay inside the literal, which
    errs toward flagging more. Raw strings (`#"..."#`) are read as ordinary
    strings; none exist in the app today.
    """
    code: list[str] = []
    literals: list[str] = []
    i, n = 0, len(text)
    while i < n:
        if text.startswith("//", i):
            end = text.find("\n", i)
            i = n if end == -1 else end
        elif text.startswith("/*", i):
            depth, i = 1, i + 2
            while i < n and depth:
                if text.startswith("/*", i):
                    depth, i = depth + 1, i + 2
                elif text.startswith("*/", i):
                    depth, i = depth - 1, i + 2
                else:
                    i += 1
            code.append(" ")
        elif text.startswith('"""', i):
            end = text.find('"""', i + 3)
            end = n if end == -1 else end
            literals.append(text[i + 3 : end])
            code.append('""')
            i = end + 3
        elif text[i] == '"':
            j, buf = i + 1, []
            while j < n and text[j] not in '"\n':
                if text[j] == "\\" and j + 1 < n:
                    buf.append(text[j : j + 2])
                    j += 2
                    continue
                buf.append(text[j])
                j += 1
            literals.append("".join(buf))
            code.append('""')
            i = j + 1
        else:
            code.append(text[i])
            i += 1
    return Lexed(code="".join(code), literals=tuple(literals))


def release_swift_files(dirs: tuple[Path, ...] = RELEASE_SOURCE_DIRS) -> list[Path]:
    files: list[Path] = []
    for folder in dirs:
        files += sorted(folder.rglob("*.swift"))
    return files


def release_sources(dirs: tuple[Path, ...] = RELEASE_SOURCE_DIRS) -> dict[Path, Lexed]:
    """Every Release Swift file, Debug blocks stripped, lexed."""
    return {path: lex_swift(strip_debug_blocks(path.read_text())) for path in release_swift_files(dirs)}
