# App Review notes

Paste the block below into App Store Connect > App Review Information > Notes
(and into TestFlight > Test Information > Beta App Review Information for the
0.9.0 TestFlight build). There is one kind of build: what the reviewer sees
is what testers and App Store users get.

Tab names match this build: Analyze, Mix, Smart Mixing (the third tab was
called Agent before #1850). If a tab or a Settings row is renamed before
submission, update the steps to match.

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
4. Smart Mixing tab: shows one suggested EQ move (band, frequency, Q, gain).
   It comes from on-device rules; there is no cloud service and no
   machine-learning model. The suggestion is advice only. The person makes
   the change by hand on their own mixer. The app does not connect to or
   control any other device.
5. Settings (gear on Analyze): analyzer view, keep screen awake, microphone
   input, Send feedback, and About with links to the privacy policy, terms
   and support pages (they open in Safari) and the version.

Send feedback: opens the Mail app with a draft addressed to
support@soundbuddy.online. The draft is filled in with the app version, the
iOS version and the device model, and the person can edit or delete any of
it before sending. Nothing is sent unless the person taps Send in Mail. If
no app on the device can open a mail link (for example, the Mail app was
removed), the app offers to copy the address instead.

Rating prompt: the app uses Apple's standard rating prompt (StoreKit). It
asks for the prompt at most once per app version, only after the app has
been used on 3 separate days, and only when the person closes Settings, so
it never interrupts a service. There is no custom rating screen and no
button that asks for a rating.

Permissions: Microphone only (the core feature). Audio is analyzed on the
device and is never stored or sent. The app itself makes no network
requests.

All features are available to everyone at no cost. No sign-in, no in-app
payments, no ads, no analytics, no third-party SDKs. Sound Buddy for Mac is
a separate desktop app; the About screen links to an information page about
it.
```

## If the reviewer asks about other devices or the network

The app has no code that talks to a mixer or any other device, and it does
not ask for network access of any kind. An earlier TestFlight build had an
experimental link to a mixing console. That feature was removed from the app
before this build; nothing in the binary can turn it on.
