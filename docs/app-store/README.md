# App Store submission pack: Sound Buddy for iPhone and iPad

Everything to paste into App Store Connect for TestFlight and for the first
App Store release, kept next to the code so it stays true to the build.
Source: the 2026-11-27 App Store review readiness audit, the
review-readiness sweep that followed it, and the 0.9.0 launch preparation
(2026-12-28).

| File | What it is |
| --- | --- |
| [metadata.json](metadata.json) | Name, subtitle, promotional text, description, keywords, What's New, category, copyright and URLs. |
| [review-notes.md](review-notes.md) | App Review Information > Notes, for TestFlight beta review and App Review. |
| [screenshots.md](screenshots.md) | Screenshot shot list for iPhone 6.9" and iPad 13". |
| [capture-screenshots.sh](capture-screenshots.sh) | Simulator build and `simctl` capture commands. |
| [mac-messaging.md](mac-messaging.md) | How the app and metadata mention Sound Buddy for Mac (Patrick to confirm). |

`apps/ios/scripts/test_app_store_pack.py` checks this folder: every file
exists, metadata fits App Store Connect's limits (name and subtitle 30,
keywords 100, promotional text 170, description 4000 characters), the URLs
are https on soundbuddy.online, and no metadata or review text uses prices,
AI claims, SPL / decibel-meter / hearing claims, "coming soon", competitor
names, or purchase words. It also checks that no file here describes a
feature the app no longer has, that the review notes cover the feedback
email and the rating prompt, and that the version plan below matches
`MARKETING_VERSION` in `apps/ios/project.yml`.

## What the app is in this release

- A free app. No in-app payments, no account, no ads, no analytics, no
  third-party SDKs. Coaching (the tips and suggested EQ moves) is on for
  everyone.
- One permission: Microphone.
- No console link. The code that talked to a mixing console over Wi-Fi was
  removed from the app and is kept on the branch `archive/ios-console`. The
  app does not connect to or control any other device, and the binary holds
  no hidden or switched-off console feature.
- **Settings > Send feedback** opens the Mail app with a draft to
  support@soundbuddy.online. The draft is filled in with the app version,
  the iOS version and the device model. The person can edit it and chooses
  whether to send it. If no app on the device can open a mail link (for
  example, the Mail app was removed), the app offers to copy the address. The app itself sends nothing.
- **Rating prompt:** Apple's own prompt (StoreKit `requestReview`). The app
  asks for it at most once per version, after use on 3 separate days, and
  only when Settings closes. Apple decides whether it appears, and it does
  not appear in TestFlight builds.

## Versions and which build to submit

There is one kind of build. `apps/ios/scripts/testflight.sh` archives the
same app for TestFlight and for the App Store.

| Version | Where it goes |
| --- | --- |
| **0.9.0** | TestFlight only. Never submit a 0.9.0 build to the App Store. |
| **1.0.0** | The first App Store release. |

### Release step: bump to 1.0.0 before the App Store submission

Do these in order when TestFlight testing of 0.9.0 is done:

1. Set `MARKETING_VERSION` to `"1.0.0"` in `apps/ios/project.yml`. Do not
   edit `project.pbxproj` by hand.
2. Run `cd apps/ios && xcodegen generate`, then commit both files.
3. Run the guards: `python3 -m unittest discover -s apps/ios/scripts -p 'test_*.py'`.
4. Make a new archive and upload it: `apps/ios/scripts/testflight.sh`. A
   0.9.0 build cannot be attached to the 1.0.0 App Store version, so an
   older upload cannot be reused.
5. In App Store Connect, create App Store version 1.0.0, select the new
   1.0.0 build, and work through the to-dos below.
6. Submit for review. Choose "Manually release".

The site says nothing about the iPhone and iPad app until it is in the App
Store: the homepage section, its notify form and every link to it were
removed on 2026-12-28, and `site/scripts/lib/no-ios-marketing-invariants.mjs`
keeps them out. `/privacy` and `/support` still cover the app, because Apple
checks them. After Apple approves 1.0.0 and you release it, add the homepage
section back with an App Store link and lift that guard in the same change.

After 1.0.0 ships, change `TESTFLIGHT_VERSION` and `APP_STORE_VERSION` in
`apps/ios/scripts/test_app_store_pack.py` and the table above when the next
version is planned.

### TestFlight (0.9.0)

- Internal testers get the build as soon as Apple finishes processing it.
- External testers need Apple's beta review first. Paste
  [review-notes.md](review-notes.md) into Test Information > Beta App Review
  Information, and give a feedback email and the privacy policy URL.
- Suggested "What to Test": "Hold the device where the audience sits while
  music or speech plays. Check that the Analyze graph and tips make sense
  for your room, try the Mix and Smart Mixing tabs, and use Settings > Send
  feedback to tell us what was unclear."

## Patrick's to-dos (App Store Connect and elsewhere, no code)

1. **Accept agreements.** The Account Holder accepts the Apple Developer
   Program License Agreement update and the Free Apps agreement. No Paid Apps
   agreement is needed for a free app with no in-app payments.
2. **Decide the Mac copy** from [mac-messaging.md](mac-messaging.md)
   (defaulted to "Accurate now").
3. **URLs:** Privacy Policy `https://soundbuddy.online/privacy`, Support
   `https://soundbuddy.online/support`. Marketing URL is optional.
4. **App Privacy (nutrition label):** Data Not Collected. Tracking: No.
   Re-checked for this release:
   - Send feedback only opens a draft in the Mail app. The person sends the
     email from their own mail account, so the app transmits nothing and
     collects nothing. The privacy policy says what we do with email people
     send us.
   - The rating prompt is Apple's. The app never sees whether a rating was
     left.
   - The app still makes no network requests and has no analytics.

   The answer changes if the app ever sends feedback itself (a form that
   posts to a server), or gains a waitlist form or a cloud feature.
5. **Age rating:** complete the questionnaire. Expect 4+.
6. **Availability:** free, chosen territories, and **opt out of Apple
   silicon Mac and Apple Vision Pro** availability for v1 (the build also
   sets `SUPPORTS_MAC/XR_DESIGNED_FOR_IPHONE_IPAD = NO`).
7. **Metadata:** paste from [metadata.json](metadata.json). Confirm the name
   "Sound Buddy" is still free in App Store Connect.
8. **Screenshots** from a Release build: iPhone 6.9" and iPad 13"
   ([screenshots.md](screenshots.md)).
9. **App Review Information:** contact name, phone and email; "Sign-in
   required" off; paste [review-notes.md](review-notes.md). A short screen
   recording attachment is optional.
10. **EU Digital Services Act trader status:** On PAR Dev, LLC is a business,
    so expect trader; contact details show in EU storefronts.
11. **Content rights and advertising ID:** no third-party content; no IDFA.
12. **Export compliance:** answered by `ITSAppUsesNonExemptEncryption = NO`.
    Nothing to click while it stays that way.
13. **Pick the build:** the new 1.0.0 archive from the release step above,
    not a 0.9.0 TestFlight build. Choose "Manually release".
14. **Device test:** on a physical iPhone and iPad, delete the app, reinstall,
    see the mic preamble, deny the mic, then re-allow; turn on Airplane mode;
    try Split View on iPad. Tap Settings > Send feedback with a mail account
    set up, and again on a device with the Mail app removed and no other
    mail app (the copy-address fallback).
15. **Accessibility nutrition labels:** check whether App Store Connect shows
    them for the account, and fill them in if so.
16. **Website:** `/privacy`, `/terms`, `/support` and `/mac` live before you
    submit; Apple checks them. Deploy the site copy that no longer describes
    a console link in the iPhone and iPad app.
