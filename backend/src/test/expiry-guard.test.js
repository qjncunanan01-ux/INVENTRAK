// Best-before dates in the past are refused by both backends.
//
// The rule: an expiry date read off a label can be today or later, never
// earlier. A date already gone is a typo (usually the year), and accepting it
// files a lot that FEFO consumes first and a best-before alert for stock that
// "expired" before it was received — wrong stock, wrong money.
//
// Two write paths create lots: stock receiving (POST /api/stock-movement) and
// an approved physical count (POST /api/stock-adjustments -> approve). Both are
// asserted here, on SQLite and the npm-free fallback, because they are separate
// implementations of the same contract.
const test = require('node:test');
const assert = require('node:assert/strict');
const { sqlite, npmfree, bootBoth, teardown, call } = require('./harness');
const { parseExpiryDate, isPastExpiry } = require('../stock-control/expiry');

test.before(bootBoth);
test.after(teardown);

const SIDES = [
  ['sqlite', () => sqlite],
  ['npmfree', () => npmfree],
];

const PROD = 2;
const LOC = 1;

// UTC, because the routes compare against the server's UTC date.
const iso = (offsetDays) => new Date(Date.now() + offsetDays * 86400000).toISOString().slice(0, 10);

async function lotSum(side, productId = PROD, locationId = LOC) {
  const { status, json } = await call(side.url, `/api/stock-lots?product_id=${productId}&location_id=${locationId}`, {
    token: side.token.admin,
  });
  assert.equal(status, 200);
  return json.reduce((sum, lot) => sum + Number(lot.qty || 0), 0);
}

async function adjustmentCount(side) {
  const { status, json } = await call(side.url, '/api/stock-adjustments', { token: side.token.admin });
  assert.equal(status, 200);
  return json.length;
}

test('expiry parsing: blank is absent, malformed/impossible/past dates are refused', () => {
  const now = new Date('2026-12-07T10:00:00Z');

  assert.deepEqual(parseExpiryDate('', now), { value: null }, 'blank means no date');
  assert.deepEqual(parseExpiryDate('2026-12-07', now), { value: '2026-12-07' }, 'today is allowed');
  assert.deepEqual(parseExpiryDate('2026-12-08', now), { value: '2026-12-08' }, 'tomorrow is allowed');
  assert.deepEqual(parseExpiryDate(' 2026-12-08T09:00:00Z ', now), { value: '2026-12-08' }, 'a timestamp keeps its date');

  assert.match(parseExpiryDate('2026-12-06', now).error, /past/, 'yesterday is refused');
  assert.match(parseExpiryDate('2025-12-07', now).error, /past/, 'a wrong year is refused');
  // The round-trip check, not just the shape: V8 parses 2026-02-31 as Mar 3.
  assert.match(parseExpiryDate('2026-02-31', now).error, /valid date/);
  assert.match(parseExpiryDate('2026-1-1', now).error, /valid date/);

  // The count routes validate the format themselves and only ask this.
  assert.equal(isPastExpiry('2026-12-07', now), false);
  assert.equal(isPastExpiry('2026-12-06', now), true);
  assert.equal(isPastExpiry(null, now), false, 'no date is not a past date');
});

test('stock-in refuses a best-before that has already passed, and writes nothing', async() => {
  for (const [label, get] of SIDES) {
    const side = get();
    const before = await lotSum(side);

    const r = await call(side.url, '/api/stock-movement', {
      method: 'POST',
      token: side.token.admin,
      body: { product_id: PROD, qty: 5, type: 'stock-in', dst_location: LOC, expiry_date: iso(-1) },
    });
    assert.equal(r.status, 400, `${label} yesterday must be refused`);
    assert.match(r.json.error, /past/i, `${label} says why`);

    // The refusal has to happen BEFORE the movement is written: a stock-in that
    // returns 400 but still bumps the lot is worse than no guard at all.
    assert.equal(await lotSum(side), before, `${label} refused stock-in left the lots untouched`);
  }
});

test('stock-in accepts today and future best-before dates', async() => {
  for (const [label, get] of SIDES) {
    const side = get();

    for (const offset of [0, 30]) {
      const date = iso(offset);
      const before = await lotSum(side);
      const r = await call(side.url, '/api/stock-movement', {
        method: 'POST',
        token: side.token.admin,
        body: { product_id: PROD, qty: 3, type: 'stock-in', dst_location: LOC, expiry_date: date },
      });
      assert.equal(r.status, 200, `${label} ${date} must be accepted: ${r.text}`);
      assert.equal(await lotSum(side), before + 3, `${label} ${date} recorded the stock`);

      const { json: lots } = await call(side.url, `/api/stock-lots?product_id=${PROD}&location_id=${LOC}`, {
        token: side.token.admin,
      });
      assert.ok(
        lots.some((lot) => lot.expiry_date === date && Number(lot.qty) > 0),
        `${label} the lot carries ${date}`,
      );
    }
  }
});

test('a physical count refuses a past best-before and creates no adjustment', async() => {
  for (const [label, get] of SIDES) {
    const side = get();
    const before = await adjustmentCount(side);

    const r = await call(side.url, '/api/stock-adjustments', {
      method: 'POST',
      token: side.token.staff,
      body: { product_id: PROD, location_id: LOC, new_qty: 4, reason: 'counted with an old label', expiry_date: iso(-3) },
    });
    assert.equal(r.status, 400, `${label} past best-before must be refused`);
    assert.match(r.json.error, /past/i);
    assert.equal(await adjustmentCount(side), before, `${label} no pending adjustment was filed`);

    // Today is still a legitimate label — the count is accepted.
    const today = await call(side.url, '/api/stock-adjustments', {
      method: 'POST',
      token: side.token.staff,
      body: { product_id: PROD, location_id: LOC, new_qty: 4, reason: 'counted today', expiry_date: iso(0) },
    });
    assert.equal(today.status, 201, `${label} today must be accepted: ${today.text}`);
  }
});
