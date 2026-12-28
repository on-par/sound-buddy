#!/usr/bin/env bash
# Builds Sound Buddy for the simulator and captures the App Store review
# proof screenshots used in the review-readiness PR
# (docs/screenshots/ios-app-store-review/). Simulator only: no signing, no
# upload. Usage:
#   docs/app-store/capture-screenshots.sh [out-dir]
#   IPHONE="iPhone 17 Pro" IPAD="iPad Pro" docs/app-store/capture-screenshots.sh
# Needs Xcode, one iPhone simulator and one iPad simulator. IPHONE and IPAD
# name the simulators to use. When one is unset, the script picks the first
# available iPhone Pro (or else the first iPhone) and the first available
# iPad Pro (or else the first iPad) from `xcrun simctl list devices available`.
# It stops with an error when a simulator it needs is not installed.
# DETECT_ONLY=1 prints the chosen simulators and exits before any build.
set -euo pipefail

REPO="$(cd "$(dirname "$0")/../.." && pwd)"
OUT="${1:-/tmp/sb-app-store-shots}"
DD=/tmp/sb-ios-dd
BUNDLE=com.soundbuddy.ios
# Seconds for the coaching demo to settle into cards, and for live mic
# readings to reach the quiet-room hint (its dwell is 4 s).
SETTLE_SECONDS=20

build() { # configuration
  xcodebuild -project "$REPO/apps/ios/SoundBuddy.xcodeproj" -scheme SoundBuddy \
    -configuration "$1" -destination "platform=iOS Simulator,name=$IPHONE" \
    -derivedDataPath "$DD" build >/dev/null
}

# Names of the installed, available simulators, one per line, in simctl order.
# SIMCTL_DEVICES can supply a saved listing instead (used to test detection).
available_devices() {
  local listing
  listing="${SIMCTL_DEVICES-$(xcrun simctl list devices available)}"
  # A device line is "    <name> (<UDID>) (<state>)"; keep the name.
  sed -nE 's/^ +(.+) \([0-9A-F-]{36}\) \(.*$/\1/p' <<<"$listing"
}

# First available simulator whose name starts with a preferred prefix, trying
# each prefix in order. Prints nothing when none matches.
first_device() { # prefix...
  local prefix name
  for prefix in "$@"; do
    name="$(available_devices | grep -E "^$prefix( |$)" | head -1 || true)"
    if [[ -n "$name" ]]; then
      echo "$name"
      return 0
    fi
  done
}

# The simulator to use: the override when set, else the first match.
choose_device() { # override kind prefix...
  local override="$1" kind="$2" name; shift 2
  if [[ -n "$override" ]]; then
    if ! available_devices | grep -qxF "$override"; then
      echo "error: $kind simulator \"$override\" is not installed. Run 'xcrun simctl list devices available' to see the installed names." >&2
      return 1
    fi
    echo "$override"
    return 0
  fi
  name="$(first_device "$@")"
  if [[ -z "$name" ]]; then
    echo "error: no $kind simulator is installed (looked for an \"$kind Pro\", then any \"$kind\"). Install one in Xcode > Settings > Components, or set the $(tr '[:lower:]' '[:upper:]' <<<"$kind") variable to an installed simulator name." >&2
    return 1
  fi
  echo "$name"
}

IPHONE="$(choose_device "${IPHONE:-}" iPhone "iPhone [0-9A-Za-z]+ Pro" "iPhone")"
IPAD="$(choose_device "${IPAD:-}" iPad "iPad Pro" "iPad")"
echo "Using simulators: $IPHONE and $IPAD"
# DETECT_ONLY=1 stops here: it shows the choice without building anything.
[[ -n "${DETECT_ONLY:-}" ]] && exit 0
mkdir -p "$OUT"

# UDID of the first available simulator with exactly this name.
udid() {
  xcrun simctl list devices available \
    | sed -nE 's/^ +(.+) \(([0-9A-F-]{36})\) \(.*$/\1|\2/p' \
    | awk -F'|' -v name="$1" '$1 == name { print $2; exit }'
}

prepare() { # udid app
  xcrun simctl boot "$1" 2>/dev/null || true
  xcrun simctl bootstatus "$1" -b >/dev/null
  xcrun simctl status_bar "$1" override --time 9:41 --batteryState charged --batteryLevel 100 --cellularBars 4 --wifiBars 3 || true
  xcrun simctl install "$1" "$2"
}

shot() { # udid name args...
  local device="$1" name="$2"; shift 2
  xcrun simctl launch --terminate-running-process "$device" "$BUNDLE" "$@" >/dev/null
  sleep "$SETTLE_SECONDS"
  xcrun simctl io "$device" screenshot "$OUT/$name.png" >/dev/null
}

# The tag follows the slot (iPhone or iPad), not the name, so an override that
# names any simulator still gets the right file names.
for slot in iphone ipad; do
  tag="$slot"
  device_name="$( [[ "$slot" == ipad ]] && echo "$IPAD" || echo "$IPHONE" )"
  device="$(udid "$device_name")"

  # (a) Release, the production configuration, mic pre-granted.
  build Release
  prepare "$device" "$DD/Build/Products/Release-iphonesimulator/SoundBuddy.app"
  xcrun simctl privacy "$device" grant microphone "$BUNDLE"
  shot "$device" "$tag-release-analyze"
  # Mix, Smart Mixing and Settings need taps in Release (no launch arguments
  # there); capture them by hand with: xcrun simctl io <udid> screenshot <file>

  # (b) Debug with the coaching demo, so Mix and Smart Mixing have cards.
  build Debug
  prepare "$device" "$DD/Build/Products/Debug-iphonesimulator/SoundBuddy.app"
  shot "$device" "$tag-debug-mix" -coachingDemo -startTab mix
  shot "$device" "$tag-debug-smart-mixing" -coachingDemo -startTab smartMixing
  shot "$device" "$tag-debug-smart-mixing-sheet" -coachingDemo -startTab mix -smartMixingSheet
  shot "$device" "$tag-debug-settings-about" -skipMicPrompt -openSettings -settingsAbout

  # (c) First-run mic preamble.
  xcrun simctl privacy "$device" reset microphone "$BUNDLE"
  shot "$device" "$tag-mic-preamble"
done

echo "Screenshots in $OUT"
