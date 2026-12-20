# Screenshot shot list

Take store screenshots from the **release-candidate** build (Release
configuration, default `testflight.sh` archive, no `--console-preview`),
never from a TestFlight tester build. A tester build can show console UI that
production never shows (guideline 2.3.3).

Required sets (confirm the current sizes in App Store Connect at submit time):

| Device class | Simulator | Pixels (portrait) |
| --- | --- | --- |
| iPhone 6.9" | iPhone 16 Pro Max / 17 Pro Max | 1320 × 2868 |
| iPad 13" | iPad Pro 13-inch (M4) | 2064 × 2752 |

If a 6.9" simulator is not installed, App Store Connect also accepts the 6.3"
iPhone 16 Pro (1206 × 2622) set for now; check before you rely on it.

## Shots (both device classes)

1. **Analyze, live.** Music playing near the device: bars moving, dashed
   target line, one or two tips under the graph.
2. **Analyze, editing the target.** Tap the Target legend: handles on the
   curve and the preset pills.
3. **Mix > Needs Attention.** Two or three attention cards with "vs target"
   values.
4. **Smart Mixing.** One suggested move (band, frequency, Q, gain) with the next
   tip below.
5. **iPad landscape Analyze** (iPad set only): big graph left, tips in the
   right column.
6. Optional: **Settings > About**, to show the privacy link.

Do not show: the console chip, "Console (beta)", Apply or lock buttons, a
"Not in this build" line, the mic preamble, or a quiet-room hint (it reads as
"nothing happening"). No prices or captions with forbidden words.

`capture-screenshots.sh` builds, installs and captures the PR proof set. For
the store set, run the Release build with real music playing near the Mac
(the simulator uses the Mac's input), then capture with
`xcrun simctl io <device> screenshot <file>.png`.
