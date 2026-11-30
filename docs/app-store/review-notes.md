# App Review notes

Paste the block below into App Store Connect > App Review Information > Notes.
It describes the **release-candidate** build (the default `testflight.sh`
archive), which is what App Review sees and what ships.

Tab names match this build: Analyze, Mix, Smart Mixing (the third tab was
called Agent before #1850). If a tab is renamed again before submission,
update the steps to match.

```
Sound Buddy is a live audio analyzer for church and band sound engineers.
It uses the device microphone to show the room's frequency balance as a
live graph (RTA) and suggests small EQ moves for the person at the mixer.

How to test (no account, no hardware needed):
1. Launch the app. A short screen explains why Sound Buddy uses the
   microphone. Tap Continue, then tap Allow on the system prompt.
2. Analyze tab: play music or speak near the device. The graph moves and
   tips appear under it after a few seconds when a band stays off target.
   In a quiet room the app says so and asks you to play music or speak
   near the device. Tap the "Target" legend to edit the target curve.
3. Mix tab: lists the bands that need attention. "Review fix" opens the
   suggested move.
4. Smart Mixing tab: shows one suggested EQ move (band, frequency, Q, gain). It
   comes from on-device rules; there is no cloud service and no
   machine-learning model. The suggestion is advice only. The app does not
   control any other device in this version.
5. Settings (gear on Analyze): analyzer view, keep screen awake, microphone
   input, and About with links to the privacy policy, terms and support
   pages (they open in Safari) and the version.

Permissions: Microphone only (the core feature). Audio is analyzed on the
device and is never stored or sent. The app makes no network requests.
The Local Network prompt is not shown in this version.

No sign-in, no in-app payments, no ads, no analytics, no third-party SDKs.
Sound Buddy for Mac is a separate desktop app; the About screen links to an
information page about it.
```

## If the reviewer asks about the console code

The binary contains code for a console link (Behringer X32 / Midas M32 over
the local network) that is compiled off in this build: the
`SOUNDBUDDY_CONSOLE_PREVIEW` condition is not set, so no UI for it appears and
nothing can turn it on (ADR-0161 §8, 2026-11-30 amendment). It is tested
separately with TestFlight testers.
