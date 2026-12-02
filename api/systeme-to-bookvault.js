/**
 * Systeme.io -> BookVault webhook bridge
 * ======================================
 * Vercel serverless function. Receives Systeme.io "New sale" webhooks,
 * keeps only orders that contain the physical book and/or journal, and
 * places a print order with BookVault through its API.
 *
 * Course-only sales (including a one-click upsell accepted on its own)
 * never reach BookVault: they contain no physical product, so the
 * function answers 200 and does nothing.
 *
 * No dependencies. Uses global fetch and node:crypto (Node 18+).
 *
 * ---- What is VERIFIED from the docs (see README.md for URLs) ----
 * - BookVault create-order endpoint: POST https://api.bookvault.app/v3/Order
 * - Auth header: `Authorization: basic bv_YOUR_API_KEY`
 * - Order body fields (from BookVault's own transient-order example, which
 *   it says is "submitted similarly to a normal Bookvault API order"):
 *   DocRef, Address { Addressee, Address1, Address2, Town, County,
 *   Postcode, Country { ISO_Code }, TelNumber, Email },
 *   ProductionLevel ("Standard"),
 *   DispatchRequest { RequestedService ("CheapestTracked") },
 *   OrderLines [ { Quantity, ... } ]
 * - A standard (non-transient) order line supplies an ISBN instead of a
 *   TransientRequest. The exact JSON key casing for that ISBN field is
 *   NOT verified from BookVault's own docs (see TO CONFIRM below).
 * - Systeme.io V2 webhook: header X-Webhook-Event: SALE_NEW, signature in
 *   X-Webhook-Signature (HMAC-SHA256 over the normalized payload, using
 *   the webhook secret). Retries up to 12 times over ~5 days.
 * - Systeme.io V1 webhook (automation-rule "Send webhook" action):
 *   body.type === "customer.sale.completed", no signature header.
 *
 * ---- TO CONFIRM before going live (marked in the code) ----
 * 1. The JSON key for the ISBN in a standard OrderLines entry. This code
 *    uses "ISBN" (the name used by Zapier's BookVault action fields and by
 *    BookVault's MCP place_order tool, both of which list "ISBN and
 *    quantity"). Confirm it against the API reference at
 *    https://api.bookvault.app/documentation before the first real order.
 * 2. Whether a print-partner field is needed. BookVault's MCP place_order
 *    tool lists "partner" as an input, but the help-page order example has
 *    no partner field. This code sends none. If BookVault rejects the
 *    order, check the API reference.
 * 3. Whether the V2 SALE_NEW webhook carries a full street address. The
 *    documented V2 customer.fields list has NO street_address, city or
 *    state (only postcode, country, first_name, surname, phone_number,
 *    company_name). The V1 payload DOES include street_address and city.
 *    The first test order will show what actually arrives. If the address
 *    is incomplete this function logs ADDRESS_INCOMPLETE and places no
 *    order; switch the trigger to the V1 automation-rule webhook, which
 *    documents the full address.
 * 4. Whether an order bump / one-click upsell fires its own separate
 *    SALE_NEW event. Systeme.io's own docs do not say. Third-party
 *    evidence (AnyTrack) says an upsell processed as its own purchase
 *    sends a second webhook ~50ms later, while a bundled order sends one.
 *    This code handles both: it filters by physical product, so a
 *    course-only upsell webhook is ignored. But if a journal bump arrives
 *    as its own webhook, it becomes its own BookVault order (its own
 *    shipment). Confirm with the first real book+journal order.
 */

const crypto = require('node:crypto');

const BOOKVAULT_API_URL = 'https://api.bookvault.app/v3/Order';

// ---------------------------------------------------------------------------
// Config — every value comes from environment variables. Nothing real is
// hardcoded here; see .env.example for what to fill in.
// ---------------------------------------------------------------------------
function getConfig() {
  const list = (value) =>
    (value || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

  return {
    bookvaultApiKey: process.env.BOOKVAULT_API_KEY || '',
    systemeWebhookSecret: process.env.SYSTEME_WEBHOOK_SECRET || '',
    bookIsbn: process.env.BOOK_ISBN || '',
    journalIsbn: process.env.JOURNAL_ISBN || '',
    // Match products by Systeme.io physical-product id first (most reliable),
    // otherwise by name. Names are matched case-insensitively, "contains".
    bookProductIds: list(process.env.BOOK_PRODUCT_IDS),
    journalProductIds: list(process.env.JOURNAL_PRODUCT_IDS),
    bookProductNames: list(process.env.BOOK_PRODUCT_NAMES),
    journalProductNames: list(process.env.JOURNAL_PRODUCT_NAMES),
    productionLevel: process.env.BOOKVAULT_PRODUCTION_LEVEL || 'Standard',
    dispatchService:
      process.env.BOOKVAULT_DISPATCH_SERVICE || 'CheapestTracked',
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
// idempotency. Real protection is the DocRef (SIO-<systeme order id>):
// before manually re-running a failed order, check the BookVault dashboard
// for that DocRef so the same order is never printed twice.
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
// list. BookVault's Address wants Town = city and County = state/region
// for US orders — that mapping is marked TO CONFIRM in the README.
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

// ---------------------------------------------------------------------------
// Build the BookVault order body. Field names are exactly those in
// BookVault's own documented order example, except the ISBN key (see
// TO CONFIRM 1 at the top of this file).
// ---------------------------------------------------------------------------
function buildBookVaultOrder(order, address, cfg) {
  const lines = [];
  if (order.items.some((item) => item.kind === 'book')) {
    if (!cfg.bookIsbn) throw new Error('BOOK_ISBN is not configured');
    // TO CONFIRM: the JSON key for the ISBN in a standard order line.
    lines.push({ Quantity: 1, ISBN: cfg.bookIsbn });
  }
  if (order.items.some((item) => item.kind === 'journal')) {
    if (!cfg.journalIsbn) throw new Error('JOURNAL_ISBN is not configured');
    // TO CONFIRM: same ISBN key question as the book line.
    lines.push({ Quantity: 1, ISBN: cfg.journalIsbn });
  }

  const bvAddress = {
    Addressee: `${address.firstName} ${address.lastName}`.trim(),
    Address1: address.street,
    Town: address.city,
    Postcode: address.postcode,
    Country: { ISO_Code: address.country },
    Email: address.email,
  };
  // Only send optional address fields when we have a value for them.
  if (address.state) bvAddress.County = address.state; // TO CONFIRM: County = US state
  if (address.phone) bvAddress.TelNumber = address.phone;

  return {
    DocRef: `SIO-${order.systemeOrderId}`,
    Address: bvAddress,
    ProductionLevel: cfg.productionLevel,
    DispatchRequest: { RequestedService: cfg.dispatchService },
    OrderLines: lines,
  };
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
module.exports = async (req, res) => {
  const cfg = getConfig();

  // Smoke-test route: GET returns a plain status so deployment can be
  // checked without sending a webhook.
  if (req.method === 'GET') {
    return jsonResponse(res, 200, {
      status: 'ok',
      service: 'systeme-to-bookvault',
      configured: {
        bookvaultApiKey: Boolean(cfg.bookvaultApiKey),
        systemeWebhookSecret: Boolean(cfg.systemeWebhookSecret),
        bookIsbn: Boolean(cfg.bookIsbn),
        journalIsbn: Boolean(cfg.journalIsbn),
      },
    });
  }

  if (req.method !== 'POST') {
    return jsonResponse(res, 405, { error: 'method_not_allowed' });
  }

  // Fail closed: without the webhook secret we cannot tell a real Systeme.io
  // delivery from a forged one, and a forged one could spend real money on
  // print orders. Configure SYSTEME_WEBHOOK_SECRET before going live.
  if (!cfg.systemeWebhookSecret) {
    log('error', 'not-configured', { reason: 'SYSTEME_WEBHOOK_SECRET is missing' });
    return jsonResponse(res, 500, { error: 'bridge_not_configured' });
  }
  if (!cfg.bookvaultApiKey) {
    log('error', 'not-configured', { reason: 'BOOKVAULT_API_KEY is missing' });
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

  let bvOrder;
  try {
    bvOrder = buildBookVaultOrder(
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

  // Place the print order with BookVault.
  let bvResponse;
  let bvText;
  try {
    bvResponse = await fetch(BOOKVAULT_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `basic ${cfg.bookvaultApiKey}`,
      },
      body: JSON.stringify(bvOrder),
    });
    bvText = await bvResponse.text();
  } catch (err) {
    log('error', 'bookvault-request-failed', {
      systemeOrderId: parsed.systemeOrderId,
      docRef: bvOrder.DocRef,
      message: err.message,
    });
    // 500 so Systeme.io retries. Before manually re-running, check the
    // BookVault dashboard for DocRef SIO-<order id> so the same order is
    // never printed twice.
    return jsonResponse(res, 500, { error: 'bookvault_unreachable', message: err.message });
  }

  if (!bvResponse.ok) {
    log('error', 'bookvault-rejected', {
      systemeOrderId: parsed.systemeOrderId,
      docRef: bvOrder.DocRef,
      status: bvResponse.status,
      body: bvText,
    });
    return jsonResponse(res, 500, {
      error: 'bookvault_rejected',
      status: bvResponse.status,
      detail: bvText,
    });
  }

  let bvResult = null;
  try {
    bvResult = JSON.parse(bvText);
  } catch (err) {
    bvResult = { raw: bvText };
  }

  log('info', 'bookvault-order-placed', {
    systemeOrderId: parsed.systemeOrderId,
    docRef: bvOrder.DocRef,
    hasBook,
    hasJournal,
    bookvaultStatus: bvResponse.status,
    bookvaultResult: bvResult,
  });

  return jsonResponse(res, 200, {
    ok: true,
    systemeOrderId: parsed.systemeOrderId,
    docRef: bvOrder.DocRef,
    bookvault: bvResult,
  });
};
