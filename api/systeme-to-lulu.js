/**
 * Systeme.io -> Lulu Print API webhook bridge
 * ============================================
 * Vercel serverless function. Receives Systeme.io "New sale" webhooks,
 * keeps only orders that contain the physical book and/or journal, and
 * places a print job with Lulu through its Print API.
 *
 * This is the LIVE bridge. The BookVault version
 * (api/systeme-to-bookvault.js) is left untouched as the fallback.
 * Lindsay chose Lulu on Nov 30, 2026: 3-5 business day production
 * instead of BookVault's 7-10 working days, and no setup fee.
 *
 * Course-only sales (including a one-click upsell accepted on its own)
 * never reach Lulu: they contain no physical product, so the function
 * answers 200 and does nothing.
 *
 * No dependencies. Uses global fetch and node:crypto (Node 18+).
 *
 * ---- How Lulu differs from BookVault (matters for setup) ----
 * - Lulu has no "titles" in a portal. Every print job carries the
 *   print files as public URLs (cover + interior PDF per line item),
 *   so the four PDF URLs below must be hosted somewhere Lulu can
 *   download them from (see README: put them in the Vercel project's
 *   public/ folder, or any stable public URL).
 * - Lulu needs no ISBN. The product is identified by pod_package_id,
 *   a 27-character code for trim + ink + quality + binding + paper +
 *   finish. Page count does NOT change the pod_package_id; it changes
 *   the cover PDF's spine width, so the cover must be built for the
 *   right page count (use Lulu's cover-dimensions endpoint or the
 *   template from the Pricing Calculator).
 * - Auth is OAuth2 client credentials: client key + secret from the
 *   Lulu developer portal, exchanged for a short-lived bearer token
 *   at the Keycloak token endpoint. The bridge fetches and caches the
 *   token in memory (module scope) and refreshes it when it expires.
 * - Payment: a new print job sits UNPAID until paid. With a credit
 *   card on file in the Lulu developer account, Lulu charges the card
 *   automatically when the job goes to production. WITHOUT a card on
 *   file, jobs pile up UNPAID and nothing prints. The card is a
 *   setup step, not optional (see README).
 * - Sandbox: Lulu offers a sandbox (api.sandbox.lulu.com, separate
 *   account at developers.sandbox.lulu.com). Sandbox jobs are never
 *   printed or charged. Point LULU_API_BASE_URL at the sandbox plus
 *   sandbox credentials to test for real before going live.
 *
 * ---- What is VERIFIED from Lulu's own docs (see README.md) ----
 * - Print-job endpoint: POST https://api.lulu.com/print-jobs/
 * - Auth: POST https://api.lulu.com/auth/realms/glasstree/protocol/openid-connect/token,
 *   grant_type=client_credentials, Basic auth base64(client_key:client_secret).
 *   Returns access_token (+ expires_in). Subsequent calls use
 *   `Authorization: Bearer <access_token>`.
 * - Sandbox base: https://api.sandbox.lulu.com (same paths, separate account/keys).
 * - Print-job body: line_items[] with title, quantity, external_id and
 *   printable_normalization { cover: { source_url }, interior:
 *   { source_url }, pod_package_id }; shipping_address { name, street1,
 *   street2, city, state_code, country_code, postcode, phone_number };
 *   shipping_level; contact_email; external_id; optional production_delay.
 * - pod_package_id for the book: 0600X0900BWSTDPB060UW444MXX
 *   (6x9, black & white, standard quality, perfect binding, 60# uncoated
 *   white 444 ppi, matte cover, no linen, no foil). This exact string
 *   appears in Lulu's own help articles and in real Print API job
 *   responses for 6x9 B&W paperbacks. Lulu displays the same SKU with
 *   dots (0600X0900.BW.STD.PB.060UW444.MXX); the API field takes the
 *   undotted 27-character string.
 * - Shipping levels (5): MAIL (slowest, tracking may not be available),
 *   PRIORITY_MAIL (USPS Priority, ~2-3 days), GROUND (tracked courier
 *   ground, typically 3-5 business days in the US), EXPEDITED (2nd day),
 *   EXPRESS (overnight). Default here is GROUND: tracked, ~3-5 days.
 * - Production: 3-5 business days (Lulu's own guide and blog).
 * - Payment: "After a Print-Job has been created successfully, it will
 *   remain in an UNPAID state until it is paid for through the developer
 *   portal. However, you can automate the process by putting a credit
 *   card on file. Then, the Print-Job will automatically transition to
 *   the PRODUCTION_DELAY status and your card will [be] charged when the
 *   Print-Job is sent to production." (api.lulu.com/docs, "Automation
 *   and Payment".) The Getting Started Guide says the same: the card on
 *   file is charged for printing, shipping and the fulfillment fee.
 * - The shipping address must contain a phone number; if neither the
 *   account nor the address has one, the job cannot be created.
 * - Systeme.io V2 webhook: header X-Webhook-Event: SALE_NEW, signature in
 *   X-Webhook-Signature (HMAC-SHA256 over the normalized payload, using
 *   the webhook secret). Retries up to 12 times over ~5 days.
 * - Systeme.io V1 webhook (automation-rule "Send webhook" action):
 *   body.type === "customer.sale.completed", no signature header.
 *
 * ---- TO CONFIRM before going live (marked in the code / README) ----
 * 1. The journal's pod_package_id. It depends on the journal's trim,
 *    paper and binding, which are still unknown (page count, trim and
 *    list price unverified). Fill in LULU_JOURNAL_POD_PACKAGE_ID once
 *    the specs are known; confirm it in Lulu's Pricing Calculator. The
 *    bridge refuses to send a journal line item without it.
 * 2. The fulfillment fee on Print API jobs. Lulu's API Getting Started
 *    Guide lists USD 0.75 per order; Lulu Direct's published fee is
 *    USD 1.75 per order. The first real job's costs will show which
 *    one applies to Print API jobs. The margin math in the funnel map
 *    uses $1.75, so if it is $0.75 the net is ~$1 better per order.
 * 3. Whether a print-partner field is needed. (No — not in Lulu's API.)
 *    Kept here only so the BookVault version's open question is not
 *    silently carried over: Lulu's print-job schema has no partner field.
 * 4. Whether the V2 SALE_NEW webhook carries a full street address. The
 *    documented V2 customer.fields list has NO street_address, city or
 *    state (only postcode, country, first_name, surname, phone_number,
 *    company_name). The V1 payload DOES include street_address and city.
 *    The first test order will show what actually arrives. If the address
 *    is incomplete this function logs ADDRESS_INCOMPLETE and places no
 *    order; switch the trigger to the V1 automation-rule webhook, which
 *    documents the full address.
 * 5. Whether a US order without a state is accepted. Lulu's address
 *    wants state_code; the documented V1 fields do not list a state.
 *    The bridge maps full state names to 2-letter codes and omits
 *    state_code when none is known, logging a warning. If Lulu rejects
 *    a stateless US address, the fix is to make sure Systeme.io's
 *    checkout collects the state and that it arrives in the payload.
 * 6. Whether an order bump / one-click upsell fires its own separate
 *    SALE_NEW event. Systeme.io's own docs do not say. Third-party
 *    evidence (AnyTrack) says an upsell processed as its own purchase
 *    sends a second webhook ~50ms later, while a bundled order sends one.
 *    This code handles both: it filters by physical product, so a
 *    course-only upsell webhook is ignored. But if a journal bump arrives
 *    as its own webhook, it becomes its own Lulu print job (its own
 *    shipment). Confirm with the first real book+journal order.
 * 7. Whether a combined book+journal print job ships as one shipment.
 *    Lulu takes one print job with two line items, which is how the
 *    bridge sends it — but combined shipping is unverified until a real
 *    two-line job is placed.
 * 8. The default production delay. The bridge does not send
 *    production_delay, so Lulu's default applies (jobs wait in
 *    PRODUCTION_DELAY before printing, which is also the window to
 *    cancel a bad order). The length of the default is not documented
 *    in the pages checked; the first real job will show it.
 */

const crypto = require('node:crypto');

const LULU_TOKEN_PATH = '/auth/realms/glasstree/protocol/openid-connect/token';
const LULU_PRINT_JOBS_PATH = '/print-jobs/';

// The book: 6x9 in, black & white, standard quality, perfect binding,
// 60# uncoated white (444 ppi), matte cover, no linen, no foil.
// Verified string — see the header comment.
const DEFAULT_BOOK_POD_PACKAGE_ID = '0600X0900BWSTDPB060UW444MXX';

// ---------------------------------------------------------------------------
// Config — every value comes from environment variables. Nothing real is
// hardcoded here except the book's pod_package_id default (above) and the
// contact-email fallback; see .env.example for what to fill in.
// ---------------------------------------------------------------------------
function getConfig() {
  const list = (value) =>
    (value || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

  return {
    luluClientKey: process.env.LULU_CLIENT_KEY || '',
    luluClientSecret: process.env.LULU_CLIENT_SECRET || '',
    luluApiBaseUrl: (process.env.LULU_API_BASE_URL || 'https://api.lulu.com').replace(/\/$/, ''),
    luluContactEmail: process.env.LULU_CONTACT_EMAIL || 'hello@lindsaygreear.com',
    systemeWebhookSecret: process.env.SYSTEME_WEBHOOK_SECRET || '',
    // Match products by Systeme.io physical-product id first (most reliable),
    // otherwise by name. Names are matched case-insensitively, "contains".
    bookProductIds: list(process.env.BOOK_PRODUCT_IDS),
    journalProductIds: list(process.env.JOURNAL_PRODUCT_IDS),
    bookProductNames: list(process.env.BOOK_PRODUCT_NAMES),
    journalProductNames: list(process.env.JOURNAL_PRODUCT_NAMES),
    // Lulu product + file settings. The journal's pod_package_id has NO
    // default on purpose: its specs are unknown, and sending a guessed
    // SKU would print the wrong book. The bridge refuses a journal line
    // item until it is set (see buildLuluPrintJob).
    bookPodPackageId: process.env.LULU_BOOK_POD_PACKAGE_ID || DEFAULT_BOOK_POD_PACKAGE_ID,
    journalPodPackageId: process.env.LULU_JOURNAL_POD_PACKAGE_ID || '',
    bookCoverUrl: process.env.LULU_BOOK_COVER_URL || '',
    bookInteriorUrl: process.env.LULU_BOOK_INTERIOR_URL || '',
    journalCoverUrl: process.env.LULU_JOURNAL_COVER_URL || '',
    journalInteriorUrl: process.env.LULU_JOURNAL_INTERIOR_URL || '',
    // GROUND = tracked courier ground, typically 3-5 business days in the US.
    shippingLevel: process.env.LULU_SHIPPING_LEVEL || 'GROUND',
    // Optional: delay (minutes, 60-2880) before Lulu sends the job to
    // production. Unset = Lulu's default. See TO CONFIRM 8 above.
    productionDelayMinutes: process.env.LULU_PRODUCTION_DELAY_MINUTES || '',
    logRawPayload: process.env.LOG_RAW_PAYLOAD === 'true',
  };
}

// ---------------------------------------------------------------------------
// Logging. Structured JSON so Vercel's log view stays readable. Customer
// PII is never logged unless LOG_RAW_PAYLOAD is turned on for diagnosis.
// ---------------------------------------------------------------------------
function log(level, event, data) {
  const entry = { level, event, ...data };
  if (level === 'error') console.error(JSON.stringify(entry));
  else console.log(JSON.stringify(entry));
}

// ---------------------------------------------------------------------------
// Best-effort in-memory dedupe of redelivered webhook messages. This only
// helps when a retry lands on the same warm instance, so it is NOT real
// idempotency. Real protection is the external_id (SIO-<systeme order id>):
// before manually re-running a failed order, check the Lulu dashboard for
// that external_id so the same order is never printed twice.
// ---------------------------------------------------------------------------
const seenMessageIds = new Set();
function alreadySeen(messageId) {
  if (!messageId) return false;
  if (seenMessageIds.has(messageId)) return true;
  seenMessageIds.add(messageId);
  if (seenMessageIds.size > 1000) {
    const first = seenMessageIds.values().next().value;
    seenMessageIds.delete(first);
  }
  return false;
}

// ---------------------------------------------------------------------------
// Systeme.io HMAC verification (documented at developer.systeme.io/docs/webhooks).
// The signature is HMAC-SHA256 of the payload, hex-encoded, using the
// webhook secret. Before hashing, the payload is normalized: compact JSON,
// non-ASCII characters escaped as \uXXXX, forward slashes escaped as \/
// (their example: "http:\/\/example.com", "Pr\u00e9nom").
// Two attempts are made: the raw body exactly as received, then the
// normalized re-serialization. Which one matched is logged, so the first
// real delivery tells us which form Systeme.io actually signs.
// ---------------------------------------------------------------------------
function normalizeForHmac(parsedBody) {
  return JSON.stringify(parsedBody)
    .replace(/[\u0080-\uFFFF]/g, (ch) =>
      '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'),
    )
    .replace(/\//g, '\\/');
}

function hmacHex(secret, text) {
  return crypto.createHmac('sha256', secret).update(text, 'utf8').digest('hex');
}

function safeEqual(a, b) {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function verifySignature(rawBody, parsedBody, signature, secret) {
  if (!signature) return { ok: false, method: null, reason: 'no-signature-header' };
  if (safeEqual(hmacHex(secret, rawBody), signature)) {
    return { ok: true, method: 'raw-body' };
  }
  if (safeEqual(hmacHex(secret, normalizeForHmac(parsedBody)), signature)) {
    return { ok: true, method: 'normalized-body' };
  }
  return { ok: false, method: null, reason: 'mismatch' };
}

// ---------------------------------------------------------------------------
// Payload parsing. Two shapes exist:
//   V2 (account webhook, current): X-Webhook-Event: SALE_NEW. Body has
//       customer, order, orderItem.resources[], pricePlan.
//   V1 (automation-rule "Send webhook" action): body.type is
//       "customer.sale.completed" and the sale lives under body.data.
// Both are normalized into one internal order:
//   { version, systemeOrderId, customerEmail, fields, items: [...] }
// where each item is { kind: 'book' | 'journal' | 'course' | 'other-physical' | 'other',
//                      name, productId }
// ---------------------------------------------------------------------------
function classifyResource(resource, cfg) {
  const physical = resource.physicalProduct || resource.physical_product || null;
  if (physical) {
    const productId = physical.id != null ? String(physical.id) : '';
    const name = (physical.name || '').trim();
    const nameLower = name.toLowerCase();
    // Exact product-ID match wins outright. It is the reliable match;
    // names are only a fallback (see .env.example).
    if (productId && cfg.bookProductIds.includes(productId)) {
      return { kind: 'book', name, productId };
    }
    if (productId && cfg.journalProductIds.includes(productId)) {
      return { kind: 'journal', name, productId };
    }
    // Name fallback: journal patterns are checked BEFORE book patterns,
    // because the journal's product name contains the book's title
    // ("Who Told You That? - Guided Journal" contains
    // "Who Told You That?"). Checking book first would misclassify the
    // journal as a second book. The book's name never contains "journal",
    // so checking journal first cannot misclassify the book.
    for (const pattern of cfg.journalProductNames) {
      if (pattern && nameLower.includes(pattern.toLowerCase())) {
        return { kind: 'journal', name, productId };
      }
    }
    for (const pattern of cfg.bookProductNames) {
      if (pattern && nameLower.includes(pattern.toLowerCase())) {
        return { kind: 'book', name, productId };
      }
    }
    return { kind: 'other-physical', name, productId };
  }
  if (resource.course || resource.courseBundle || resource.course_bundle) {
    const course = resource.course || resource.courseBundle || resource.course_bundle;
    return { kind: 'course', name: (course && course.name) || '', productId: '' };
  }
  return { kind: 'other', name: '', productId: '' };
}

function parseSystemePayload(body, eventHeader) {
  // V2 shape.
  if (eventHeader === 'SALE_NEW' || body.orderItem) {
    const resources = (body.orderItem && body.orderItem.resources) || [];
    return {
      version: 'v2',
      systemeOrderId: body.order && body.order.id != null ? String(body.order.id) : '',
      customerEmail: (body.customer && body.customer.email) || '',
      fields: (body.customer && body.customer.fields) || {},
      rawResources: resources,
    };
  }
  // V1 shape.
  if (body.type === 'customer.sale.completed' && body.data) {
    const data = body.data;
    const resources =
      (data.order_item && data.order_item.resources) || [];
    return {
      version: 'v1',
      systemeOrderId: data.order && data.order.id != null ? String(data.order.id) : '',
      customerEmail: (data.customer && data.customer.email) || '',
      fields: (data.customer && data.customer.fields) || {},
      rawResources: resources,
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Address extraction. The field names below are the ones Systeme.io
// documents (V1: street_address, city, postcode, country, first_name,
// surname, phone_number; V2: first_name, surname, phone_number, postcode,
// country, company_name) plus best-effort extras (state / region / county /
// province, address1) in case the live payload carries more than the docs
// list. Lulu's shipping address wants state_code (2 letters for the US),
// so full US state names are mapped below.
// ---------------------------------------------------------------------------
function extractAddress(fields, customerEmail) {
  const pick = (...keys) => {
    for (const key of keys) {
      const value = fields[key];
      if (value != null && String(value).trim() !== '') return String(value).trim();
    }
    return '';
  };
  return {
    firstName: pick('first_name', 'firstname'),
    lastName: pick('surname', 'last_name', 'lastname'),
    phone: pick('phone_number', 'phone'),
    street: pick('street_address', 'address1', 'address_line_1', 'street'),
    city: pick('city', 'town'),
    state: pick('state', 'region', 'county', 'province'),
    postcode: pick('postcode', 'postal_code', 'zip', 'zip_code'),
    country: pick('country'),
    email: customerEmail,
  };
}

// US state name -> 2-letter code, for Lulu's state_code field. If the
// payload already carries a 2-letter code it passes through unchanged.
const US_STATE_CODES = {
  alabama: 'AL', alaska: 'AK', arizona: 'AZ', arkansas: 'AR', california: 'CA',
  colorado: 'CO', connecticut: 'CT', delaware: 'DE', 'district of columbia': 'DC',
  florida: 'FL', georgia: 'GA', hawaii: 'HI', idaho: 'ID', illinois: 'IL',
  indiana: 'IN', iowa: 'IA', kansas: 'KS', kentucky: 'KY', louisiana: 'LA',
  maine: 'ME', maryland: 'MD', massachusetts: 'MA', michigan: 'MI',
  minnesota: 'MN', mississippi: 'MS', missouri: 'MO', montana: 'MT',
  nebraska: 'NE', nevada: 'NV', 'new hampshire': 'NH', 'new jersey': 'NJ',
  'new mexico': 'NM', 'new york': 'NY', 'north carolina': 'NC',
  'north dakota': 'ND', ohio: 'OH', oklahoma: 'OK', oregon: 'OR',
  pennsylvania: 'PA', 'rhode island': 'RI', 'south carolina': 'SC',
  'south dakota': 'SD', tennessee: 'TN', texas: 'TX', utah: 'UT',
  vermont: 'VT', virginia: 'VA', washington: 'WA', 'west virginia': 'WV',
  wisconsin: 'WI', wyoming: 'WY',
};

// Small map for country names Systeme.io might send instead of a 2-letter
// code. A 2-letter code passes through uppercased as-is.
const COUNTRY_CODES = {
  'united states': 'US', usa: 'US', 'united kingdom': 'GB', 'great britain': 'GB',
  uk: 'GB', england: 'GB', canada: 'CA', australia: 'AU', 'new zealand': 'NZ',
  ireland: 'IE',
};

function toStateCode(state) {
  if (!state) return '';
  const trimmed = state.trim();
  if (/^[A-Za-z]{2}$/.test(trimmed)) return trimmed.toUpperCase();
  return US_STATE_CODES[trimmed.toLowerCase()] || trimmed;
}

function toCountryCode(country) {
  if (!country) return '';
  const trimmed = country.trim();
  if (/^[A-Za-z]{2}$/.test(trimmed)) return trimmed.toUpperCase();
  return COUNTRY_CODES[trimmed.toLowerCase()] || trimmed;
}

// ---------------------------------------------------------------------------
// Lulu auth: OAuth2 client credentials (OpenID Connect) against Lulu's
// Keycloak token endpoint. The token is cached in module memory until
// ~30 seconds before it expires, so a warm Vercel instance reuses it
// across deliveries. The cache is per-instance only — cold starts fetch
// a fresh token, which is fine: the token endpoint is cheap and the
// client-credentials grant has no user interaction.
// ---------------------------------------------------------------------------
let cachedToken = null; // { accessToken, expiresAtMs }

async function getAccessToken(cfg, fetchFn) {
  const now = Date.now();
  if (cachedToken && cachedToken.expiresAtMs > now + 30000) {
    return cachedToken.accessToken;
  }
  const basic = Buffer.from(`${cfg.luluClientKey}:${cfg.luluClientSecret}`, 'utf8').toString('base64');
  const res = await fetchFn(`${cfg.luluApiBaseUrl}${LULU_TOKEN_PATH}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: `Basic ${basic}`,
    },
    body: 'grant_type=client_credentials',
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Lulu token request failed (${res.status}): ${text}`);
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new Error('Lulu token response was not JSON');
  }
  if (!data.access_token) {
    throw new Error('Lulu token response had no access_token');
  }
  const expiresInMs = (Number(data.expires_in) || 300) * 1000;
  cachedToken = { accessToken: data.access_token, expiresAtMs: now + expiresInMs };
  return data.access_token;
}

// ---------------------------------------------------------------------------
// Build the Lulu print-job body. One print job per Systeme.io sale, with
// one line item per physical product (book and/or journal), so a combined
// order ships together. external_id ties the job back to the Systeme.io
// order (SIO-<order id>), the same traceability the BookVault bridge
// had with DocRef.
// ---------------------------------------------------------------------------
function buildLuluPrintJob(order, address, cfg) {
  const lineItems = [];
  const systemeOrderId = order.systemeOrderId;

  if (order.items.some((item) => item.kind === 'book')) {
    if (!cfg.bookCoverUrl || !cfg.bookInteriorUrl) {
      throw new Error('LULU_BOOK_COVER_URL / LULU_BOOK_INTERIOR_URL are not configured');
    }
    const bookName =
      (order.items.find((item) => item.kind === 'book') || {}).name || 'Who Told You That?';
    lineItems.push({
      title: bookName,
      quantity: 1,
      external_id: `SIO-${systemeOrderId}-book`,
      printable_normalization: {
        cover: { source_url: cfg.bookCoverUrl },
        interior: { source_url: cfg.bookInteriorUrl },
        pod_package_id: cfg.bookPodPackageId,
      },
    });
  }

  if (order.items.some((item) => item.kind === 'journal')) {
    // TO CONFIRM 1: the journal's pod_package_id is not guessed. Its
    // specs (trim, paper, binding) are still unknown.
    if (!cfg.journalPodPackageId) {
      throw new Error(
        'LULU_JOURNAL_POD_PACKAGE_ID is not configured — set it once the journal specs are known (see README)',
      );
    }
    if (!cfg.journalCoverUrl || !cfg.journalInteriorUrl) {
      throw new Error('LULU_JOURNAL_COVER_URL / LULU_JOURNAL_INTERIOR_URL are not configured');
    }
    const journalName =
      (order.items.find((item) => item.kind === 'journal') || {}).name ||
      'Who Told You That? - Guided Journal';
    lineItems.push({
      title: journalName,
      quantity: 1,
      external_id: `SIO-${systemeOrderId}-journal`,
      printable_normalization: {
        cover: { source_url: cfg.journalCoverUrl },
        interior: { source_url: cfg.journalInteriorUrl },
        pod_package_id: cfg.journalPodPackageId,
      },
    });
  }

  // Lulu's shipping address. street2 is not collected by Systeme.io's
  // checkout, so it is omitted. phone_number is included when the
  // buyer gave one; Lulu falls back to the phone on the developer
  // account when it is missing, so put one there (see README).
  const shippingAddress = {
    name: `${address.firstName} ${address.lastName}`.trim(),
    street1: address.street,
    city: address.city,
    country_code: toCountryCode(address.country),
    postcode: address.postcode,
  };
  const stateCode = toStateCode(address.state);
  if (stateCode) shippingAddress.state_code = stateCode;
  if (address.phone) shippingAddress.phone_number = address.phone;

  const job = {
    line_items: lineItems,
    shipping_address: shippingAddress,
    shipping_level: cfg.shippingLevel,
    contact_email: cfg.luluContactEmail,
    external_id: `SIO-${systemeOrderId}`,
  };
  if (cfg.productionDelayMinutes) {
    job.production_delay = Number(cfg.productionDelayMinutes);
  }
  return job;
}

// ---------------------------------------------------------------------------
// Read the raw request body (needed for HMAC verification). Vercel Node
// functions give us the plain request stream; nothing here parses the
// body before we do.
// ---------------------------------------------------------------------------
function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function jsonResponse(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(body));
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------
async function handler(req, res) {
  const cfg = getConfig();

  // Smoke-test route: GET returns a plain status so deployment can be
  // checked without sending a webhook.
  if (req.method === 'GET') {
    return jsonResponse(res, 200, {
      status: 'ok',
      service: 'systeme-to-lulu',
      configured: {
        luluClientKey: Boolean(cfg.luluClientKey),
        luluClientSecret: Boolean(cfg.luluClientSecret),
        systemeWebhookSecret: Boolean(cfg.systemeWebhookSecret),
        bookPodPackageId: Boolean(cfg.bookPodPackageId),
        journalPodPackageId: Boolean(cfg.journalPodPackageId),
        bookCoverUrl: Boolean(cfg.bookCoverUrl),
        bookInteriorUrl: Boolean(cfg.bookInteriorUrl),
        journalCoverUrl: Boolean(cfg.journalCoverUrl),
        journalInteriorUrl: Boolean(cfg.journalInteriorUrl),
      },
    });
  }

  if (req.method !== 'POST') {
    return jsonResponse(res, 405, { error: 'method_not_allowed' });
  }

  // Fail closed: without the webhook secret we cannot tell a real Systeme.io
  // delivery from a forged one, and a forged one could spend real money on
  // print jobs. Without Lulu credentials we cannot place an order at all.
  // Configure both before going live.
  if (!cfg.systemeWebhookSecret) {
    log('error', 'not-configured', { reason: 'SYSTEME_WEBHOOK_SECRET is missing' });
    return jsonResponse(res, 500, { error: 'bridge_not_configured' });
  }
  if (!cfg.luluClientKey || !cfg.luluClientSecret) {
    log('error', 'not-configured', { reason: 'LULU_CLIENT_KEY / LULU_CLIENT_SECRET is missing' });
    return jsonResponse(res, 500, { error: 'bridge_not_configured' });
  }

  let rawBody;
  try {
    rawBody = await readRawBody(req);
  } catch (err) {
    log('error', 'read-body-failed', { message: err.message });
    return jsonResponse(res, 400, { error: 'unreadable_body' });
  }

  let body;
  try {
    body = JSON.parse(rawBody);
  } catch (err) {
    log('error', 'invalid-json', { message: err.message });
    return jsonResponse(res, 400, { error: 'invalid_json' });
  }

  if (cfg.logRawPayload) {
    // PII: only ever on for diagnosis of the first test order.
    log('info', 'raw-payload', { payload: body });
  }

  const eventHeader = req.headers['x-webhook-event'] || '';
  const messageId = req.headers['x-webhook-message-id'] || '';
  const signature = req.headers['x-webhook-signature'] || '';

  // Verify the signature when one is present (V2 account webhooks always
  // send one). A V2-shaped payload with NO signature is rejected: it is
  // either forged or a manual test, never a real Systeme.io delivery.
  // V1 automation-rule webhooks carry no signature; accept them but say so.
  if (signature) {
    const check = verifySignature(rawBody, body, signature, cfg.systemeWebhookSecret);
    if (!check.ok) {
      log('error', 'bad-signature', { reason: check.reason, event: eventHeader });
      return jsonResponse(res, 401, { error: 'bad_signature' });
    }
    log('info', 'signature-ok', { method: check.method, event: eventHeader });
  }

  // Ignore anything that is not a new sale. Answer 200 so the Systeme.io
  // subscription stays healthy (it auto-disables below an 80% success rate).
  const parsed = parseSystemePayload(body, eventHeader);
  if (!parsed) {
    log('info', 'ignored-event', { event: eventHeader || body.type || 'unknown' });
    return jsonResponse(res, 200, { ignored: true, reason: 'not_a_new_sale' });
  }
  if (parsed.version === 'v2' && !signature) {
    log('error', 'unsigned-v2-payload', { event: eventHeader });
    return jsonResponse(res, 401, { error: 'missing_signature' });
  }
  if (parsed.version === 'v1' && !signature) {
    log('info', 'unsigned-payload', {
      event: eventHeader,
      note: 'No X-Webhook-Signature header; expected for V1 automation-rule webhooks only.',
    });
  }
  if (eventHeader && eventHeader !== 'SALE_NEW') {
    log('info', 'ignored-event', { event: eventHeader });
    return jsonResponse(res, 200, { ignored: true, reason: 'not_a_new_sale' });
  }

  // Best-effort dedupe of Systeme.io retries (same message id).
  if (alreadySeen(messageId)) {
    log('info', 'duplicate-delivery', {
      systemeOrderId: parsed.systemeOrderId,
      messageId,
    });
    return jsonResponse(res, 200, { duplicate: true });
  }

  const items = parsed.rawResources.map((resource) => classifyResource(resource, cfg));
  const hasBook = items.some((item) => item.kind === 'book');
  const hasJournal = items.some((item) => item.kind === 'journal');

  // The safety filter: no physical book or journal in this sale means no
  // print job. This is what stops a course-only upsell from printing.
  if (!hasBook && !hasJournal) {
    log('info', 'skipped-no-physical-products', {
      systemeOrderId: parsed.systemeOrderId,
      version: parsed.version,
      itemKinds: items.map((item) => item.kind),
    });
    return jsonResponse(res, 200, { skipped: true, reason: 'no_physical_products' });
  }

  const address = extractAddress(parsed.fields, parsed.customerEmail);
  const missing = [];
  if (!address.street) missing.push('street_address');
  if (!address.city) missing.push('city');
  if (!address.postcode) missing.push('postcode');
  if (!address.country) missing.push('country');
  if (!address.firstName && !address.lastName) missing.push('name');
  if (!address.email) missing.push('email');

  if (missing.length > 0) {
    // Do NOT return 500: retrying will not make an address appear, and
    // repeated failures can auto-disable the webhook subscription. Log it
    // loudly and answer 200; the order needs manual handling. See README
    // "If the address is incomplete" — the likely fix is switching the
    // trigger to the V1 automation-rule webhook, which documents the
    // full street address.
    log('error', 'address-incomplete', {
      systemeOrderId: parsed.systemeOrderId,
      version: parsed.version,
      missing,
      fieldsPresent: Object.keys(parsed.fields),
    });
    return jsonResponse(res, 200, {
      error: 'address_incomplete',
      missing,
      systemeOrderId: parsed.systemeOrderId,
      note: 'No print order placed. See README: "If the address is incomplete".',
    });
  }

  // Warn (do not block) when a US order has no state: Lulu wants
  // state_code, and a stateless US address may be rejected. The first
  // test order settles whether Systeme.io sends one.
  if (toCountryCode(address.country) === 'US' && !address.state) {
    log('info', 'address-no-state', {
      systemeOrderId: parsed.systemeOrderId,
      note: 'US order with no state in the payload; state_code omitted from the Lulu address.',
    });
  }
  if (!address.phone) {
    log('info', 'address-no-phone', {
      systemeOrderId: parsed.systemeOrderId,
      note: 'No buyer phone in the payload; Lulu falls back to the phone on the developer account.',
    });
  }

  let luluJob;
  try {
    luluJob = buildLuluPrintJob(
      { systemeOrderId: parsed.systemeOrderId, items },
      address,
      cfg,
    );
  } catch (err) {
    log('error', 'build-order-failed', {
      systemeOrderId: parsed.systemeOrderId,
      message: err.message,
    });
    return jsonResponse(res, 500, { error: 'build_order_failed', message: err.message });
  }

  // Get a Lulu access token (cached in memory while valid).
  let accessToken;
  try {
    accessToken = await getAccessToken(cfg, fetch);
  } catch (err) {
    log('error', 'lulu-auth-failed', {
      systemeOrderId: parsed.systemeOrderId,
      externalId: luluJob.external_id,
      message: err.message,
    });
    return jsonResponse(res, 500, { error: 'lulu_auth_failed', message: err.message });
  }

  // Place the print job with Lulu. One retry on a 401: the cached token
  // may have expired between the check and the call.
  const printJobsUrl = `${cfg.luluApiBaseUrl}${LULU_PRINT_JOBS_PATH}`;
  let luluResponse;
  let luluText;
  let retriedAuth = false;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop
      luluResponse = await fetch(printJobsUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify(luluJob),
      });
      // eslint-disable-next-line no-await-in-loop
      luluText = await luluResponse.text();
    } catch (err) {
      log('error', 'lulu-request-failed', {
        systemeOrderId: parsed.systemeOrderId,
        externalId: luluJob.external_id,
        message: err.message,
      });
      // 500 so Systeme.io retries. Before manually re-running, check the
      // Lulu dashboard for external_id SIO-<order id> so the same order
      // is never printed twice.
      return jsonResponse(res, 500, { error: 'lulu_unreachable', message: err.message });
    }
    if (luluResponse.status === 401 && !retriedAuth) {
      retriedAuth = true;
      cachedToken = null;
      try {
        // eslint-disable-next-line no-await-in-loop
        accessToken = await getAccessToken(cfg, fetch);
      } catch (err) {
        log('error', 'lulu-auth-failed', {
          systemeOrderId: parsed.systemeOrderId,
          externalId: luluJob.external_id,
          message: err.message,
        });
        return jsonResponse(res, 500, { error: 'lulu_auth_failed', message: err.message });
      }
      continue;
    }
    break;
  }

  if (!luluResponse.ok) {
    log('error', 'lulu-rejected', {
      systemeOrderId: parsed.systemeOrderId,
      externalId: luluJob.external_id,
      status: luluResponse.status,
      body: luluText,
    });
    return jsonResponse(res, 500, {
      error: 'lulu_rejected',
      status: luluResponse.status,
      detail: luluText,
    });
  }

  let luluResult = null;
  try {
    luluResult = JSON.parse(luluText);
  } catch (err) {
    luluResult = { raw: luluText };
  }

  log('info', 'lulu-order-placed', {
    systemeOrderId: parsed.systemeOrderId,
    externalId: luluJob.external_id,
    hasBook,
    hasJournal,
    luluStatus: luluResponse.status,
    luluJobId: luluResult && luluResult.id,
    luluJobStatus: luluResult && luluResult.status && luluResult.status.name,
    luluCosts: luluResult && luluResult.costs,
  });

  return jsonResponse(res, 200, {
    ok: true,
    systemeOrderId: parsed.systemeOrderId,
    externalId: luluJob.external_id,
    lulu: luluResult,
  });
}

module.exports = handler;

// Test hooks. The local test harness (test/run-lulu-tests.js) uses these;
// they are not part of the webhook contract.
module.exports._test = {
  getConfig,
  getAccessToken,
  buildLuluPrintJob,
  parseSystemePayload,
  classifyResource,
  extractAddress,
  toStateCode,
  toCountryCode,
  resetTokenCache() {
    cachedToken = null;
  },
};
