#!/usr/bin/env bash
# Builds Sound Buddy for the simulator and captures the App Store review
# proof screenshots used in the review-readiness PR
# (docs/screenshots/ios-app-store-review/). Simulator only: no signing, no
# upload. Usage:
#   docs/app-store/capture-screenshots.sh [out-dir]
# Needs Xcode and the iPhone 16 Pro and iPad Pro 13-inch (M4) simulators.
set -euo pipefail

REPO="$(cd "$(dirname "$0")/../.." && pwd)"
OUT="${1:-/tmp/sb-app-store-shots}"
DD=/tmp/sb-ios-dd
BUNDLE=com.soundbuddy.ios
IPHONE="iPhone 16 Pro"
IPAD="iPad Pro 13-inch (M4)"
# Seconds for the coaching demo to settle into cards, and for live mic
# readings to reach the quiet-room hint (its dwell is 4 s).
SETTLE_SECONDS=20
mkdir -p "$OUT"

build() { # configuration
  xcodebuild -project "$REPO/apps/ios/SoundBuddy.xcodeproj" -scheme SoundBuddy \
    -configuration "$1" -destination "platform=iOS Simulator,name=$IPHONE" \
    -derivedDataPath "$DD" build >/dev/null
}

udid() { xcrun simctl list devices available | grep -F "$1 (" | head -1 | sed -E 's/.*\(([0-9A-F-]{36})\).*/\1/'; }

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

for device_name in "$IPHONE" "$IPAD"; do
  device="$(udid "$device_name")"
  tag="$( [[ "$device_name" == "$IPAD" ]] && echo ipad || echo iphone )"

  # (a) Release, the production configuration, mic pre-granted.
  build Release
  prepare "$device" "$DD/Build/Products/Release-iphonesimulator/SoundBuddy.app"
  xcrun simctl privacy "$device" grant microphone "$BUNDLE"
  shot "$device" "$tag-release-analyze"
  # Mix, Smart Mixing and Settings need taps in Release (no launch arguments
  # there); capture them by hand with: xcrun simctl io <udid> screenshot <file>

  # (b) Debug in the production flag state with the coaching demo.
  build Debug
  prepare "$device" "$DD/Build/Products/Debug-iphonesimulator/SoundBuddy.app"
  shot "$device" "$tag-debug-mix" -soundBuddyFeatures none -coachingDemo -startTab mix
  shot "$device" "$tag-debug-smart-mixing" -soundBuddyFeatures none -coachingDemo -startTab smartMixing
  shot "$device" "$tag-debug-smart-mixing-sheet" -soundBuddyFeatures none -coachingDemo -startTab mix -smartMixingSheet
  shot "$device" "$tag-debug-settings-about" -soundBuddyFeatures none -skipMicPrompt -openSettings -settingsAbout

  # (c) First-run mic preamble.
  xcrun simctl privacy "$device" reset microphone "$BUNDLE"
  shot "$device" "$tag-mic-preamble"
done

echo "Screenshots in $OUT"
