#!/usr/bin/env bash
# Probe + gate: compare the *real* macOS floor of the self-contained bundle with
# the Info.plist gate users actually hit (spike e9-01 / #155; gate added #1840).
#
# For each Mach-O binary in a built/shipped Sound Buddy .app it prints the
# `LC_BUILD_VERSION -> minos` load command — the OS the binary was literally
# compiled to run on — and contrasts that with LSMinimumSystemVersion. The
# effective real floor is max(minos) across all bundled binaries.
#
# Exit status (when it gets as far as inspecting a bundle):
#   0  every bundled Mach-O's minos <= LSMinimumSystemVersion. A plist gate
#      ABOVE max(minos) is reported as an artificial-gate WARNING, not a failure.
#   1  some binary needs a newer macOS than the plist advertises (e.g. a Homebrew
#      sox/ffmpeg bottle from a newer build Mac silently raised the real floor —
#      users on the advertised minimum would crash at first analyze), OR the
#      plist gate is unset, OR no minos could be read from any binary.
#   2  usage / environment error (not a .app, no release to download, ...).
# CI's `macos-packaged` job and release.yml's "Verify the signed artifact" step
# both require exit 0.
#
# Usage:
#   scripts/probe-macos-floor.sh /path/to/Sound\ Buddy.app
#   scripts/probe-macos-floor.sh                # auto: a local build, else the newest shipped release
#
# Requires macOS (otool, lipo, PlistBuddy). The version helpers below are pure
# bash and can be sourced on any OS for testing (scripts/probe-macos-floor.test.mjs).
set -euo pipefail

# Normalize a macOS version ("15", "15.0", "15.0.0", "26.1") to "major minor patch"
# integers so "15.0" (plist) and "15.0.0" (otool minos) compare EQUAL. Returns 1
# on anything that isn't 1-3 dot-separated integers.
normalize_version() {
  local v="$1" major minor patch extra
  [[ "$v" =~ ^[0-9]+(\.[0-9]+){0,2}$ ]] || return 1
  IFS=. read -r major minor patch extra <<<"$v"
  printf '%d %d %d\n' "$((10#${major:-0}))" "$((10#${minor:-0}))" "$((10#${patch:-0}))"
}

# version_cmp A B -> prints -1, 0 or 1 (A<B, A==B, A>B). Returns 1 if either is malformed.
version_cmp() {
  local a b
  a="$(normalize_version "$1")" || return 1
  b="$(normalize_version "$2")" || return 1
  local -a x=($a) y=($b)
  local i
  for i in 0 1 2; do
    if (( x[i] < y[i] )); then echo -1; return 0; fi
    if (( x[i] > y[i] )); then echo 1; return 0; fi
  done
  echo 0
}

# floor_verdict GATE MAX_MINOS -> prints one verdict line; exit 0 = ok (incl. the
# artificial-gate warning), 1 = fail. GATE may be "(unset)", MAX_MINOS may be "".
floor_verdict() {
  local gate="$1" max_minos="$2" cmp
  if [[ "$gate" == "(unset)" || -z "$gate" ]]; then
    echo "FAIL: Info.plist has no LSMinimumSystemVersion — the advertised floor is undefined."
    return 1
  fi
  if [[ -z "$max_minos" ]]; then
    echo "FAIL: no minos could be read from any bundled Mach-O — cannot prove the floor."
    return 1
  fi
  if ! cmp="$(version_cmp "$max_minos" "$gate")"; then
    echo "FAIL: unparseable version (plist gate '$gate', max minos '$max_minos')."
    return 1
  fi
  case "$cmp" in
    1)
      echo "FAIL: a bundled binary needs macOS $max_minos but Info.plist advertises $gate."
      echo "      Users on macOS $gate would pass the launch gate and then crash. Rebuild the"
      echo "      offending binaries for $gate (or older), or raise the gate deliberately."
      return 1 ;;
    -1)
      echo "WARNING: Info.plist requires macOS $gate but no binary needs more than $max_minos."
      echo "         The floor above $max_minos is ARTIFICIAL — inspect the packaged binary floors before raising the gate."
      return 0 ;;
    0)
      echo "OK: Info.plist floor ($gate) matches the real binary floor ($max_minos)."
      return 0 ;;
  esac
}

main() {
  local APP="${1:-}"

  # Auto-discover a .app only if none was passed: prefer a local build, else download
  # the latest shipped release (its native tools carry the CI runner's OS floor).
  TMPDIR_DL=""
  trap '[[ -n "$TMPDIR_DL" ]] && rm -rf "$TMPDIR_DL"' EXIT

  if [[ -z "$APP" ]]; then
    local cand
    for cand in app/release/mac-arm64/*.app app/release/mac/*.app; do
      [[ -d "$cand" ]] && APP="$cand" && break
    done
  fi
  if [[ -z "$APP" ]]; then
    echo "==> no local build found; downloading latest shipped release for inspection"
    command -v gh >/dev/null 2>&1 || { echo "gh not installed and no .app given" >&2; exit 2; }
    TMPDIR_DL="$(mktemp -d)"
    gh release download -R on-par/sound-buddy-releases -D "$TMPDIR_DL" --pattern '*arm64-mac.zip' 2>/dev/null \
      || { echo "no downloadable release asset found; pass a .app path" >&2; exit 2; }
    ( cd "$TMPDIR_DL" && ditto -xk ./*.zip . )
    APP="$(find "$TMPDIR_DL" -maxdepth 1 -name '*.app' | head -1)"
  fi

  [[ -d "$APP" ]] || { echo "not a .app: $APP" >&2; exit 2; }
  echo "== inspecting: $APP"

  local plist="$APP/Contents/Info.plist" gate
  gate="$(/usr/libexec/PlistBuddy -c 'Print :LSMinimumSystemVersion' "$plist" 2>/dev/null || echo '(unset)')"

  local max_minos="" f minos arch
  printf '%-40s %-8s %s\n' "BINARY" "ARCH" "minos"
  printf '%-40s %-8s %s\n' "------" "----" "-----"

  # Walk every Mach-O under the bundle; report each one's minos + arch. The file
  # list arrives on fd 3 and every tool gets </dev/null, so nothing in the loop
  # body can swallow the remaining paths from the loop's input; tool output is
  # captured whole (no early-exit pipes) so pipefail/SIGPIPE can't drop a binary.
  local count=0 desc loads
  while IFS= read -r f <&3; do
    desc="$(file -b "$f" </dev/null 2>/dev/null || true)"
    [[ "$desc" == *Mach-O* ]] || continue
    loads="$(otool -l "$f" </dev/null 2>/dev/null || true)"
    minos="$(awk '/LC_BUILD_VERSION/{v=1} v&&/minos/{print $2; exit}' <<<"$loads")"
    [[ -z "$minos" ]] && minos="$(awk '/LC_VERSION_MIN_MACOSX/{v=1} v&&/version/{print $2; exit}' <<<"$loads")"
    [[ -z "$minos" ]] && continue
    arch="$(lipo -archs "$f" </dev/null 2>/dev/null || echo '?')"
    printf '%-40s %-8s %s\n' "${f#"$APP/Contents/"}" "$arch" "$minos"
    count=$((count + 1))
    if [[ -z "$max_minos" ]] || [[ "$(version_cmp "$minos" "$max_minos" || echo 1)" == "1" ]]; then
      max_minos="$minos"
    fi
  done 3< <(find "$APP/Contents" -type f \( -name '*.dylib' -o -name '*.so' -o -perm -u+x \) 2>/dev/null)
  echo "== Mach-O binaries inspected: $count"

  echo
  echo "== Info.plist LSMinimumSystemVersion (the gate users hit): $gate"
  echo "== Highest real binary floor  max(minos):                 ${max_minos:-unknown}"
  echo
  floor_verdict "$gate" "$max_minos"
}

# Run only when executed, so the helpers above can be sourced by tests
# (`return` only succeeds inside a sourced file).
if ! (return 0 2>/dev/null); then
  main "$@"
fi
