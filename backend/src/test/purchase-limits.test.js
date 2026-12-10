// Per-customer purchase limits (catalog-orders/purchase-limits.js).
//
// Two layers:
//   · unit tests over the pure rules — the arithmetic that has to be identical
//     on both backends and in the console;
//   · HTTP tests against BOTH backends — because a rule that only the SQLite
//     router enforces is a rule the deployed npm-free server does not have.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
delete process.env.SYLVER_POLICY_DEMO;
const { sqlite, npmfree, bootBoth, teardown, call } = require('./harness');
const limits = require('../catalog-orders/purchase-limits');

const SIDES = [
  ['sqlite', sqlite],
  ['npmfree', npmfree],
];

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 5, 15); // 15 June 2026, a Monday

function order({ id, qty, status = 'pending', at = NOW, user_id = 7, email = 'a@example.com', product = 42 }) {
  return {
    id,
    status,
    created_at: new Date(at).toISOString(),
    user_id,
    customer_email: email,
    products: JSON.stringify([{ id: product, qty }]),
  };
}

test('rule: a limit needs a maximum, a known scope and a known period', () => {
  assert.match(limits.normalizeLimitConfig({ order_limit_enabled: true }).error, /max_per_customer/);
  assert.match(limits.normalizeLimitConfig({ order_limit_enabled: 'true', max_per_customer: 0 }).error, /at least 1/);
  assert.match(limits.normalizeLimitConfig({ max_per_customer: 5, limit_scope: 'sometimes' }).error, /limit_scope/);
  assert.match(limits.normalizeLimitConfig({ max_per_customer: 5, limit_period: 'hourly' }).error, /limit_period/);
  assert.deepStrictEqual(
    limits.normalizeLimitConfig({ order_limit_enabled: 1, max_per_customer: '3' }).config,
    { enabled: true, max: 3, scope: 'across_orders', period: 'month' },
  );
  // Omitted fields on a partial save keep their stored meaning.
  assert.strictEqual(limits.normalizeLimitConfig({}, { partial: true }).config.enabled, undefined);
});

test('rule: the restriction window starts where the period says', () => {
  assert.strictEqual(limits.periodStart('day', NOW), Date.UTC(2026, 5, 15));
  assert.strictEqual(limits.periodStart('week', NOW), Date.UTC(2026, 5, 15));
  assert.strictEqual(limits.periodStart('week', NOW + 3 * DAY), Date.UTC(2026, 5, 15));
  assert.strictEqual(limits.periodStart('month', NOW), Date.UTC(2026, 5, 1));
  assert.strictEqual(limits.periodStart('lifetime', NOW), null);
  assert.strictEqual(limits.periodStart('order', NOW), null);
});

test('rule: cancelled and rejected orders do not count, other statuses do', () => {
  const orders = [
    order({ id: 1, qty: 3, status: 'pending' }),
    order({ id: 2, qty: 2, status: 'delivered' }),
    order({ id: 3, qty: 9, status: 'cancelled' }),
    order({ id: 4, qty: 7, status: 'rejected' }),
  ];
  assert.strictEqual(limits.usedUnits(orders, 42, { customer: { user_id: 7 }, period: 'lifetime', nowMs: NOW }), 5);
});

test('rule: another customer and another product never share a limit', () => {
  const orders = [
    order({ id: 1, qty: 4, user_id: 7 }),
    order({ id: 2, qty: 4, user_id: 8, email: 'b@example.com' }),
    order({ id: 3, qty: 4, product: 43, email: 'a@example.com' }),
  ];
  assert.strictEqual(limits.usedUnits(orders, 42, { customer: { user_id: 7 }, period: 'lifetime', nowMs: NOW }), 4);
  // Same person, signed in on one order and a guest on the other: one limit.
  assert.strictEqual(limits.usedUnits(orders, 42, { customer: { email: 'A@Example.com' }, period: 'lifetime', nowMs: NOW }), 4);
});

test('rule: a monthly window ignores last month, a lifetime window does not', () => {
  const orders = [
    order({ id: 1, qty: 3, at: Date.UTC(2026, 4, 20) }), // May
    order({ id: 2, qty: 2, at: Date.UTC(2026, 5, 2) }), // June
  ];
  assert.strictEqual(limits.usedUnits(orders, 42, { customer: { user_id: 7 }, period: 'month', nowMs: NOW }), 2);
  assert.strictEqual(limits.usedUnits(orders, 42, { customer: { user_id: 7 }, period: 'lifetime', nowMs: NOW }), 5);
});

test('rule: the documented example — 3 of 5 bought, 3 asked for, 2 allowed', () => {
  const product = { id: 42, name: 'Product A', order_limit_enabled: 1, max_per_customer: 5, limit_scope: 'across_orders', limit_period: 'month' };
  const orders = [order({ id: 1, qty: 3 })];
  const { errors } = limits.checkPurchaseLimits({
    lines: [{ id: 42, qty: 3 }],
    products: [product],
    orders,
    customer: { user_id: 7 },
    nowMs: NOW,
  });
  assert.strictEqual(errors.length, 1);
  assert.strictEqual(errors[0].used, 3);
  assert.strictEqual(errors[0].remaining, 2);
  assert.match(errors[0].message, /already ordered 3 units of this product/);
  assert.match(errors[0].message, /purchase 2 more units/);

  const allowed = limits.checkPurchaseLimits({
    lines: [{ id: 42, qty: 2 }],
    products: [product],
    orders,
    customer: { user_id: 7 },
    nowMs: NOW,
  });
  assert.strictEqual(allowed.errors.length, 0);
});

test('rule: one order per limit counts the cart, not the history', () => {
  const product = { id: 42, name: 'Scarce', order_limit_enabled: 1, max_per_customer: 2, limit_scope: 'per_order', limit_period: 'order' };
  const orders = [order({ id: 1, qty: 2 })];
  assert.strictEqual(
    limits.checkPurchaseLimits({ lines: [{ id: 42, qty: 2 }], products: [product], orders, customer: { user_id: 7 }, nowMs: NOW }).errors.length,
    0,
  );
  assert.strictEqual(
    limits.checkPurchaseLimits({ lines: [{ id: 42, qty: 3 }], products: [product], orders, customer: { user_id: 7 }, nowMs: NOW }).errors.length,
    1,
  );
});

test('rule: duplicate lines for one product are added up before the limit is applied', () => {
  const product = { id: 42, name: 'Bag', order_limit_enabled: 1, max_per_customer: 5, limit_scope: 'per_order', limit_period: 'order' };
  const { errors } = limits.checkPurchaseLimits({
    lines: [{ id: 42, qty: 3 }, { id: 42, qty: 3 }],
    products: [product],
    orders: [],
    customer: { user_id: 7 },
    nowMs: NOW,
  });
  assert.strictEqual(errors.length, 1);
});

before(async() => {
  await bootBoth();
});

after(() => {
  teardown();
});

// Picks the product with the most stock so the quantity test cannot fail on
// availability by accident.
async function stockyProduct(side) {
  const res = await call(side.url, '/api/inventory?limit=200', { token: side.token.admin });
  assert.strictEqual(res.status, 200, 'inventory readable');
  const items = (res.json && res.json.items) || [];
  const best = items
    .filter((item) => item.product && Number(item.total) > 0)
    .sort((a, b) => Number(b.total) - Number(a.total))[0];
  return best ? { id: Number(best.product.id), name: best.product.name, total: Number(best.total) } : null;
}

async function setLimit(side, product, overrides) {
  const current = await call(side.url, `/api/products/${product.id}`);
  const body = {
    name: current.json.name,
    category: current.json.category,
    price: current.json.price,
    description: current.json.description || '',
    size: current.json.size || '',
    unit: current.json.unit || 'pcs',
    brand: current.json.brand || '',
    image: current.json.image || '',
    status: 'active',
    ...overrides,
  };
  return call(side.url, `/api/products/${product.id}`, { method: 'PUT', token: side.token.admin, body });
}

test('http: an enabled limit is enforced at checkout on both backends', async() => {
  for (const [label, side] of SIDES) {
    const product = await stockyProduct(side);
    assert.ok(product, `${label}: a stocked product exists`);
    const configured = await setLimit(side, product, {
      order_limit_enabled: true,
      max_per_customer: 1,
      limit_scope: 'across_orders',
      limit_period: 'lifetime',
    });
    assert.strictEqual(configured.status, 200, `${label}: limit configured`);

    const first = await call(side.url, '/api/order-inquiries', {
      method: 'POST',
      token: side.token.customer,
      body: {
        customer_name: 'Limit Tester',
        customer_email: 'limit@example.com',
        products: [{ id: product.id, name: product.name, qty: 1, price: 1 }],
        estimated_cost: 1,
        terms_accepted: true,
        terms_version: require('../catalog-orders/order-terms').ORDER_TERMS_VERSION,
      },
    });
    assert.strictEqual(first.status, 201, `${label}: first unit accepted`);

    const second = await call(side.url, '/api/order-inquiries', {
      method: 'POST',
      token: side.token.customer,
      body: {
        customer_name: 'Limit Tester',
        customer_email: 'limit@example.com',
        products: [{ id: product.id, name: product.name, qty: 1, price: 1 }],
        estimated_cost: 1,
        terms_accepted: true,
        terms_version: require('../catalog-orders/order-terms').ORDER_TERMS_VERSION,
      },
    });
    assert.strictEqual(second.status, 409, `${label}: second unit refused`);
    assert.strictEqual(second.json.code, 'purchase_limit', `${label}: refusal is named`);

    // Cancelling the first order gives the unit back.
    await call(side.url, `/api/order-inquiries/${first.json.id}/cancel`, {
      method: 'POST',
      token: side.token.customer,
      body: { cancellation_reason: 'ordered_by_mistake' },
    });
    const third = await call(side.url, '/api/order-inquiries', {
      method: 'POST',
      token: side.token.customer,
      body: {
        customer_name: 'Limit Tester',
        customer_email: 'limit@example.com',
        products: [{ id: product.id, name: product.name, qty: 1, price: 1 }],
        estimated_cost: 1,
        terms_accepted: true,
        terms_version: require('../catalog-orders/order-terms').ORDER_TERMS_VERSION,
      },
    });
    assert.strictEqual(third.status, 201, `${label}: a cancelled order frees its quantity`);

    // Leave the catalog the way it was.
    await setLimit(side, product, { order_limit_enabled: false });
  }
});

test('http: purchase-limits reports the remaining quantity per product', async() => {
  for (const [label, side] of SIDES) {
    const product = await stockyProduct(side);
    await setLimit(side, product, {
      order_limit_enabled: true,
      max_per_customer: 4,
      limit_scope: 'across_orders',
      limit_period: 'lifetime',
    });
    const res = await call(side.url, '/api/order-inquiries/purchase-limits', { token: side.token.customer });
    assert.strictEqual(res.status, 200, `${label}: limits readable`);
    const row = (res.json.limits || []).find((item) => Number(item.product_id) === product.id);
    assert.ok(row, `${label}: the limited product is listed`);
    assert.strictEqual(row.max, 4, `${label}: maximum reported`);
    assert.ok(row.remaining <= 4, `${label}: remaining reported`);
    await setLimit(side, product, { order_limit_enabled: false });
  }
});
