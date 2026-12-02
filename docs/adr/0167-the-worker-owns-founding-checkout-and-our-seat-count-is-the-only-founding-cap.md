# The Worker owns Founding checkout, and our seat count is the only Founding cap

- Status: Accepted
- Date: 2026-12-01
- Amends: [ADR-0153](0153-live-mode-site-builds-fail-closed-without-a-real-founding-payment-link.md)

## Context

The site's "Buy Founding Lifetime" button linked straight to the live Founding
Stripe Payment Link, which has `restrictions.completed_sessions.limit = 10`.
Stripe still counts a refunded session against that limit. So a full refund
gave the seat back in our count (`charge-refunded.ts` → `revocation.ts` →
`founding-count.ts`), but the Payment Link stayed used up. With two counts, a
refund at the cap would leave the site saying "some left" and the link refusing
the sale.

Also, `GET /api/stripe/founding-count` returned `{ sold, cap, remaining }`.
The page showed only a numberless line, but the raw counts were public.

## Decision

1. **The Worker creates Founding checkout.** `GET /api/stripe/founding-checkout`
   (`worker/src/handlers/founding-checkout.ts`) reads our live, uncached count
   (`sess:` records minus full-refund revocations, against `FOUNDING_CAP`).
   - If a seat is left, it creates a payment-mode Checkout Session for one
     unit of `FOUNDING_PRICE_ID`. This is a non-secret wrangler var holding the
     existing Founding price. The session matches what the Payment Link sold:
     success URL `/activate?session_id={CHECKOUT_SESSION_ID}`, no promotion
     codes, automatic tax off, and quantity fixed at 1. Next to the pay button
     it shows the 14-day money-back guarantee (`custom_text.submit.message`):
     "A 14-day money-back guarantee covers this purchase. Email
     support@soundbuddy.online and we refund it in full. No questions asked."
     The session expires 31
     minutes after it is created (Stripe's minimum is 30). The route then
     redirects (303) to the session URL.
   - If the count is at the cap, the route redirects (303) to `/#pricing`,
     where the count line says sold out. It never calls Stripe.
   - If `FOUNDING_PRICE_ID` is unset or Stripe fails, the route returns 503
     with a support contact.
2. **Minting and counting do not change.** `checkout-completed.ts` mints any
   paid payment-mode session, so it mints these sessions exactly as it minted
   Payment Link sessions. `founding-count.ts` counts both by the same `sess:`
   record.
3. **The count endpoint returns only `{ status: "some_left" | "sold_out" }`.**
   It sends no cap, sold, or remaining field. An unparseable cap reads as sold
   out. The site's reader (`site/src/lib/founding-count.ts`) also accepts the
   previous `{ sold, cap, remaining }` body and maps it to `some_left` or
   `sold_out`, so the page works whichever of the site or the Worker deploys
   first.
4. **The site switch ships in a follow-up PR, after the Worker is deployed.**
   A site merge deploys live at once; the Worker deploys separately. So the
   first PR (Worker route, status-only count, tests, this ADR) leaves
   `site/.env.production` on the live Founding Payment Link. Its live-build
   check (ADR-0153) accepts either the route
   `https://soundbuddy.online/api/stripe/founding-checkout` or a real
   Payment Link; missing and placeholder values still fail. The follow-up PR
   sets `PUBLIC_FOUNDING_CHECKOUT_URL` to the route and can then make the
   check refuse a live Founding Payment Link. Do not merge it until
   `GET /api/stripe/founding-checkout` answers 303 in production. Pro links
   are checked as before. The route itself fails closed (503) at runtime when
   the Worker has no Founding price.
5. **The last-seat race is accepted.** The route counts minted seats only, not
   open sessions. Everyone who opens checkout while the last seat is free can
   finish paying within the 31-minute expiry, so the cap can be passed by the
   number of people checking out at that moment. Holding seats for open
   sessions was rejected: the route is a plain GET link, so anyone (or any link
   unfurler) could hold all 10 seats for half an hour at a time. At a 10-seat
   cap, a rare oversell that is refunded or honoured is the smaller harm.

## Consequences

Positive (once the follow-up site switch ships): a refund gives back a seat
that the next buyer can actually buy.
There is one cap, in one place (`FOUNDING_CAP`). The public endpoint leaks no
counts. The route is a pure handler with Stripe mocked at the fetch boundary in
its tests.

Negative: each click on the Founding button makes one Stripe API call. A
crawler that follows the link creates an orphan session, which expires unused.
The last-seat race above stays open. The old Founding Payment Link stays live
and untouched. Anyone who still has its URL can buy through it without our
check, but Stripe's own limit of 10 still caps that path. The Mac app's
Founding button still opens the Payment Link
(`SOUND_BUDDY_CHECKOUT_FOUNDING_URL`), because app packaging accepts only
buy.stripe.com URLs. Moving the app to this route needs an app change. The CI
workflow still sets a test-mode Founding Payment Link. It can switch to the
route URL in a later workflow change.

## References

- [ADR-0153 live-mode site builds fail closed without a real Founding Payment Link](0153-live-mode-site-builds-fail-closed-without-a-real-founding-payment-link.md)
- `worker/src/handlers/founding-checkout.ts`, `worker/src/handlers/founding-count.ts`
- `site/scripts/lib/founding-checkout-config.mjs`
