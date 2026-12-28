# Spike — iOS analytics: how to learn who uses the iPhone/iPad app, and what for

**Outcome: extend our own Worker (option B), opt-in, with no install identifier.** The iOS app sends at most one small `usage_day` record per active day to `POST /api/ingest`, only after the user picks "Share" on a two-button first-run screen. The Worker writes it to Cloudflare Analytics Engine. Because the record carries no identifier and sharing is opt-in, my reading of Apple's rules is that the "Data Not Collected" label can stay (the owner has to confirm that reading, see [The decision](#the-decision-the-owner-has-to-make)). App Store Connect analytics (option A) is free and needs no code, so use it as well, but it cannot see feature or coaching use. Land this in a 0.9.x TestFlight build after 0.9.0 and before 1.0.0; if it is not proven on TestFlight by the time the 1.0.0 candidate is cut, ship 1.0.0 without it.

**Decided 2026-12-28:** the owner chose on by default with an opt-out, not opt-in. See [Decision](#decision-2026-12-28).

This is a spike. Nothing ships. No app code, no Worker code, no config change. Every external fact below was checked on 2026-12-28 against the page named next to it, or is marked **unverified**.

## The questions

The owner wants to know, for the iOS app:

1. Daily, weekly and monthly active users.
2. Retention (do people come back).
3. Which features get used.
4. Whether coaching gets used.

## What exists today

### The Mac usage pipeline (read from the code)

**Client, `app/electron/telemetry.ts`.**
- A closed list of eleven event names (`TELEMETRY_EVENTS`): `app_opened`, `analysis_started`, `analysis_completed`, `report_viewed`, `report_exported`, `browser_lite_used` (reserved, no call site), `feedback_sent`, `coaching_shown`, `eq_change`, `eq_moved_toward_target`, `license_activated`.
- Four events carry props, and every prop is a closed enum or a boolean (`TELEMETRY_EVENT_PROPS`). `sanitizeTelemetryProps` strips unknown keys and drops the event if a required prop is missing or out of range.
- Gated on the `usageSignalEnabled` setting, which is **on by default** since v0.9.18 (`app/electron/settings.ts`), and on `usageSignalsAllowed` (packaged builds only, unless `SOUNDBUDDY_INGEST_API_URL` is set; `SOUND_BUDDY_DISABLE_USAGE_SIGNALS` always wins).
- Each event is sent as its own POST with `type: "telemetry"`, `appVersion`, `osVersion`, `platform` (for example `darwin-arm64`), `name`, `installId`, `sessionId`, `occurredAt` and optional `props`.
- `installId` is a random UUID kept in `telemetry-install-id.json` under `userData`. `sessionId` is a random UUID per process. `occurredAt` is rounded to the hour.
- The queue holds at most 20 events and flushes 30 s after the first one. A failed send is logged by status only and dropped; there is no retry.
- Turning the setting off empties the queue and deletes the install-id file.

**Ingest, `worker/src/handlers/ingest.ts`.**
- `POST /api/ingest` takes `feedback`, `crash` and `telemetry`. No auth. Body capped at 32 KB.
- Rate limit: 30 requests per client IP per 60 s, kept as a KV key `rl:ingest:<ip>` with a 60 s TTL. That key is the only place an IP is written.
- Telemetry is validated field by field (`ALLOWED_FIELDS.telemetry`), then against the per-event allowlist in `worker/src/usage-signals.ts` (`unknown_event_name`, `unknown_prop`, `invalid_field`). Nothing rejected is stored.
- An accepted event is one KV write to `EVENTS_KV` at `ingest:telemetry:<receivedAt>:<id>` with a **90-day TTL**. The key's metadata holds `n` (name), `i` (install id), `t` (client hour) and `p` (props).
- `app/electron/usage-signal-schema-drift.test.ts` fails if the app's and the Worker's allowlists differ.

**Read path, `worker/src/handlers/usage-rollup.ts` and `worker/src/usage-funnel.ts`.**
- `GET /api/usage/funnel?weeks=N&asOf=ISO`, bearer-authed by `USAGE_ADMIN_TOKEN` (unset means always 401).
- It lists every `ingest:telemetry:` key (1,000 per page, at most 400 pages) and computes, per trailing 28-day window: active installs, installs shown coaching, installs that then changed EQ on the same band, installs where that change moved toward the target. It returns counts and rates only.
- 1 to 8 weekly snapshots. There is no cron trigger and no stored rollup: every call rescans KV.

**Disclosure, `site/src/pages/privacy.astro`.** The page lists "Share anonymous usage counts" as on by default for the Mac app, names the endpoint, says "a fixed, published list of eleven event names", and gives the 90-day retention. `site/src/pages/_privacy-disclosure.test.ts` pins the toggle label, the event count and the default against the app source.

### What that pipeline cannot answer as built

- **No DAU, WAU or MAU endpoint.** The only rollup is the 28-day coaching funnel.
- **No retention.** Nothing computes cohorts.
- **No platform split.** The funnel metadata has no `platform`, so an iOS app posting `type: "telemetry"` events would be counted into the Mac funnel's active installs.
- **History stops at 90 days**, and every read rescans all keys.
- **KV is the store.** Each accepted event costs two KV writes (rate-limit key and event). Workers KV on the Free plan allows 1,000 writes and 1,000 list requests per day ([KV pricing](https://developers.cloudflare.com/kv/platform/pricing/)); the Paid plan includes 1 million of each per month. Which plan the account is on is **unverified** (not visible from the repo).

### The iOS app today

- **No networking to us.** `apps/ios/scripts/test_app_store_guards.py` fails if Release Swift uses `URLSession`, `URLRequest`, `NSURLConnection` or `WKWebView`, and if any URL literal points anywhere but `soundbuddy.online`. Web pages open in Safari.
- The same guard fails on `import Network` (also `NetworkExtension` and `MultipeerConnectivity`). The console link and its `Network.framework` code were removed for 0.9.0, so no networking code is in the binary.
- **Privacy manifest** `apps/ios/SoundBuddy/PrivacyInfo.xcprivacy`: `NSPrivacyTracking` false, no tracking domains, `NSPrivacyCollectedDataTypes` empty, UserDefaults with reason CA92.1. `test_privacy_manifest.py` pins all of it.
- **App Store label** (`docs/app-store/README.md` item 4): "Data Not Collected. Tracking: No. Holds only while no waitlist form or cloud feature is added to the app."
- **Review notes** (`docs/app-store/review-notes.md`): "The app makes no network requests." and "No sign-in, no in-app payments, no ads, no analytics, no third-party SDKs."
- **Privacy page**, iPhone and iPad section: "It works without a network connection, and the app sends nothing to us."
- **Store environment.** The app can read StoreKit's environment, but the default archive never asks (`SoundBuddyApp.swift`), and TestFlight and App Review both report sandbox.
- Version in `project.yml` is `0.9.0`, build `1`.

## Apple's rules that decide the label

From [App privacy details on the App Store](https://developer.apple.com/app-store/app-privacy-details/), read 2026-12-28:

- "'Collect' refers to transmitting data off the device in a way that allows you and/or your third-party partners to access it for a period longer than what is necessary to service the transmitted request in real time."
- "You are not responsible for disclosing data collected by Apple" (this covers App Analytics).
- Usage Data > **Product Interaction**: "Such as app launches, taps, clicks, scrolling information ... or other information about how the user interacts with the app". **Device ID**: "the device's advertising identifier, or other device-level ID".
- **Optional disclosure, "Product Improvement Programs".** Data is optional to disclose when all of these hold: it is used only to improve the app; collection "only occurs if the user explicitly opts in through a choice presented directly within the user interface — where the user is given two clear options: one to share the data and one to not share the data"; the choice does not affect features or cost; "Users can update their choice at any time through an easily accessible setting"; the data "is not linked to the user's identity (via their account, device, or other details)"; it is not used for tracking, advertising, marketing, personalization or other purposes.
- "You may update your answers at any time, and you do not need to submit an app update in order to change your answers."

Two consequences:

1. A default-on signal like the Mac's does not qualify for optional disclosure. On iOS it would have to be declared, and the label would read "Data Not Linked to You: Usage Data".
2. An opt-in signal with no identifier meets every listed criterion. A random per-install UUID is the weak point: TelemetryDeck's own guide tells its customers to declare **Device ID** and Product Interaction for a hashed install identifier ([TelemetryDeck: Apple App Privacy](https://telemetrydeck.com/docs/articles/apple-app-privacy/)). So the recommendation below sends no identifier at all.

## Options

### A. App Store Connect analytics only

Apple's App Analytics, plus TestFlight's own tester metrics. No code.

| | |
| --- | --- |
| **Cost** | Free with the developer account. |
| **Data retention** | Apple's. How far back App Analytics keeps usage data is **unverified**. |
| **Effort** | None in code. The owner opens App Analytics after launch. |
| **Opt-out** | Apple's system setting (Share With App Developers). Nothing in our app. |
| **Label, manifest, privacy page, review notes, guard** | No change to any of them. |

What Apple documents ([usage metrics](https://developer.apple.com/help/app-store-connect-analytics/reference/metrics-definitions/), [app usage](https://developer.apple.com/help/app-store-connect-analytics/engagement/app-usage)):
- Usage data comes "only from users who have agreed to share diagnostics and usage information with app developers". An opt-in rate history is shown.
- Usage metrics appear "when you have at least five active devices within the selected date range".
- Active Devices is devices with at least one session in the period; a session is at least two seconds of use; "Active in Last 30 Days" exists. Installations, crashes and deletions are also reported.
- An "App retention" report exists. Its exact day windows are **unverified**.
- Download counts are not limited to opted-in users (from a search summary of Apple's help; I did not read that sentence on the page itself, so treat it as **unverified**).

| Question | Answer from A |
| --- | --- |
| DAU / WAU / MAU | Partly. Active devices by day, week or month, for opted-in devices only. Scale by the opt-in rate for an estimate. |
| Retention | Partly. Apple's retention report, opted-in devices only. |
| Which features | **No.** Apple sees sessions, not what happens inside the app. |
| Coaching | **No.** |

### B. Extend our Worker to iOS, store in Analytics Engine, chart in Grafana

The iOS app posts to the existing `POST /api/ingest` route on `soundbuddy.online`. The Worker validates against a closed schema and writes one data point to a Workers Analytics Engine dataset. A private Worker endpoint, and optionally Grafana, read it back.

Cloudflare facts ([pricing](https://developers.cloudflare.com/analytics/analytics-engine/pricing/), [limits](https://developers.cloudflare.com/analytics/analytics-engine/limits/), [SQL statements](https://developers.cloudflare.com/analytics/analytics-engine/sql-reference/statements/), [Grafana](https://developers.cloudflare.com/analytics/analytics-engine/grafana/); pages last modified 2026-04-23):
- Workers Free: 100,000 data points written per day and 10,000 read queries per day included. Workers Paid: 10 million data points per month, then $0.25 per million; 1 million read queries, then $1.00 per million.
- "Currently, you will not be billed for your use of Workers Analytics Engine."
- "Data written to Workers Analytics Engine is stored for three months."
- At most 250 data points per Worker invocation, 20 blobs and 20 doubles per point.
- SQL runs on one table: "`UNION`, `JOIN` etc. are not currently supported." `count(DISTINCT ...)` exists. Very high volumes are sampled; sums must use `_sample_interval`.
- Cloudflare recommends the Altinity ClickHouse plugin for Grafana, pointed at the SQL API with an API token that has Account Analytics Read.

Grafana facts:
- Grafana Cloud has a free plan with no card. Its 14-day retention applies to data stored in Grafana Cloud ([pricing](https://grafana.com/pricing/), from a search summary). Our data would stay in Cloudflare and Grafana would only query it, so the three-month Analytics Engine window is the one that matters.
- The Altinity plugin is active and community-signed (version 3.6.0, updated 2026-12-01, per Grafana's plugin catalog API). Whether Grafana Cloud's free plan lets you install it, and the free plan's user-seat limit, are **unverified**.

| | |
| --- | --- |
| **Cost** | $0 at any volume this app will see: one data point per sharing device per active day. Analytics Engine is not billed today. Each request still makes one KV read and one KV write for the rate limiter. |
| **Data retention** | Three months of raw points in Analytics Engine. Longer history needs a small scheduled rollup (story 8). |
| **Effort** | Six small stories to go live (1 to 6), two optional ones after. Worker and Swift both. See [Stories](#implementation-stories). |
| **Opt-out** | Ours to design. Recommended: opt-in on first run, a Settings switch after that. |
| **Label** | Stays "Data Not Collected" if opt-in and identifier-free (Product Improvement Programs clause), subject to the owner's decision. Becomes "Data Not Linked to You: Usage Data" if default-on. |
| **Privacy manifest** | Opt-in path: unchanged, under the same reading. Default-on path: add Product Interaction, not linked, not tracking, purpose Analytics, and update `test_privacy_manifest.py`. |
| **Privacy page** | Must change: the iOS section gains the usage-counts paragraph and its field list. |
| **Review notes** | Must change: "makes no network requests" and "no analytics" both become false. |
| **No-networking guard** | Must change: allow `URLSession`/`URLRequest` in one named file only. |

| Question | Answer from B |
| --- | --- |
| DAU / WAU / MAU | Yes, for sharing installs, by calendar day, ISO week and month. |
| Retention | Yes, by install-week cohort, for up to three months per raw point (longer with the rollup). |
| Which features | Yes, as the share of active days on which each one was used. |
| Coaching | Yes: shown, "Review fix" opened, "+N more" opened. |
| Limits | Opt-in only, so totals undercount. No rolling 7- or 28-day windows. Not per-user paths. Counts can be inflated by anyone who posts the public schema (true of the Mac pipeline too). |

### C. A privacy-focused SDK

**TelemetryDeck** (Germany; Swift SDK). Checked against [its July 2026 pricing update](https://telemetrydeck.com/blog/pricing-update-2026/) (updated 2026-10-12), [FAQ](https://telemetrydeck.com/faq/) and [Apple privacy guide](https://telemetrydeck.com/docs/articles/apple-app-privacy/):
- Free plan: 50,000 events per month for accounts created on or after 2026-07-01 (older accounts keep 100,000). Over the limit, a free account stops collecting and incoming data is discarded. Free-plan events are processed between once an hour and once a day.
- Paid plan prices: **unverified** (the pricing page is a calculator I could not read). The free plan's retention window: **unverified**. "Retention" there means how long data stays queryable; older data moves to cold storage. Deletion is per month or per organization, not per user.
- It keeps a salted, double-hashed user identifier and does not store IP addresses. Data is stored in the EU.
- Its guide tells you to declare **Device ID** and **Product Interaction**, both not linked and not used for tracking. Its Swift SDK ships its own privacy manifest.
- Answers all four questions, with ready-made DAU/MAU, retention and funnel charts.

**Aptabase** (open source; Swift SDK). From [its pricing page](https://aptabase.com/pricing) and [home page](https://aptabase.com/):
- Free up to 20,000 events a month, then from $10 a month for 200,000. EU or US data residency.
- No device identifiers and no long-term user identifier; events are linked only by a daily pseudonymous identifier.
- By its own statement, "it's not possible to perform user-level analytics such as Monthly Active Users or User Retention." That rules it out for questions 1 and 2.

**PostHog**. Free tier of 1 million events a month ([pricing](https://posthog.com/pricing)). It is a full product-analytics suite built around a persistent per-user ID (**unverified** here; from general knowledge), which is more than this app needs and the opposite of the current privacy position. Not recommended.

For TelemetryDeck, the only candidate that answers every question:

| | |
| --- | --- |
| **Cost** | $0 within 50,000 events a month. Paid price unverified. |
| **Data retention** | Vendor-controlled. Free-plan window unverified. |
| **Effort** | Smallest build: add the package, about ten `signal` calls, a consent screen, and the same doc and guard changes as B. No Worker work, no dashboard work. |
| **Opt-out** | Ours to build; the SDK does not send until it is started. |
| **Label** | Changes to "Data Not Linked to You" with Device ID and Usage Data, per the vendor's own guide. |
| **Privacy manifest** | Ours must list the collected types; the SDK's manifest is merged in. |
| **Privacy page** | Must change, and must name a third-party processor for the first time on iOS. |
| **Review notes** | "No analytics, no third-party SDKs" both become false. |
| **Guard** | The four-name scan covers only our Swift, so it would still pass while the app makes requests. It would also need a new URL-host and dependency check, since the SDK posts to the vendor's host, not `soundbuddy.online`. |

## Comparison

| | A. App Store Connect | B. Our Worker | C. TelemetryDeck |
| --- | --- | --- | --- |
| DAU / WAU / MAU | Opted-in devices | Sharing installs | Yes |
| Retention | Opted-in devices | Yes (cohort by install week) | Yes |
| Feature use | No | Yes | Yes |
| Coaching use | No | Yes | Yes |
| Cost | Free | Free | Free to 50,000 events/month |
| Raw retention | Apple's (unverified) | 3 months, longer with rollup | Vendor's (unverified) |
| "Data Not Collected" | Kept | Kept if opt-in and no identifier | Lost |
| Third party sees data | Apple only | Cloudflare (already our host) | New vendor |
| App code | None | Small client, no dependency | SDK dependency |
| Server code | None | Small | None |

## Recommendation

**Do A now and B before 1.0.0. Do not do C.**

- A costs nothing and changes nothing, so there is no reason not to read it. On its own it cannot answer two of the four questions.
- B answers all four, costs nothing, adds no vendor and no dependency, and reuses a route, a rate limiter, a token pattern and a drift-test habit this repo already has. The identifier-free shape makes every question a sum over rows, which fits Analytics Engine (it has no joins).
- C is the least work, but it gives up "Data Not Collected", puts a third-party SDK into an app whose review notes say there is none, and sends church sound teams' usage to a company they have never heard of. The work it saves is the Worker side: stories 1 to 3, and the two optional ones.

**Why opt-in, when the Mac app is on by default.** The iOS app's store listing and privacy page promise more than the Mac's do, and the phone app's whole job is to listen through a microphone. An opt-in screen keeps the label, satisfies Apple's optional-disclosure clause as written, and avoids asking whether consent is needed in the EU (not legal advice, and **unverified**). The cost is undercounting: totals cover only people who said yes. Ratios (retention, share of days with coaching) remain usable, and A's download count gives the true size of the base.

**Timing: after 0.9.0, before 1.0.0.**
- Not in 0.9.0. That build is already in flight, and this touches the guard, the privacy page and the review notes.
- Before 1.0.0, because the launch cohort is the largest one the app will get for a long time and it cannot be measured afterwards. A first-run choice is also cleaner to introduce at launch than to add in an update.
- TestFlight comes first for a practical reason: it is the only way to see real records arrive before review. The record carries a `channel` field so tester days never mix with App Store days.
- **Cut rule:** if the go-live story (story 6) is not in a TestFlight build, with records seen arriving, when the 1.0.0 candidate is cut, ship 1.0.0 without it and land it in the next update. Stories 1 to 5 are dark and can merge either way. Never hold 1.0.0 for this.

## Event list

One wire event. The app keeps counters on the device and sends one record per active day.

### `usage_day`

Sent as `POST https://soundbuddy.online/api/ingest` with `type: "usage_day"`. At most one record per UTC day per install. A day that could not be sent (no network at the mix position is normal) waits in a backlog of at most seven records and goes out on a later foreground. Each record describes the day it was created.

| Field | Values | Why |
| --- | --- | --- |
| `schemaVersion` | `1` | Lets the Worker reject or route old clients. |
| `platform` | `ios` | Keeps iOS out of the Mac funnel. |
| `appVersion` | for example `1.0.0` | Adoption of a release. |
| `osMajor` | for example `18` | Minimum-OS decisions. Major version only. |
| `device` | `iphone` \| `ipad` | Layout priorities. |
| `channel` | `appstore` \| `testflight` | Keep tester and reviewer days out of the real numbers. |
| `day` | UTC date, for example `2026-12-28` | DAU. |
| `installWeek` | ISO week of first launch, for example `2026-W53` | Retention cohort. |
| `firstDay` | boolean | New installs; cohort size. |
| `firstOfWeek` | boolean | WAU: first active day of this ISO week for this install. |
| `firstOfMonth` | boolean | MAU: first active day of this calendar month. |
| `prev` | object, absent on `firstDay` | What happened on the install's previous active day. |

`prev` fields, each a boolean meaning "at least once that day", or a closed bucket:

| Field | Values | Answers |
| --- | --- | --- |
| `sessions` | `1` \| `2_3` \| `4_plus` | How often the app is opened in a day. |
| `listenMinutes` | `lt1` \| `1_5` \| `5_20` \| `20_60` \| `60_plus` | A glance, a soundcheck, or a whole service. |
| `heardSignal` | boolean | Did the app ever leave the quiet-room state. |
| `micDenied` | boolean | Opened with microphone access refused. |
| `micInput` | `system_default` \| `built_in` \| `external` | Are people using a measurement mic. |
| `mixTab` | boolean | Mix tab opened. |
| `smartMixingTab` | boolean | Smart Mixing tab opened. |
| `coachingShown` | boolean | A coaching card was displayed. |
| `reviewFixOpened` | boolean | "Review fix" tapped on a card. |
| `showMoreOpened` | boolean | "+N more" tapped. |
| `relativeViewUsed` | boolean | Absolute / Relative switch set to Relative. |
| `targetEdited` | boolean | Target edit mode finished with Done. |
| `targetPreset` | `flat` \| `music` \| `worship_classic` \| `worship_full_band` \| `custom` | Target in use at the end of the day. |

Feature fields describe the previous active day because today's use is not known when today's record is sent. An install's last-ever day of feature use is therefore never reported; its activity is.

### How the questions are answered

All are sums over rows; none needs an identifier or a join.

- **DAU** for day D: rows with `day = D`.
- **WAU** for ISO week W: rows in W with `firstOfWeek`.
- **MAU** for month M: rows in M with `firstOfMonth`.
- **New installs**: rows with `firstDay`.
- **Retention** of cohort W in week W+k: rows in week W+k with `firstOfWeek` and `installWeek = W`, divided by rows with `firstDay` and `installWeek = W`.
- **Feature use**: share of rows with a `prev` whose field is true.
- **Coaching**: `coachingShown`, then `reviewFixOpened` among those, then `showMoreOpened`.

### Deliberately not sent

- Any identifier: no install ID, no session ID, no `identifierForVendor`, no advertising ID.
- Audio, spectra, levels, the dB estimate, band deviations, coaching text or gain values.
- The shape of a custom target curve.
- Microphone, accessory or device names, and the device model identifier.
- Locale, time zone, country, the full OS version, and any time finer than a UTC date.
- Free text of any kind.
- Anything at all until the user has chosen Share, and nothing after they switch it off.

The Worker stores no IP address with the record. The existing rate-limit key holds the IP for 60 seconds.

**Known limit.** With a small user base, `installWeek` plus `device` plus `osMajor` can describe a group of one, which would let us line up one install's days. It still names no person and no device. The read endpoint should hide any cell smaller than five.

## Implementation stories

Each is independently shippable and written test-first per `CLAUDE.md`. Stories 1 to 5 are dark: nothing reaches a user until story 6.

**0. Read App Store Connect analytics (owner, no code).**
- After 1.0.0 is live, note the opt-in rate, active devices and Apple's retention report weekly.
- Acceptance: the owner knows where the four Apple numbers are and that feature use is not among them.

**1. Shared `usage_day` contract.**
- Add a JSON Schema and one example under `apps/ios/Contracts/` (the folder `validate_contracts.py` already checks).
- Acceptance: the validator passes on the example and fails on an unknown field, a missing required field and an out-of-enum value. No Swift or Worker behaviour changes.

**2. Worker accepts `usage_day`.**
- New pure module `worker/src/usage-day.ts` validating against the same closed field set; `ingest.ts` routes the new type to it and writes one Analytics Engine data point through a new dataset binding in `wrangler.jsonc`. No `EVENTS_KV` event write.
- Acceptance: a valid record returns 202 and produces exactly one data point with the documented column order. An unknown field, an unknown enum value, a sensitive field name or a second `type` is rejected with 400 and writes nothing. A Worker test fails if the module's field list and the story 1 schema differ. Existing `telemetry`, `crash` and `feedback` tests are unchanged and green. `GET /api/usage/funnel` output is unaffected by `usage_day` traffic.

**3. Private read endpoint.**
- `GET /api/usage/ios?weeks=N`, guarded by `USAGE_ADMIN_TOKEN`, querying the Analytics Engine SQL API (account id and a read-only analytics token as secrets). The SQL-result-to-metrics step is a pure function.
- Acceptance: returns DAU by day, WAU by week, MAU by month, new installs, a cohort retention table, and the share of days per `prev` field, split by `channel`. Cells under five are returned as null. Sums use `_sample_interval`. 401 without the token; 400 on a bad `weeks`; never returns a raw row.

**4. On-device recorder (SoundBuddyKit, no networking).**
- A pure `UsageDayRecorder` with injected clock and store: counters, buckets, ISO week and month flags, the seven-record backlog, and encoding to the story 1 schema. Uses UserDefaults, which the manifest already declares.
- Acceptance: unit tests cover first day, same-day relaunch (no second record), week and month rollover, year-boundary ISO weeks, a seven-day offline gap, backlog overflow (oldest dropped), and each bucket edge. A test fails if the encoder's keys and the story 1 schema differ. With sharing off, nothing is counted or stored. Both App Store guard scripts still pass unchanged.

**5. Call sites.**
- Wire the recorder to the existing models: foreground, listening time, quiet-room exit, mic denied, mic input kind, tab changes, coaching card shown, Review fix, "+N more", Relative view, target Done and preset.
- Acceptance: each field has a test that drives the real model and reads the recorder. Still no network code; the guards still pass unchanged.

**6. Go live: consent, transport, and every disclosure in one change.**
- A first-run screen after the microphone explanation with two equal buttons (share, do not share), and a "Share anonymous usage counts" switch in Settings. No choice made means not sharing.
- One file, `SoundBuddy/UsagePingTransport.swift`, posts pending records with `URLSession`. Failure leaves the record in the backlog.
- `test_app_store_guards.py`: the networking scan allows `URLSession` and `URLRequest` in that file only, by name, and asserts the file contains the ingest URL and no other.
- `site/src/pages/privacy.astro`: the iOS section lists the choice, the endpoint, every field, the three-month retention and how to turn it off. `_privacy-disclosure.test.ts` pins the field list against the story 1 schema and the default against the Swift source.
- `docs/app-store/review-notes.md`: replace "makes no network requests" and "no analytics" with one accurate sentence and tell the reviewer where the choice appears. `docs/app-store/README.md` item 4 and `apps/ios/README.md` updated to match.
- `PrivacyInfo.xcprivacy` and the label: per the owner's decision below.
- Acceptance: with no choice or "do not share", a proxy capture of a full session shows zero requests from the app. After "share", exactly one POST per day, with exactly the schema's fields. Turning the switch off clears the backlog and counters. The copy passes the purchase-word guard and `test_app_store_pack.py`. A TestFlight build shows `channel: testflight` records in story 3's endpoint.

**7. Grafana dashboard (optional).**
- A Grafana Cloud free stack with the Altinity ClickHouse data source on the SQL API, and one dashboard for the four questions. First confirm the two unverified Grafana points above.
- Acceptance: the dashboard's numbers match story 3's endpoint for the same range. If the plugin cannot be installed on the free plan, close the story and keep the endpoint.

**8. Long-term rollup (optional, after launch).**
- The Worker's first cron trigger: once a week, store that week's totals in KV with no expiry.
- Acceptance: a week's stored totals equal story 3's answer for that week; history survives past three months.

## The decision the owner has to make

**How the iOS app asks, which sets the label.**

- **Opt-in, label stays "Data Not Collected" (recommended).** Relies on Apple's Product Improvement Programs clause. Totals undercount by an unknown amount. If Apple or the owner reads the clause more strictly, the fallback is to declare Product Interaction (not linked), which can be done in App Store Connect without a new build.
- **On by default with an opt-out, as on the Mac.** Fuller counts. The label becomes "Data Not Linked to You: Usage Data", the manifest lists Product Interaction, and the store listing loses its strongest privacy line.

The owner should also confirm the timing: before 1.0.0 under the cut rule, or deferred to the first update.

## Decision (2026-12-28)

The owner, Patrick, decided:

- **On by default with an opt-out, matching the Mac app.** This is the second choice above, not the recommended opt-in.
- **The App Store label becomes "Data Not Linked to You: Usage Data"**, and the privacy manifest is updated to list it. Both are accepted.
- **Target: a 0.9.x TestFlight build before 1.0.0.**

This decision replaces the opt-in and "Data Not Collected" parts of the Outcome and Recommendation above. The rest of the analysis stands as written. Nothing is implemented yet: the 0.9.0 build has no analytics, and the label, manifest, review notes and privacy page change in the build that adds it.

## Not verified (checked 2026-12-28)

- Which Workers plan the Cloudflare account is on, and so which KV limits apply.
- TelemetryDeck's paid prices and its free-plan retention window.
- Grafana Cloud free plan's seat limit, and whether it allows the community-signed Altinity plugin.
- How long App Store Connect keeps usage data, the exact windows of its retention report, and (not read first-hand) that download counts ignore the opt-in.
- TestFlight's own per-tester metrics.
- PostHog's identifier model.
- Whether the privacy manifest must list data that is optional to disclose on the label. Apple's page does not say.
- Whether EU law would require consent for a default-on version. Not legal advice either way.
- Typical opt-in rates for a screen like story 6's. No figure is assumed anywhere above.
- The best local way to tell a TestFlight install from an App Store install without asking StoreKit in the default build. Story 6 has to settle it.
- "Analytics Engine is not billed" is Cloudflare's statement as of its page dated 2026-04-23, and it says billing will start at some point.

## Note on where this file lives

`docs/README.md` says `docs/` is for ADRs, security analyses and the design reference. `docs/spikes/` already holds one report (`1826-local-labeler.md`), and no index, ADR list or test requires spike reports to be registered, so this file adds nothing else.
