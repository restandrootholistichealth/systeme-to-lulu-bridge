/**
 * Local tests for api/systeme-to-lulu.js.
 *
 * No real credentials, no live Lulu calls. global.fetch is replaced with a
 * mock that records requests and returns canned Lulu responses (token +
 * print job). Run:  node test/run-lulu-tests.js
 *
 * Covers the same cases as the BookVault bridge's original test plan:
 * book-only, book+journal, course-only ignored, address-incomplete,
 * V1 and V2 shapes, bad signature rejected — plus Lulu-specific cases:
 * token caching, token failure, Lulu rejection, 401 token-refresh retry,
 * and the journal pod_package_id guard.
 */
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');

const BRIDGE_PATH = path.join(__dirname, '..', 'api', 'systeme-to-lulu.js');

// ---------------------------------------------------------------------------
// Fake environment. The journal pod_package_id below is the BOOK's SKU used
// as a stand-in so the request shape can be tested; the real journal SKU
// is still unknown and must be set from Lulu's Pricing Calculator.
// ---------------------------------------------------------------------------
process.env.LULU_CLIENT_KEY = 'test-client-key';
process.env.LULU_CLIENT_SECRET = 'test-client-secret';
process.env.LULU_API_BASE_URL = 'https://api.lulu.com';
process.env.LULU_CONTACT_EMAIL = 'hello@lindsaygreear.com';
process.env.SYSTEME_WEBHOOK_SECRET = 'test-webhook-secret';
process.env.BOOK_PRODUCT_NAMES = 'Who Told You That?';
process.env.JOURNAL_PRODUCT_NAMES = 'Guided Journal';
process.env.LULU_BOOK_POD_PACKAGE_ID = '0600X0900BWSTDPB060UW444MXX';
process.env.LULU_JOURNAL_POD_PACKAGE_ID = '0600X0900BWSTDPB060UW444MXX';
process.env.LULU_BOOK_COVER_URL = 'https://example.com/files/book-cover.pdf';
process.env.LULU_BOOK_INTERIOR_URL = 'https://example.com/files/book-interior.pdf';
process.env.LULU_JOURNAL_COVER_URL = 'https://example.com/files/journal-cover.pdf';
process.env.LULU_JOURNAL_INTERIOR_URL = 'https://example.com/files/journal-interior.pdf';
process.env.LULU_SHIPPING_LEVEL = 'GROUND';
process.env.LOG_RAW_PAYLOAD = 'false';

const handler = require(BRIDGE_PATH);
const testHooks = handler._test;

// ---------------------------------------------------------------------------
// Mock fetch. Modes: 'ok' | 'token-fail' | 'job-reject' | 'auth-retry-once'.
// Records every call so tests can assert on the exact request Lulu would get.
// ---------------------------------------------------------------------------
const calls = [];
let mockMode = 'ok';
let tokenCallCount = 0;
let printJobCallCount = 0;

function mockResponse(status, bodyObj) {
  const text = typeof bodyObj === 'string' ? bodyObj : JSON.stringify(bodyObj);
  return { ok: status >= 200 && status < 300, status, text: async () => text };
}

global.fetch = async (url, options = {}) => {
  calls.push({ url, method: options.method || 'GET', headers: options.headers || {}, body: options.body || null });
  if (String(url).includes('/auth/realms/glasstree/protocol/openid-connect/token')) {
    tokenCallCount += 1;
    if (mockMode === 'token-fail') return mockResponse(500, { error: 'server_error' });
    return mockResponse(200, {
      access_token: `mock-token-${tokenCallCount}`,
      token_type: 'Bearer',
      expires_in: 300,
    });
  }
  if (String(url).endsWith('/print-jobs/')) {
    printJobCallCount += 1;
    if (mockMode === 'job-reject') {
      return mockResponse(400, {
        detail: 'Invalid pod_package_id for the supplied interior page size.',
      });
    }
    if (mockMode === 'auth-retry-once' && printJobCallCount === 1) {
      return mockResponse(401, { detail: 'Token expired' });
    }
    const sent = JSON.parse(options.body);
    return mockResponse(201, {
      id: 424242,
      status: { name: 'UNPAID', message: 'Print job created' },
      costs: {
        currency: 'USD',
        total_cost_excl_tax: '10.86',
        line_item_costs: sent.line_items.map((li, i) => ({
          line_item_id: i + 1,
          total_cost_excl_tax: '4.11',
        })),
      },
      line_items: sent.line_items.map((li, i) => ({
        id: i + 1,
        title: li.title,
        pod_package_id: li.printable_normalization.pod_package_id,
        status: { name: 'CREATED' },
      })),
      external_id: sent.external_id,
    });
  }
  return mockResponse(404, { detail: 'unexpected url in mock' });
};

// ---------------------------------------------------------------------------
// Mock req/res for the Vercel-style handler.
// ---------------------------------------------------------------------------
function mockReq({ method = 'POST', headers = {}, rawBody = '' }) {
  const req = Readable.from([Buffer.from(rawBody, 'utf8')]);
  req.method = method;
  req.headers = headers;
  return req;
}

function mockRes() {
  const res = { statusCode: 0, headers: {}, body: '' };
  res.setHeader = (k, v) => {
    res.headers[k] = v;
  };
  res.end = (s) => {
    res.body = s;
  };
  return res;
}

async function invoke({ method = 'POST', headers = {}, payload = null, rawBody = null }) {
  const raw = rawBody !== null ? rawBody : JSON.stringify(payload);
  const req = mockReq({ method, headers, rawBody: raw });
  const res = mockRes();
  await handler(req, res);
  let parsed = null;
  try {
    parsed = JSON.parse(res.body);
  } catch (err) {
    parsed = { _unparsed: res.body };
  }
  return { status: res.statusCode, body: parsed };
}

function signHmac(rawBody) {
  return crypto
    .createHmac('sha256', process.env.SYSTEME_WEBHOOK_SECRET)
    .update(rawBody, 'utf8')
    .digest('hex');
}

function loadSample(name) {
  return fs.readFileSync(path.join(__dirname, name), 'utf8');
}

// ---------------------------------------------------------------------------
// Tiny test framework.
// ---------------------------------------------------------------------------
const results = [];
function check(label, cond, extra) {
  results.push({ label, ok: Boolean(cond), extra: cond ? undefined : extra });
  // eslint-disable-next-line no-console
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : `  — ${JSON.stringify(extra)}`}`);
}

function printJobCalls() {
  return calls.filter((c) => String(c.url).endsWith('/print-jobs/'));
}

function lastPrintJobBody() {
  const jobCalls = printJobCalls();
  return jobCalls.length ? JSON.parse(jobCalls[jobCalls.length - 1].body) : null;
}

function resetCallLog() {
  calls.length = 0;
  printJobCallCount = 0;
}

async function main() {
  const v1Raw = loadSample('sample-sale-v1.json');
  const v2Raw = loadSample('sample-sale-new-v2.json');
  const v2BookOnlyRaw = loadSample('sample-sale-v2-book-only.json');
  const v2CourseOnlyRaw = loadSample('sample-sale-v2-course-only.json');

  // 1. GET smoke test.
  {
    const r = await invoke({ method: 'GET', headers: {} });
    check('GET smoke test returns 200 + service name', r.status === 200 && r.body.service === 'systeme-to-lulu', r);
    check('GET reports Lulu creds + book SKU configured', r.body.configured.luluClientKey && r.body.configured.luluClientSecret && r.body.configured.bookPodPackageId, r.body);
  }

  // 2. V1 book + journal, full address -> one Lulu job, two line items.
  resetCallLog();
  testHooks.resetTokenCache();
  {
    const r = await invoke({ headers: { 'x-webhook-message-id': 'msg-v1-1' }, rawBody: v1Raw });
    check('V1 book+journal returns 200 ok', r.status === 200 && r.body.ok === true, r);
    check('V1 external_id is SIO-612661', r.body.externalId === 'SIO-612661', r.body);
    check('V1 placed exactly one print job', printJobCalls().length === 1, { calls: calls.length });
    const job = lastPrintJobBody();
    check('V1 job has 2 line items', job && job.line_items.length === 2, job);
    check('V1 book line uses 0600X0900BWSTDPB060UW444MXX', job && job.line_items[0].printable_normalization.pod_package_id === '0600X0900BWSTDPB060UW444MXX', job && job.line_items[0]);
    check('V1 book line carries cover+interior URLs', job && job.line_items[0].printable_normalization.cover.source_url === process.env.LULU_BOOK_COVER_URL && job.line_items[0].printable_normalization.interior.source_url === process.env.LULU_BOOK_INTERIOR_URL, job && job.line_items[0]);
    check('V1 journal line has its own external_id', job && job.line_items[1].external_id === 'SIO-612661-journal', job && job.line_items[1]);
    check('V1 shipping_level is GROUND', job && job.shipping_level === 'GROUND', job);
    check('V1 address mapped (name/street/city/country/postcode/phone)', job && job.shipping_address.name === 'Test Buyer' && job.shipping_address.street1 === '123 Main Street' && job.shipping_address.city === 'Paulding' && job.shipping_address.country_code === 'US' && job.shipping_address.postcode === '45879' && job.shipping_address.phone_number === '5550100123', job && job.shipping_address);
    check('V1 contact_email is the shop owner address', job && job.contact_email === 'hello@lindsaygreear.com', job);
    check('V1 job external_id is SIO-612661', job && job.external_id === 'SIO-612661', job);
    check('V1 token endpoint called exactly once', tokenCallCount === 1, { tokenCallCount });
    const tokenCall = calls.find((c) => String(c.url).includes('/auth/realms/'));
    check('V1 token request is client_credentials + Basic auth', tokenCall && tokenCall.body === 'grant_type=client_credentials' && String(tokenCall.headers.Authorization || '').startsWith('Basic '), tokenCall);
  }

  // 3. V2 book-only, full address, signed -> one line item, token reused from cache.
  {
    const tokenCallsBefore = tokenCallCount;
    const r = await invoke({
      headers: {
        'x-webhook-event': 'SALE_NEW',
        'x-webhook-signature': signHmac(v2BookOnlyRaw),
        'x-webhook-message-id': 'msg-v2-book-1',
      },
      rawBody: v2BookOnlyRaw,
    });
    check('V2 book-only returns 200 ok', r.status === 200 && r.body.ok === true, r);
    const job = lastPrintJobBody();
    check('V2 book-only job has 1 line item (course ignored)', job && job.line_items.length === 1, job);
    check('V2 state "Ohio" mapped to state_code OH', job && job.shipping_address.state_code === 'OH', job && job.shipping_address);
    check('V2 token reused from cache (no second token call)', tokenCallCount === tokenCallsBefore, { tokenCallCount, tokenCallsBefore });
  }

  // 4. V2 course-only, signed -> skipped, no Lulu call.
  {
    const jobCallsBefore = printJobCalls().length;
    const r = await invoke({
      headers: {
        'x-webhook-event': 'SALE_NEW',
        'x-webhook-signature': signHmac(v2CourseOnlyRaw),
        'x-webhook-message-id': 'msg-v2-course-1',
      },
      rawBody: v2CourseOnlyRaw,
    });
    check('V2 course-only returns 200 skipped', r.status === 200 && r.body.skipped === true && r.body.reason === 'no_physical_products', r);
    check('V2 course-only made no Lulu call', printJobCalls().length === jobCallsBefore, { before: jobCallsBefore, after: printJobCalls().length });
  }

  // 5. V2 address-incomplete (original sample, no street/city), signed -> 200, no Lulu call.
  {
    const jobCallsBefore = printJobCalls().length;
    const r = await invoke({
      headers: {
        'x-webhook-event': 'SALE_NEW',
        'x-webhook-signature': signHmac(v2Raw),
        'x-webhook-message-id': 'msg-v2-noaddr-1',
      },
      rawBody: v2Raw,
    });
    check('V2 address-incomplete returns 200 with error flag', r.status === 200 && r.body.error === 'address_incomplete', r);
    check('V2 address-incomplete lists street_address + city missing', r.body.missing && r.body.missing.includes('street_address') && r.body.missing.includes('city'), r.body);
    check('V2 address-incomplete made no Lulu call', printJobCalls().length === jobCallsBefore, { before: jobCallsBefore, after: printJobCalls().length });
  }

  // 6. V2 bad signature -> 401, no Lulu call.
  {
    const jobCallsBefore = printJobCalls().length;
    const r = await invoke({
      headers: {
        'x-webhook-event': 'SALE_NEW',
        'x-webhook-signature': 'deadbeef',
        'x-webhook-message-id': 'msg-v2-bad-1',
      },
      rawBody: v2BookOnlyRaw,
    });
    check('V2 bad signature returns 401 bad_signature', r.status === 401 && r.body.error === 'bad_signature', r);
    check('V2 bad signature made no Lulu call', printJobCalls().length === jobCallsBefore, {});
  }

  // 7. V2 unsigned -> 401 missing_signature.
  {
    const r = await invoke({
      headers: { 'x-webhook-event': 'SALE_NEW', 'x-webhook-message-id': 'msg-v2-nosig-1' },
      rawBody: v2BookOnlyRaw,
    });
    check('V2 unsigned returns 401 missing_signature', r.status === 401 && r.body.error === 'missing_signature', r);
  }

  // 8. Non-sale event -> 200 ignored.
  {
    const r = await invoke({
      headers: { 'x-webhook-event': 'SALE_CANCELED', 'x-webhook-message-id': 'msg-other-1' },
      rawBody: JSON.stringify({ type: 'something.else' }),
    });
    check('Non-sale event returns 200 ignored', r.status === 200 && r.body.ignored === true, r);
  }

  // 9. Journal guard: journal SKU unset + book+journal order -> 500, no Lulu call.
  {
    delete process.env.LULU_JOURNAL_POD_PACKAGE_ID;
    resetCallLog();
    testHooks.resetTokenCache();
    const r = await invoke({ headers: { 'x-webhook-message-id': 'msg-v1-guard-1' }, rawBody: v1Raw });
    check('Journal without SKU returns 500 build_order_failed', r.status === 500 && r.body.error === 'build_order_failed', r);
    check('Journal guard made no Lulu call', printJobCalls().length === 0, { calls: calls.length });
    process.env.LULU_JOURNAL_POD_PACKAGE_ID = '0600X0900BWSTDPB060UW444MXX';
  }

  // 10. Token endpoint failure -> 500 lulu_auth_failed, no print-job call.
  {
    mockMode = 'token-fail';
    resetCallLog();
    testHooks.resetTokenCache();
    const r = await invoke({
      headers: {
        'x-webhook-event': 'SALE_NEW',
        'x-webhook-signature': signHmac(v2BookOnlyRaw),
        'x-webhook-message-id': 'msg-v2-tokenfail-1',
      },
      rawBody: v2BookOnlyRaw,
    });
    check('Token failure returns 500 lulu_auth_failed', r.status === 500 && r.body.error === 'lulu_auth_failed', r);
    check('Token failure made no print-job call', printJobCalls().length === 0, { calls: calls.length });
    mockMode = 'ok';
  }

  // 11. Lulu rejects the job (400) -> 500 lulu_rejected with detail.
  {
    mockMode = 'job-reject';
    resetCallLog();
    testHooks.resetTokenCache();
    const r = await invoke({
      headers: {
        'x-webhook-event': 'SALE_NEW',
        'x-webhook-signature': signHmac(v2BookOnlyRaw),
        'x-webhook-message-id': 'msg-v2-reject-1',
      },
      rawBody: v2BookOnlyRaw,
    });
    check('Lulu rejection returns 500 lulu_rejected', r.status === 500 && r.body.error === 'lulu_rejected' && r.body.status === 400, r);
    check('Lulu rejection detail names the problem', r.body.detail && r.body.detail.includes('pod_package_id'), r.body);
    mockMode = 'ok';
  }

  // 12. 401 on first print-job call -> token refreshed once, job placed.
  {
    mockMode = 'auth-retry-once';
    resetCallLog();
    testHooks.resetTokenCache();
    const tokenCallsBefore = tokenCallCount;
    const r = await invoke({
      headers: {
        'x-webhook-event': 'SALE_NEW',
        'x-webhook-signature': signHmac(v2BookOnlyRaw),
        'x-webhook-message-id': 'msg-v2-retry-1',
      },
      rawBody: v2BookOnlyRaw,
    });
    check('401 retry returns 200 ok', r.status === 200 && r.body.ok === true, r);
    check('401 retry fetched a fresh token (2 token calls)', tokenCallCount === tokenCallsBefore + 2, { tokenCallCount, tokenCallsBefore });
    check('401 retry sent the print job twice', printJobCalls().length === 2, { calls: printJobCalls().length });
    mockMode = 'ok';
  }

  const failed = results.filter((r) => !r.ok);
  // eslint-disable-next-line no-console
  console.log(`\n${results.length - failed.length}/${results.length} checks passed.`);
  if (failed.length) {
    // eslint-disable-next-line no-console
    console.log('Failures:', failed.map((f) => f.label));
    process.exit(1);
  }
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('Harness crashed:', err);
  process.exit(1);
});
