# Systeme.io → BookVault webhook bridge

A small Vercel serverless function that connects Lindsay's book funnel to
BookVault's print-on-demand API. No Zapier, no paid middleware.

## What it does

1. Systeme.io sends a **New sale** webhook to this function whenever
   someone buys in the funnel.
2. The function checks the sale's products. If the sale contains the
   physical **book** and/or the physical **journal**, it places a print
   order with BookVault for exactly those items, shipped to the buyer's
   address. One BookVault order per Systeme.io sale, with
   `DocRef: SIO-<systeme order id>` so every order can be traced back.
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
        │  POST https://api.bookvault.app/v3/Order
        ▼
BookVault prints + ships to the buyer. Lindsay ships nothing.
```

## Files

| File | What it is |
| --- | --- |
| `api/systeme-to-bookvault.js` | The whole bridge. One file, no dependencies (Node 18+, global `fetch` + `node:crypto`). |
| `.env.example` | Every setting the function needs, with blanks. Copy to `.env.local` for local tests; set the same values in Vercel. |
| `test/sample-sale-new-v2.json` | A fake V2 (current) Systeme.io sale payload: book + course upsell. |
| `test/sample-sale-v1.json` | A fake V1 (automation-rule) sale payload: book + journal bump. |
| `README.md` | This file. |

## What you must supply

| Setting | Where you get it |
| --- | --- |
| `BOOKVAULT_API_KEY` | BookVault portal → **Apps** → **BookVault API** → Generate Credentials → Generate New Key. It starts with `bv_`. It is shown **once only** — copy it into Vercel immediately. If you lose it, generate a new one. |
| `SYSTEME_WEBHOOK_SECRET` | Created when you make the webhook in Systeme.io (below). Systeme.io shows it once — copy it into Vercel at once. |
| `BOOK_ISBN` | The ISBN of the book title as set up in the BookVault portal. Two ISBNs exist: **9798190539929** (likely the KDP edition) and **9798997652708** (Ingram edition, publisher listed as Lindsay Greear). **Confirm which one you own in Bowker (MyIdentifiers) before using one here.** The KDP one may be a free KDP ISBN locked to KDP. |
| `JOURNAL_ISBN` | The ISBN of the journal title in the BookVault portal. The journal's page count, trim and list price are **still unverified** — confirm them in your KDP dashboard first, then set the journal up as a title in BookVault. |
| `BOOK_PRODUCT_IDS` / `JOURNAL_PRODUCT_IDS` | The Systeme.io physical-product IDs for the book and journal. Most reliable way to match. Find them in the first logged webhook payload (the `physicalProduct.id` values), or in Systeme.io under Products. Optional if you use names. |
| `BOOK_PRODUCT_NAMES` / `JOURNAL_PRODUCT_NAMES` | Fallback match on the product name (case-insensitive, "contains"). Pre-filled with "Who Told You That?" for the book; fill in the journal's exact product name. |
| `BOOKVAULT_PRODUCTION_LEVEL` | Default `Standard` (from BookVault's documented example). |
| `BOOKVAULT_DISPATCH_SERVICE` | Default `CheapestTracked` (from BookVault's documented example). |
| `LOG_RAW_PAYLOAD` | Leave `false` except while diagnosing the first test order (see Testing). |

Nothing else is needed. No Zapier account, no Make account, no extra
subscription. The function runs on Vercel's free tier for this volume.

## Deploy on Vercel

1. In Vercel, create a new project from this folder (`funnel-bridge`).
   The function lives at `api/systeme-to-bookvault.js`, so Vercel serves
   it at `https://<your-project>.vercel.app/api/systeme-to-bookvault`.
2. In the project dashboard, go to **Settings → Environment Variables**
   and add every variable from `.env.example` (see the table above).
   Redeploy after adding them.
3. Open `https://<your-project>.vercel.app/api/systeme-to-bookvault`
   in a browser. You should see
   `{"status":"ok","service":"systeme-to-bookvault",...}` with
   `configured` showing `true` for the keys you set. If any show
   `false`, that variable is missing.

## Point Systeme.io at it

1. In Systeme.io, click your profile picture → **Settings** →
   **Webhooks** → **Create**.
2. Name it `BookVault print orders`. Paste the Vercel URL from above.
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

1. Set `LOG_RAW_PAYLOAD=true` in Vercel and redeploy.
2. Place a **test order** yourself through the funnel (book only, then
   a second test with book + journal bump if you can).
3. Check the Vercel logs (dashboard → your project → Logs). You should
   see `signature-ok`, then either `bookvault-order-placed` or one of
   the failure events below.
4. **Check the logged payload for the address.** This is the most
   important test. Look at the `fields` object in the raw payload: does
   it contain `street_address`, `city`, and a state? See "If the address
   is incomplete" below.
5. Check the BookVault dashboard for the order (`DocRef: SIO-<order
   id>`). Confirm the title, quantity, address and shipping service.
6. Set `LOG_RAW_PAYLOAD=false` and redeploy. The raw payload contains
   the customer's name, email and address — it must not stay on.

Note: the included `test/sample-sale-new-v2.json` is faithful to the
documented V2 fields, so it has **no street address or city**. Sending
it at the function should produce `address-incomplete` — that is the
expected result, and it demonstrates the gap described below.
`test/sample-sale-v1.json` has the full address, so it exercises the
whole path through to the BookVault call.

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
  `address-incomplete`, answers 200, and **places no print order**.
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

## What remains unverified

These are open questions the docs did not settle. Do not treat them as
decided until a real test order settles them.

1. **Journal specs.** Page count, trim and list price are unverified
   (the $11.99 list price is inferred from royalty math). Confirm in
   the KDP dashboard, then set the journal up as a BookVault title.
2. **ISBN ownership.** Confirm in Bowker MyIdentifiers which of
   9798190539929 / 9798997652708 you own before putting one in
   `BOOK_ISBN`. The other may be locked to its platform.
3. **The ISBN field name in a standard order line.** The code sends
   `{ Quantity: 1, ISBN: "<isbn>" }`. BookVault's help page says a
   standard order line supplies "an ISBN" (instead of a
   `TransientRequest`), and Zapier's BookVault action plus BookVault's
   MCP `place_order` tool both name the field `ISBN`. The casing is
   still unconfirmed against BookVault's own API reference, because
   its Swagger page is a JavaScript app that could not be read as text.
   Confirm at https://api.bookvault.app/documentation before the
   first real order. If BookVault rejects the order, this is the first
   thing to check.
4. **Whether a print-partner field is needed.** BookVault's MCP
   `place_order` tool lists "partner" as an input, but the help-page
   order example has no partner field. The code sends none. If
   BookVault rejects the order, check the API reference.
5. **Whether an order bump / one-click upsell fires its own separate
   SALE_NEW event.** Systeme.io's own docs do not say. Third-party
   evidence (AnyTrack's Systeme.io guide) says an upsell processed as
   its own purchase sends a **second** webhook ~50ms later, while a
   bundled order sends one. The bridge is built defensively for both:
   it filters by physical product, so a course-only upsell webhook is
   ignored. But if the journal bump arrives as its own webhook, it
   becomes its own BookVault order (its own shipment, its own
   shipping charge). The first real book+journal order will show
   which pattern Systeme.io uses.
6. **Whether a combined book+journal order ships as one shipment.**
   BookVault takes one order with two order lines, which is how the
   bridge sends it — but combined shipping is unverified until a real
   two-line order is placed.
7. **County = US state.** The bridge maps the buyer's state to
   BookVault's `County` address field. That mapping is assumed from
   BookVault's UK-style address shape and is unconfirmed for US
   orders. If BookVault rejects a US address, check with their support.
8. **BookVault error responses.** The error shape is unconfirmed (the
   API reference could not be read as text). The bridge logs the raw
   status and body of any rejection, so the first failure will show
   exactly what BookVault said.

## Troubleshooting

| Symptom | What it means / what to do |
| --- | --- |
| `GET` shows `configured: false` for a key | That environment variable is missing in Vercel. Add it and redeploy. |
| `bad-signature` in the logs | The webhook secret in Vercel does not match the one in Systeme.io. Copy it again from Systeme.io (it is shown once at creation; if lost, create a new webhook). |
| `address-incomplete` in the logs | See "If the address is incomplete" above. |
| `bookvault-rejected` in the logs | BookVault refused the order. Read the logged status and body — it names the problem (often the ISBN field, a missing title, or an address field). Check the DocRef in the BookVault dashboard before retrying. |
| `bookvault-unreachable` in the logs | The request to BookVault failed (network/timeout). Systeme.io will retry. Before manually re-running, check the BookVault dashboard for `DocRef: SIO-<order id>` so the same order is never printed twice. |
| Webhook stops arriving | Systeme.io auto-disables a subscription if its success rate drops below 80% over 5 days. Check the webhook's logs in Systeme.io (Settings → Webhooks → … → View logs) and re-enable it after fixing the cause. |
| Function times out | Vercel's free tier allows 10-second functions. The BookVault call is normally fast. If it ever times out, the order may still have been placed — check the BookVault dashboard for the DocRef before retrying. |

## Verified vs still unknown — summary

**Verified from the docs:**

- BookVault create-order endpoint: `POST https://api.bookvault.app/v3/Order`
  (help.bookvault.app/fulfilling-personalized-books).
- Auth: `Authorization: basic bv_YOUR_API_KEY`; key from the portal at
  Apps → BookVault API → Generate Credentials, shown once
  (help.bookvault.app/api-setup).
- Order body fields: `DocRef`, `Address` (`Addressee`, `Address1`,
  `Address2`, `Town`, `County`, `Postcode`, `Country { ISO_Code }`,
  `TelNumber`, `Email`), `ProductionLevel` (`Standard`),
  `DispatchRequest { RequestedService }` (`CheapestTracked`),
  `OrderLines [ { Quantity, … } ]` (same help page).
- Standard titles' files must be uploaded manually in the portal; the
  API cannot upload them (api-setup).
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
- BookVault print cost $2.55 and USPS $6.43 to 45879 were verified by a
  live Quote Tool run on Nov 30 (see the funnel map file); production
  is 7–10 working days.

**Still unknown (see "What remains unverified" above):** journal
specs; ISBN ownership; the exact ISBN key casing in a standard order
line; whether a partner field is needed; whether bump/upsell fire
separate SALE_NEW events; whether a combined order ships as one
shipment; whether `County` is the right field for a US state;
BookVault's error response shape.

## Doc URLs used

- https://help.bookvault.app/api-setup — API key generation, auth header, file-upload limit
- https://help.bookvault.app/fulfilling-personalized-books — POST /v3/Order and the full order body example
- https://api.bookvault.app — API home (links to the reference below)
- https://api.bookvault.app/documentation — API reference index (Swagger UI; JavaScript-rendered, not readable as text on Nov 30 — this is why the ISBN key casing is unconfirmed)
- https://developer.systeme.io/docs/webhooks — webhook setup, headers, HMAC verification, retries, auto-disable
- https://developer.systeme.io/docs/webhooks-events — event list (`SALE_NEW`, `SALE_CANCELED`, …)
- https://developer.systeme.io/docs/webhooks-events-new-sale — full V2 `SALE_NEW` payload definition
- https://help.systeme.io/article/144-how-to-create-and-trigger-a-webhook-after-an-opt-in-or-a-sale — V1 webhook payloads, including the NEW SALE example
- https://help.systeme.io/article/2930-how-to-use-systeme-ios-webhook-service — webhook setup in the dashboard, origin IPs
- https://readme.anytrack.io/docs/systemeio — third-party evidence on bump/upsell webhook behaviour (two webhooks ~50ms apart when an upsell is its own purchase)

## Safety notes

- The bridge **fails closed** without `SYSTEME_WEBHOOK_SECRET` or
  `BOOKVAULT_API_KEY`: it returns 500 and places no order.
- Every BookVault order uses `DocRef: SIO-<systeme order id>`, so a
  duplicate can be spotted in the BookVault dashboard before it is
  printed twice.
- No credentials are stored in this folder. `.env.example` has blanks
  only. Never commit a filled-in `.env` file.
- Nothing here is deployed. Deploying is a manual step (see above),
  and no real order has been placed.
