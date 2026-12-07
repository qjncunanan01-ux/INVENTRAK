// Unit conversions: the arithmetic, and the rule that stock movements honour it.
//
// A conversion row is the only thing standing between "2 crates" and how much
// stock actually moved. Getting it wrong is a stock error and a costing error,
// so this file pins the engine itself (direct rate, reciprocal, identity,
// refusals) and then proves through HTTP that a stock-in entered in a converted
// unit lands as the BASE quantity on both backends — and that an unconfigured
// unit is refused instead of being silently treated as the base unit.
const test = require('node:test');
const assert = require('node:assert/strict');
const { convertQuantity, quantityInProductUnit } = require('../stock-control/unit-conversion');
const { sqlite, npmfree, bootBoth, teardown, call } = require('./harness');

test.before(bootBoth);
test.after(teardown);

const SIDES = [
  ['sqlite', () => sqlite],
  ['npmfree', () => npmfree],
];

const PROD = 2;
const LOC = 1;
const RATE = 2.5;
const FROM = 'crate';

test('conversion engine: direct rate, reciprocal, identity, and refusals', () => {
  const rows = [{ from_unit: 'kg', to_unit: 'g', rate: 1000 }];

  assert.equal(convertQuantity(rows, 2, 'kg', 'g'), 2000, 'direct rate multiplies');
  assert.equal(convertQuantity(rows, 2000, 'g', 'kg'), 2, 'the reciprocal divides');
  // Units arrive from user input on both sides, so matching must ignore case
  // and surrounding whitespace — otherwise 'KG' silently finds no rate.
  assert.equal(convertQuantity(rows, 1, ' KG ', 'G'), 1000, 'units are normalized before matching');
  assert.equal(convertQuantity(rows, 5, 'kg', 'kg'), 5, 'identity needs no row');
  assert.equal(convertQuantity(rows, 5, 'kg', 'pcs'), null, 'an unknown pair converts to nothing');
  assert.equal(convertQuantity([], 5, 'kg', 'g'), null, 'an empty catalog converts to nothing');
  assert.equal(convertQuantity([{ from_unit: 'kg', to_unit: 'g', rate: 0 }], 1, 'kg', 'g'), null, 'a zero rate is refused');
  assert.equal(convertQuantity([{ from_unit: 'kg', to_unit: 'g', rate: -2 }], 1, 'kg', 'g'), null, 'a negative rate is refused');
  assert.equal(convertQuantity(rows, -1, 'kg', 'g'), null, 'a negative quantity is refused');
  assert.equal(convertQuantity(rows, 'abc', 'kg', 'g'), null, 'a non-numeric quantity is refused');
  assert.equal(convertQuantity(rows, 1, '', 'g'), null, 'an empty unit is refused');
});

test('quantityInProductUnit resolves against the product unit, defaulting to pcs', () => {
  const rows = [{ from_unit: 'kg', to_unit: 'g', rate: 1000 }];

  const grams = quantityInProductUnit({ rows, product: { unit: 'g' }, quantity: 3, enteredUnit: 'kg' });
  assert.equal(grams.ok, true);
  assert.equal(grams.quantity, 3000);
  assert.equal(grams.base_unit, 'g');
  assert.equal(grams.entered_quantity, 3);
  assert.equal(grams.entered_unit, 'kg');

  // No unit on the product means the system's default base unit.
  const pcs = quantityInProductUnit({ rows, product: { unit: '' }, quantity: 4, enteredUnit: '' });
  assert.equal(pcs.ok, true);
  assert.equal(pcs.quantity, 4, 'entering nothing means "in the base unit"');
  assert.equal(pcs.base_unit, 'pcs');

  const missing = quantityInProductUnit({ rows, product: { unit: 'g' }, quantity: 1, enteredUnit: 'crate' });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /No unit conversion/i);
});

test('a stock-in entered in a converted unit lands as the base quantity', async() => {
  for (const [label, get] of SIDES) {
    const side = get();

    // Read the product's own unit so the test asserts against the real base.
    const products = await call(side.url, '/api/products', { token: side.token.admin });
    assert.equal(products.status, 200);
    const list = Array.isArray(products.json) ? products.json : products.json.rows || [];
    const product = list.find((p) => Number(p.id) === PROD);
    assert.ok(product, `${label} seeded product ${PROD} is listable`);
    const baseUnit = String(product.unit || '').trim().toLowerCase() || 'pcs';

    // Register the rate the same way an admin would.
    const created = await call(side.url, '/api/unit-conversions', {
      method: 'POST',
      token: side.token.admin,
      body: { from_unit: FROM, to_unit: baseUnit, rate: RATE, note: 'unit-conversion test' },
    });
    assert.equal(created.status, 200, `${label} conversion created: ${created.text}`);

    const lotsBefore = await call(side.url, `/api/stock-lots?product_id=${PROD}&location_id=${LOC}`, {
      token: side.token.admin,
    });
    const before = lotsBefore.json.reduce((sum, lot) => sum + Number(lot.qty || 0), 0);

    const r = await call(side.url, '/api/stock-movement', {
      method: 'POST',
      token: side.token.admin,
      body: { product_id: PROD, qty: 4, qty_unit: FROM, type: 'stock-in', dst_location: LOC },
    });
    assert.equal(r.status, 200, `${label} stock-in in ${FROM}: ${r.text}`);
    assert.equal(r.json.quantity, 4 * RATE, `${label} 4 ${FROM} is 10 ${baseUnit}`);
    assert.equal(r.json.unit, baseUnit, `${label} reports the base unit`);
    assert.equal(r.json.entered_quantity, 4, `${label} echoes what was typed`);
    assert.equal(r.json.entered_unit, FROM);

    const lotsAfter = await call(side.url, `/api/stock-lots?product_id=${PROD}&location_id=${LOC}`, {
      token: side.token.admin,
    });
    const after = lotsAfter.json.reduce((sum, lot) => sum + Number(lot.qty || 0), 0);
    assert.equal(after, before + 4 * RATE, `${label} the lot grew by the CONVERTED quantity`);
  }
});

test('a stock-in in a unit with no conversion is refused, not assumed', async() => {
  for (const [label, get] of SIDES) {
    const side = get();
    const lotsBefore = await call(side.url, `/api/stock-lots?product_id=${PROD}&location_id=${LOC}`, {
      token: side.token.admin,
    });
    const before = lotsBefore.json.reduce((sum, lot) => sum + Number(lot.qty || 0), 0);

    const r = await call(side.url, '/api/stock-movement', {
      method: 'POST',
      token: side.token.admin,
      body: { product_id: PROD, qty: 2, qty_unit: 'pallet', type: 'stock-in', dst_location: LOC },
    });
    assert.equal(r.status, 400, `${label} unknown unit must be refused`);
    assert.match(r.json.error, /No unit conversion/i, `${label} names the missing pair`);

    const lotsAfter = await call(side.url, `/api/stock-lots?product_id=${PROD}&location_id=${LOC}`, {
      token: side.token.admin,
    });
    const after = lotsAfter.json.reduce((sum, lot) => sum + Number(lot.qty || 0), 0);
    assert.equal(after, before, `${label} refused movement wrote no stock`);
  }
});
