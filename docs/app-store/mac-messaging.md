# Mac messaging (Patrick to confirm)

How the iPhone/iPad app and its App Store metadata refer to Sound Buddy for
Mac. Source: the 2026-11-27 App Store review audit, Appendix B.

**Default used in this branch: "Accurate now."** Patrick to confirm before
submission.

| Option | Wording | When |
| --- | --- | --- |
| **Accurate now (default)** | "Sound Buddy for Mac is a separate desktop app. Details at soundbuddy.online/mac." | The Mac app exists today and is distributed from the website. |
| Mac App Store version | "A Mac App Store version is in the works." Link to the information page only. | Only if a Mac App Store version is really planned. |

Where it appears today:

- In the app: Settings > About > "Sound Buddy for Mac", one informational
  row that opens `https://soundbuddy.online/mac` in Safari. No email form,
  no other Mac call to action.
- In metadata: the last line of the description.

`/mac` is informational: what the Mac app is, what it needs, and a link to
Support. It has **no download link**, no payment link, no prices and no form
(guarded by `site/src/pages/_mac-page.test.ts`).

Avoid everywhere (app, metadata, `/mac`):

- "Coming soon" for the existing Mac app (it already ships).
- Any price, "Buy", "Pro", "unlock", "license", or a payment URL. Outside the
  US storefront, Guideline 3.1.1 forbids steering to purchases made outside
  the app.
- Accepting a Mac license key in the iOS app.
- Collecting waitlist emails in the app (that would change the App Privacy
  label). Settings > Send feedback is different: it opens a draft in the
  Mail app that the person sends themselves.
