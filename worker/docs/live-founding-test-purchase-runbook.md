# Live Founding test purchase and refund

This uses one real $199 payment and consumes one of the 10 Founding seats. Use a controlled buyer email and a real card; keep the session ID and charge ID private. Stop and investigate any failed check before proceeding.

The live Payment Links are:

- [Founding Lifetime — $199](https://buy.stripe.com/eVq28refH1f46VadbYawo00)
- [Pro Monthly — $19/month](https://buy.stripe.com/aFacN52wZe1Q2EUc7Uawo03)
- [Pro Annual — $159/year](https://buy.stripe.com/eVqdR93B39LA1AQfk6awo04)

All three redirect to `https://soundbuddy.online/activate?session_id={CHECKOUT_SESSION_ID}`. The buyer sees a finalizing message, followed by a license key and copy button when ready. If polling fails or times out, the page asks the buyer to check email and contact support if needed.

For monthly and annual purchases, `checkout.session.completed` does not mint the subscription license; `invoice.paid` mints and emails a subscription key for the paid period. The activation page can also obtain a freshly signed subscription key on demand from `/api/license` using the session ID and Stripe subscription status, without waiting for the webhook.

1. Check the live Founding Payment Link is $199, one-time, and capped at 10 completed sessions. Read `GET /api/stripe/founding-count` and record `sold`, `cap`, and `remaining`. Pass: `cap` is 10 and a seat remains. Fail: stop if the link, cap, or count is wrong.
2. Make exactly one purchase through the Founding CTA. Pass: Stripe shows a paid $199 Checkout Session and charge. Fail: do not repeat the purchase; investigate the session and payment status.
3. Inspect live `POST /api/stripe/webhook` delivery in Stripe. The dispatcher handles `checkout.session.completed` and `checkout.session.async_payment_succeeded`; the latter applies to delayed payments. The paid payment-mode session triggers `checkout-completed.ts` to mint an Ed25519 lifetime key and store session metadata and a key hash in `LICENSE_KV`. `delivery.ts` sends the key by Resend email on a best-effort basis. Pass: the applicable event is delivered successfully and the license email arrives. Fail: inspect webhook and email delivery; a successful webhook alone does not prove email was sent.
4. Follow the buyer's `GET /activate?session_id=...` landing page. It polls `GET /api/license?session_id=...` for the key. Pass: a lifetime key appears. Fail: investigate the paid session and license endpoint without making a second purchase. Do not paste the key into logs or tickets.
5. Paste the key into the Mac app's license activation UI. The licensing IPC calls `activateLicense`, which verifies the signed lifetime key locally and unlocks Pro. Pass: the app reports an active lifetime license and Pro works. Fail: check the key and app signing public key. Lifetime activation works offline. v0.9.18+ also posts the lifetime key to `POST /api/license/refresh` at most once a day as a revocation check; it is not needed to unlock the key.
6. Recheck `GET /api/stripe/founding-count` after the cache expires (up to 60 seconds). Pass: `sold` rises by one, `cap` remains 10, and `remaining` falls by one, assuming no other purchase. Fail: investigate session records and concurrent purchases.
7. In the live Stripe Dashboard, refund the test charge in full. Pass: Stripe shows the $199 refund and successfully delivers `charge.refunded`. The handler writes `refund:<charge_id>` (`followUp: true`) and, because this is a FULL refund of a Founding session, `revoked:sess:<session_id>` in `LICENSE_KV` (see `worker/src/revocation.ts`). Then check: `GET /api/license?session_id=<cs_...>` returns `403 {"error":"revoked"}`; `GET /api/stripe/founding-count` shows `sold` back down by one (immediately on the purging colo, within 60 seconds elsewhere). A partial refund does none of this. The packaged v0.9.17 app does not check revocation, so it keeps Pro until you remove the key with the app's license removal control; a v0.9.18+ app drops Pro at its next online check (launch, Pro-feature evaluation, or Refresh license). Fail: inspect webhook delivery and `wrangler tail` for the `revoked Founding session` log line.
