# App Store submission pack: Sound Buddy for iPhone and iPad

Everything to paste into App Store Connect for the first App Store release,
kept next to the code so it stays true to the build. Source: the 2026-11-27
App Store review readiness audit and the review-readiness sweep that
followed it.

| File | What it is |
| --- | --- |
| [metadata.json](metadata.json) | Name, subtitle, promotional text, description, keywords, What's New, category, copyright and URLs. |
| [review-notes.md](review-notes.md) | App Review Information > Notes, describing the release-candidate build. |
| [screenshots.md](screenshots.md) | Screenshot shot list for iPhone 6.9" and iPad 13". |
| [capture-screenshots.sh](capture-screenshots.sh) | Simulator build and `simctl` capture commands. |
| [mac-messaging.md](mac-messaging.md) | How the app and metadata mention Sound Buddy for Mac (Patrick to confirm). |

`apps/ios/scripts/test_app_store_pack.py` checks this folder: every file
exists, metadata fits App Store Connect's limits (name and subtitle 30,
keywords 100, promotional text 170, description 4000 characters), the URLs
are https on soundbuddy.online, and no metadata or review text uses prices,
AI claims, SPL / decibel-meter / hearing claims, "coming soon", competitor
names, or purchase words.

## Which build to submit

Submit a **release-candidate** archive: `apps/ios/scripts/testflight.sh`
with no `--console-preview`. It compiles the console flag off, so App Review
and production users see the same app. A `--console-preview` tester build
must never be submitted. TestFlight build 17 is a tester build and cannot be
promoted. See `apps/ios/README.md` > "App Store build vs TestFlight preview
build".

## Patrick's to-dos (App Store Connect and elsewhere, no code)

1. **Accept agreements.** The Account Holder accepts the Apple Developer
   Program License Agreement update and the Free Apps agreement. No Paid Apps
   agreement is needed for a free app with no in-app payments.
2. **Decide the Mac copy** from [mac-messaging.md](mac-messaging.md)
   (defaulted to "Accurate now").
3. **URLs:** Privacy Policy `https://soundbuddy.online/privacy`, Support
   `https://soundbuddy.online/support`. Marketing URL is optional.
4. **App Privacy (nutrition label):** Data Not Collected. Tracking: No. Holds
   only while no waitlist form or cloud feature is added to the app.
5. **Age rating:** complete the questionnaire. Expect 4+.
6. **Availability:** free, chosen territories, and **opt out of Apple
   silicon Mac and Apple Vision Pro** availability for v1 (the build also
   sets `SUPPORTS_MAC/XR_DESIGNED_FOR_IPHONE_IPAD = NO`).
7. **Metadata:** paste from [metadata.json](metadata.json). Confirm the name
   "Sound Buddy" is still free in App Store Connect.
8. **Screenshots** from the release-candidate build: iPhone 6.9" and iPad
   13" ([screenshots.md](screenshots.md)).
9. **App Review Information:** contact name, phone and email; "Sign-in
   required" off; paste [review-notes.md](review-notes.md). A short screen
   recording attachment is optional.
10. **EU Digital Services Act trader status:** On PAR Dev, LLC is a business,
    so expect trader; contact details show in EU storefronts.
11. **Content rights and advertising ID:** no third-party content; no IDFA.
12. **Export compliance:** answered by `ITSAppUsesNonExemptEncryption = NO`.
    Nothing to click while it stays that way.
13. **Pick the build:** a new release-candidate archive, not TestFlight build
    17. Choose "Manually release".
14. **Device test:** on a physical iPhone and iPad, delete the app, reinstall,
    see the mic preamble, deny the mic, then re-allow; turn on Airplane mode;
    try Split View on iPad.
15. **Accessibility nutrition labels:** check whether App Store Connect shows
    them for the account, and fill them in if so.
16. **Website:** `/privacy`, `/terms`, `/support` and `/mac` live before you
    submit; Apple checks them.
