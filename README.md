# Systeme.io → Lulu Print API webhook bridge

A small Vercel serverless function that connects Lindsay's book funnel to
Lulu's print-on-demand API. No Zapier, no paid middleware.

**This is the LIVE bridge.** The BookVault version
(`api/systeme-to-bookvault.js`, with its own `README-bookvault.md`) is
left untouched as the fallback. Lindsay chose Lulu on Nov 30, 2026:
3–5 business day production instead of BookVault's 7–10 working days,
and no title setup fee.

## What it does

1. Systeme.io sends a **New sale** webhook to this function whenever
   someone buys in the funnel.
2. The function checks the sale's products. If the sale contains the
   physical **book** and/or the physical **journal**, it places a print
   job with Lulu for exactly those items, shipped to the buyer's
   address. One Lulu print job per Systeme.io sale, with
   `external_id: SIO-<systeme order id>` so every order can be traced back.
3. If the sale contains **no physical product** — for example a customer
   who only accepts the Snap, Shame, Repeat course upsell — it answers
   200 and does nothing. A course-only sale can never trigger a print job.

```
Customer buys on lindsaygreear.com
        │
        ▼
Systeme.io (book → journal bump → course upsell)
        │  New sale webhook (SALE_NEW)
        ▼
This function on Vercel ── filters to book/journal only
        │  POST https://api.lulu.com/print-jobs/
        ▼
Lulu prints + ships to the buyer. Lindsay ships nothing.
```

## How Lulu differs from BookVault

Read this before setup — three things work differently:

- **No titles in a portal.** Lulu has no title setup. Every print job
  carries the print files as public URLs (cover + interior PDF per line
  item). The four PDF URLs in `.env.example` must be somewhere Lulu
  can download them from. The simplest place is this Vercel project's
  `public/` folder (see Deploy), or any stable public URL (Dropbox
  direct-download links also work).
- **No ISBN needed.** Lulu identifies the product by `pod_package_id`,
  a 27-character code for trim + ink + quality + binding + paper +
  finish. Page count does **not** change the pod_package_id; it changes
  the cover PDF's spine width, so the cover must be built for the
  right page count (use Lulu's cover-dimensions endpoint, or the
  template from the Pricing Calculator, after entering the page count).
- **Payment is a card on file.** A new print job sits `UNPAID` until
  paid. With a credit card saved in the Lulu developer account, Lulu
  charges the card automatically when the job goes to production.
  **Without a card on file, jobs pile up UNPAID and nothing prints.**
  Adding the card is a setup step, not optional.

## Files

| File | What it is |
| --- | --- |
| `api/systeme-to-lulu.js` | **The live bridge.** One file, no dependencies (Node 18+, global `fetch` + `node:crypto`). |
| `api/systeme-to-bookvault.js` | The BookVault bridge, untouched fallback. To switch back, point the webhook at it instead (see "Switching back to BookVault"). |
| `.env.example` | Every setting the function needs, with blanks. Copy to `.env.local` for local tests; set the same values in Vercel. |
| `test/sample-sale-new-v2.json` | A fake V2 (current) Systeme.io sale payload: book + course upsell, no street address (exercises `address-incomplete`). |
| `test/sample-sale-v1.json` | A fake V1 (automation-rule) sale payload: book + journal bump, full address. |
| `test/sample-sale-v2-book-only.json` | A fake V2 sale: book + course upsell, full address (exercises the whole path). |
| `test/sample-sale-v2-course-only.json` | A fake V2 sale: course only (exercises the safety filter). |
| `test/run-lulu-tests.js` | Local test harness (no live calls — it mocks Lulu). Run: `node test/run-lulu-tests.js`. 37 checks. |
| `README.md` | This file. |
| `README-bookvault.md` | The original BookVault bridge README, preserved for the fallback. |

## What you must supply

| Setting | Where you get it |
| --- | --- |
| `LULU_CLIENT_KEY` / `LULU_CLIENT_SECRET` | Lulu developer portal: create an account at **developers.lulu.com**, open the user menu → **API Keys**. The secret is shown once — copy it immediately. For testing, create a **separate** sandbox account at **developers.sandbox.lulu.com**; sandbox keys only work with the sandbox. |
| `LULU_API_BASE_URL` | `https://api.lulu.com` for live. `https://api.sandbox.lulu.com` for testing (with sandbox keys). |
| Payment card on file | In the Lulu developer account: **Saved payment & billing information**. Required — without it, print jobs sit UNPAID and never print. In the sandbox, Lulu's test card is fine. Add the real card to the live account. Also add a **phone number** to the Lulu account: Lulu falls back to it when a buyer's order has no phone. |
| `SYSTEME_WEBHOOK_SECRET` | Created when you make the webhook in Systeme.io (below). Systeme.io shows it once — copy it into Vercel at once. |
| `LULU_BOOK_COVER_URL` / `LULU_BOOK_INTERIOR_URL` | Public URLs of the book's cover PDF (single-page spread: back, spine, front) and interior PDF (single-page, no spreads). Host them in this project's `public/` folder, e.g. `public/book-cover.pdf` → `https://<your-project>.vercel.app/book-cover.pdf`. The cover must be built for 100 pages (spine width); the interior PDF's page size must match the 6x9 trim. |
| `LULU_JOURNAL_COVER_URL` / `LULU_JOURNAL_INTERIOR_URL` | Same, for the journal, once its specs are known. |
| `LULU_BOOK_POD_PACKAGE_ID` | Default filled in: `0600X0900BWSTDPB060UW444MXX` (6x9, black & white, standard quality, perfect binding, 60# uncoated white, matte cover, no linen, no foil). This exact string appears in Lulu's own help articles and in real Print API job responses for 6x9 B&W paperbacks. Confirm it in Lulu's Pricing Calculator when you set the files up. |
| `LULU_JOURNAL_POD_PACKAGE_ID` | **Blank on purpose.** The journal's trim/paper/binding are still unknown. Fill it in from Lulu's Pricing Calculator once the journal specs are confirmed in the KDP dashboard. The bridge refuses to send a journal line item until this is set — it will never print a journal on a guessed SKU. |
| `LULU_SHIPPING_LEVEL` | Default `GROUND` (tracked courier ground, typically 3–5 business days in the US). The other levels: `MAIL` (slowest, tracking may not be available), `PRIORITY_MAIL` (USPS Priority, ~2–3 days), `EXPEDITED` (2nd day), `EXPRESS` (overnight). |
| `LULU_CONTACT_EMAIL` | Email Lulu contacts with questions about a print job — normally the shop owner, not the buyer. Default `hello@lindsaygreear.com`. |
| `BOOK_PRODUCT_IDS` / `JOURNAL_PRODUCT_IDS` | The Systeme.io physical-product IDs for the book and journal. Most reliable way to match. Find them in the first logged webhook payload (the `physicalProduct.id` values), or in Systeme.io under Products. Optional if you use names. |
| `BOOK_PRODUCT_NAMES` / `JOURNAL_PRODUCT_NAMES` | Fallback match on the product name (case-insensitive, "contains"). Pre-filled with "Who Told You That?" for the book; fill in the journal's exact product name. |
| `LULU_PRODUCTION_DELAY_MINUTES` | Optional. A delay (60–2880 minutes) before Lulu sends the job to production. Leave unset and Lulu's default applies — jobs wait in `PRODUCTION_DELAY` first, which is also the window to cancel a bad order. |
| `LOG_RAW_PAYLOAD` | Leave `false` except while diagnosing the first test order (see Testing). |

Nothing else is needed. No Zapier account, no Make account, no extra
subscription. The function runs on Vercel's free tier for this volume.

## Deploy on Vercel

1. In Vercel, create a new project from this folder (`funnel-bridge`).
   The function lives at `api/systeme-to-lulu.js`, so Vercel serves
   it at `https://<your-project>.vercel.app/api/systeme-to-lulu`.
2. Put the four print PDFs in the project's `public/` folder
   (`public/book-cover.pdf`, `public/book-interior.pdf`,
   `public/journal-cover.pdf`, `public/journal-interior.pdf`) so Lulu
   can download them. The URLs are then
   `https://<your-project>.vercel.app/book-cover.pdf`, and so on.
   Set the four `LULU_*_URL` variables to those URLs.
3. In the project dashboard, go to **Settings → Environment Variables**
   and add every variable from `.env.example` (see the table above).
   Redeploy after adding them.
4. Open `https://<your-project>.vercel.app/api/systeme-to-lulu`
   in a browser. You should see
   `{"status":"ok","service":"systeme-to-lulu",...}` with
   `configured` showing `true` for the keys you set. If any show
   `false`, that variable is missing.

## Point Systeme.io at it

1. In Systeme.io, click your profile picture → **Settings** →
   **Webhooks** → **Create**.
2. Name it `Lulu print orders`. Paste the Vercel URL from above.
3. Set a secret key (or let Systeme.io generate one) and copy it into
   Vercel as `SYSTEME_WEBHOOK_SECRET` **immediately** — Systeme.io
   shows it once.
4. Subscribe to **New sale** only. (New webhooks use the V2 event
   `SALE_NEW` automatically.)
5. Save. The bridge is live.

Do **not** also add a second webhook or an automation-rule webhook
pointing at the same URL unless you mean to — two triggers would send
two deliveries for one sale, and while the bridge dedupes identical
message IDs, two different triggers are two different messages.

## Testing (do this before launch)

**Test in Lulu's sandbox first.** Sandbox jobs are never printed or
charged, and they can be paid for with test cards.

1. In Vercel, set `LULU_API_BASE_URL=https://api.sandbox.lulu.com`
   and put the **sandbox** client key/secret in
   `LULU_CLIENT_KEY` / `LULU_CLIENT_SECRET`. (Sandbox and live keys
   are different accounts — never mix them.) Redeploy.
2. Run the local harness first: `node test/run-lulu-tests.js`
   (37 checks, mocked Lulu, no network calls). All must pass.
3. Set `LOG_RAW_PAYLOAD=true` in Vercel and redeploy.
4. Place a **test order** yourself through the funnel (book only, then
   a second test with book + journal bump if you can).
5. Check the Vercel logs (dashboard → your project → Logs). You should
   see `signature-ok`, then either `lulu-order-placed` or one of the
   failure events below.
6. **Check the logged payload for the address.** This is the most
   important test. Look at the `fields` object in the raw payload: does
   it contain `street_address`, `city`, and a state? See "If the address
   is incomplete" below.
7. Check the Lulu sandbox dashboard for the print job
   (`external_id: SIO-<order id>`). Confirm the title, quantity,
   address and shipping level. Check the job's `costs` — that is where
   you will see the real print cost, shipping, fulfillment fee and tax,
   and it settles the $0.75 vs $1.75 fee question.
8. **Order a proof copy to yourself first** (in the live account, once
   sandbox tests pass) and inspect the print quality before launch.
9. Switch Vercel to the live base URL and live keys, redeploy, set
   `LOG_RAW_PAYLOAD=false` and redeploy. The raw payload contains the
   customer's name, email and address — it must not stay on.

Note: the included `test/sample-sale-new-v2.json` is faithful to the
documented V2 fields, so it has **no street address or city**. Sending
it at the function should produce `address-incomplete` — that is the
expected result, and it demonstrates the gap described below.
`test/sample-sale-v1.json` and `test/sample-sale-v2-book-only.json`
have the full address, so they exercise the whole path through to the
Lulu call (mocked in the harness; in the sandbox for real).

## If the address is incomplete

Systeme.io's own documentation for the current V2 `SALE_NEW` webhook
lists these customer fields: `company_name`, `postcode`,
`phone_number`, `surname`, `country`, `first_name`. There is **no
street address, city or state in that list**. The older V1 payload
(automation-rule "Send webhook" action) **does** list `street_address`
and `city`.

So it is genuinely unknown whether the V2 webhook carries a full
shipping address. The bridge handles it this way:

- If the street, city, postcode or country is missing, it logs
  `address-incomplete`, answers 200, and **places no print job**.
  It does not return 500, because retrying cannot make an address
  appear, and repeated failures can get the webhook subscription
  auto-disabled by Systeme.io.
- The log line lists exactly which fields were missing and which
  fields were present, so you can see what Systeme.io actually sent.

If the first test order comes back incomplete, switch the trigger:

1. In Systeme.io, go to the funnel's order-form step → **Automation
   Rules** → **Add rule**.
2. Trigger: **New sale**. Action: **Send webhook**, paste the same
   Vercel URL.
3. That sends the V1 payload (`customer.sale.completed`), which
   documents `street_address` and `city`. The bridge already
   understands both shapes. (V1 deliveries carry no signature header;
   the bridge accepts them and logs `unsigned-payload`.)

If the V2 payload turns out to carry the full address after all, no
change is needed — the bridge just works.

## Switching back to BookVault

The BookVault bridge is untouched. To switch back:

1. In Systeme.io, change the webhook URL to
   `https://<your-project>.vercel.app/api/systeme-to-bookvault`
   (or create a second webhook and disable the Lulu one — do not run
   both at once).
2. Set the BookVault variables in Vercel (`BOOKVAULT_API_KEY`,
   `BOOK_ISBN`, `JOURNAL_ISBN`, `BOOKVAULT_PRODUCTION_LEVEL`,
   `BOOKVAULT_DISPATCH_SERVICE`) — see `README-bookvault.md`.
3. The BookVault bridge has the same Systeme.io parsing, filtering
   and address handling, so nothing else changes.

## What remains unverified

These are open questions the docs did not settle. Do not treat them as
decided until a real test order settles them.

1. **Journal specs and SKU.** Page count, trim, paper and list price
   are unverified (the $11.99 list price is inferred from royalty
   math). Confirm in the KDP dashboard, then get the journal's
   `pod_package_id` from Lulu's Pricing Calculator and fill in
   `LULU_JOURNAL_POD_PACKAGE_ID`. The bridge refuses a journal line
   item until then.
2. **Fulfillment fee on Print API jobs.** Lulu's API Getting Started
   Guide lists USD 0.75 per order; Lulu Direct's published fee is USD
   1.75 per order. The first real job's `costs` will show which one
   applies to Print API jobs. The funnel map's margin math uses $1.75,
   so if it is $0.75 the net is ~$1 better per order.
3. **Whether a combined book+journal print job ships as one shipment.**
   Lulu takes one print job with two line items, which is how the
   bridge sends it — but combined shipping is unverified until a real
   two-line job is placed.
4. **Whether a US order without a state is accepted.** The bridge maps
   full state names to 2-letter codes and omits `state_code` when none
   is known, logging `address-no-state`. If Lulu rejects a stateless
   US address, make sure Systeme.io's checkout collects the state and
   that it arrives in the payload.
5. **Whether an order bump / one-click upsell fires its own separate
   SALE_NEW event.** Systeme.io's own docs do not say. Third-party
   evidence (AnyTrack's Systeme.io guide) says an upsell processed as
   its own purchase sends a **second** webhook ~50ms later, while a
   bundled order sends one. The bridge is built defensively for both:
   it filters by physical product, so a course-only upsell webhook is
   ignored. But if the journal bump arrives as its own webhook, it
   becomes its own Lulu print job (its own shipment, its own shipping
   charge). The first real book+journal order will show which pattern
   Systeme.io uses.
6. **Default production delay.** The bridge does not send
   `production_delay`, so Lulu's default applies. Its length is not
   documented in the pages checked; the first real job will show it
   (the job waits in `PRODUCTION_DELAY` before printing).
7. **Phone fallback.** If a buyer leaves no phone number, Lulu falls
   back to the phone on the developer account. Put a phone number on
   the Lulu account so this never blocks a job.
8. **Lulu error response shape.** The bridge logs the raw status and
   body of any rejection, so the first failure will show exactly what
   Lulu said.

## Troubleshooting

| Symptom | What it means / what to do |
| --- | --- |
| `GET` shows `configured: false` for a key | That environment variable is missing in Vercel. Add it and redeploy. |
| `bad-signature` in the logs | The webhook secret in Vercel does not match the one in Systeme.io. Copy it again from Systeme.io (it is shown once at creation; if lost, create a new webhook). |
| `address-incomplete` in the logs | See "If the address is incomplete" above. |
| `address-no-state` in the logs | A US order arrived with no state. The job was still sent (without `state_code`). If Lulu rejects it, see open question 4 above. |
| `build-order-failed` in the logs | Usually the journal SKU or a file URL is not configured. Read the logged message — it names the missing setting. |
| `lulu-auth-failed` in the logs | The client key/secret were rejected or the token endpoint was unreachable. Check the keys match the environment (sandbox keys only work with the sandbox base URL, live keys only with live). |
| `lulu-rejected` in the logs | Lulu refused the print job. Read the logged status and body — it names the problem (often a bad file URL, a pod_package_id that does not match the interior page size, or an unsupported shipping level for the destination). Check the Lulu dashboard for `external_id: SIO-<order id>` before retrying. |
| `lulu-unreachable` in the logs | The request to Lulu failed (network/timeout). Systeme.io will retry. Before manually re-running, check the Lulu dashboard for `external_id: SIO-<order id>` so the same order is never printed twice. |
| Print job sits `UNPAID` in Lulu | No credit card on file in the Lulu developer account. Add one — jobs only auto-charge with a card saved. |
| Webhook stops arriving | Systeme.io auto-disables a subscription if its success rate drops below 80% over 5 days. Check the webhook's logs in Systeme.io (Settings → Webhooks → … → View logs) and re-enable it after fixing the cause. |
| Function times out | Vercel's free tier allows 10-second functions. The Lulu calls are normally fast. If it ever times out, the job may still have been placed — check the Lulu dashboard for the `external_id` before retrying. |

## Verified vs still unknown — summary

**Verified from Lulu's own docs:**

- Print-job endpoint: `POST https://api.lulu.com/print-jobs/`
  (api.lulu.com/docs, and the Lulu API Getting Started Guide).
- Auth: `POST https://api.lulu.com/auth/realms/glasstree/protocol/openid-connect/token`,
  `grant_type=client_credentials`, Basic auth
  `base64(client_key:client_secret)`; returns `access_token`; later
  calls use `Authorization: Bearer <access_token>`.
- Sandbox: `https://api.sandbox.lulu.com`, separate account at
  developers.sandbox.lulu.com; sandbox jobs are never printed or charged.
- Print-job body: `line_items[]` with `title`, `quantity`,
  `external_id`, `printable_normalization { cover: { source_url },
  interior: { source_url }, pod_package_id }`; `shipping_address`
  (`name`, `street1`, `street2`, `city`, `state_code`, `country_code`,
  `postcode`, `phone_number`); `shipping_level`; `contact_email`;
  `external_id`; optional `production_delay` (60–2880 minutes).
- Book SKU: `0600X0900BWSTDPB060UW444MXX` — this exact string appears
  in Lulu's own help articles and in real Print API job responses for
  6x9 black-and-white perfect-bound paperbacks.
- Shipping levels: `MAIL`, `PRIORITY_MAIL`, `GROUND`, `EXPEDITED`,
  `EXPRESS`; production 3–5 business days.
- Payment: a print job stays `UNPAID` until paid; with a credit card on
  file it auto-charges when the job goes to production
  (api.lulu.com/docs, "Automation and Payment"; Getting Started Guide,
  "Paying for Print Jobs").
- Print cost $4.11 for the 6x9 100-page B&W book and 3–5 day production
  were verified from Lulu's own blog, June 2026 (see the funnel map file).
- Systeme.io V2 webhook: `X-Webhook-Event: SALE_NEW`, HMAC-SHA256
  signature in `X-Webhook-Signature`, normalization rules, up to 12
  retries over ~5 days, auto-disable below 80% success, max 10
  webhooks per account (developer.systeme.io/docs/webhooks,
  developer.systeme.io/docs/webhooks-events,
  developer.systeme.io/docs/webhooks-events-new-sale).
- Systeme.io V2 `SALE_NEW` payload shape, including
  `orderItem.resources[]` with `physicalProduct { id, name, options }`
  and `course` (same page).
- Systeme.io V1 payload shape (`customer.sale.completed`) including
  `street_address` and `city` in customer fields
  (help.systeme.io/article/144-how-to-create-and-trigger-a-webhook-after-an-opt-in-or-a-sale).
- Systeme.io webhook origin IPs: 185.236.142.1, 185.236.142.2,
  185.236.142.3 (help.systeme.io).

**Still unknown (see "What remains unverified" above):** journal
specs and SKU; fulfillment fee $0.75 vs $1.75 on Print API jobs;
whether a combined job ships as one shipment; whether a US order
without a state is accepted; whether bump/upsell fire separate
SALE_NEW events; default production delay length; Lulu's error
response shape.

## Doc URLs used

- https://api.lulu.com/docs/ — Print API documentation (print jobs, shipping levels, file handling, automation and payment)
- https://assets.lulu.com/media/guides/en/lulu-api-getting-started-guide.pdf — Lulu API Getting Started Guide (account, product specs, file hosting, paying for jobs, shipping, pricing, quick-start checklist)
- https://developers.lulu.com/ — developer portal (account, API Keys)
- https://developers.sandbox.lulu.com/ — sandbox developer portal (separate account/keys)
- https://help.api.lulu.com/ — Lulu API knowledge base (file requirements, why a print job is rejected, getting started)
- https://blog.lulu.com/book-printing-improved-lulu-print-api/ — Print API announcement; $4.11 print cost and 3–5 day production
- https://blog.lulu.com/personalized-book-printing-at-scale/ — shipping levels and production timing
- https://developer.systeme.io/docs/webhooks — webhook setup, headers, HMAC verification, retries, auto-disable
- https://developer.systeme.io/docs/webhooks-events — event list (`SALE_NEW`, `SALE_CANCELED`, …)
- https://developer.systeme.io/docs/webhooks-events-new-sale — full V2 `SALE_NEW` payload definition
- https://help.systeme.io/article/144-how-to-create-and-trigger-a-webhook-after-an-opt-in-or-a-sale — V1 webhook payloads, including the NEW SALE example
- https://help.systeme.io/article/2930-how-to-use-systeme-ios-webhook-service — webhook setup in the dashboard, origin IPs
- https://readme.anytrack.io/docs/systemeio — third-party evidence on bump/upsell webhook behaviour (two webhooks ~50ms apart when an upsell is its own purchase)

## Safety notes

- The bridge **fails closed** without `SYSTEME_WEBHOOK_SECRET` or
  `LULU_CLIENT_KEY` / `LULU_CLIENT_SECRET`: it returns 500 and places
  no order.
- Every Lulu print job uses `external_id: SIO-<systeme order id>`, so
  a duplicate can be spotted in the Lulu dashboard before it is
  printed twice.
- No credentials are stored in this folder. `.env.example` has blanks
  only. Never commit a filled-in `.env` file.
- Nothing here is deployed. Deploying is a manual step (see above),
  and no real order has been placed.
- Test in the sandbox before going live. Sandbox keys only work with
  the sandbox base URL; live keys only with live. Never mix them.
