// Per-customer purchase limits — the ONE place both backends agree on them.
//
// Why the rules live here: customers were hitting a global 10,000-unit cap in
// the cart, which is not a fairness rule, it is a typo guard. A shop that sells
// sacks of flour and one bag of a scarce item needs a limit PER PRODUCT, and the
// limit has to hold when the same person checks out twice, from two phones, in
// two browser sessions. That only works if the arithmetic happens on the server
// against stored orders, which is what this module does.
//
// Storage shape assumed (both backends):
//   products.order_limit_enabled  0/1 or boolean
//   products.max_per_customer     positive integer, NULL when disabled
//   products.limit_scope          'per_order' | 'across_orders'
//   products.limit_period         'order' | 'day' | 'week' | 'month' | 'lifetime'
//   order_inquiries.products      JSON array of { id, qty|quantity, ... }
//   order_inquiries.status        lifecycle status
//   order_inquiries.user_id / .customer_email   who placed it
//   order_inquiries.created_at    ISO timestamp

const LIMIT_SCOPES = ['per_order', 'across_orders'];
const LIMIT_PERIODS = ['order', 'day', 'week', 'month', 'lifetime'];
const DEFAULT_SCOPE = 'across_orders';
const DEFAULT_PERIOD = 'month';
const MAX_LIMIT_QUANTITY = 10000;

// Orders that still count against the limit. Cancelled orders do not: the whole
// point of allowing a cancellation is that the customer did not buy anything.
// Rejected orders do not either — the STORE turned them down, so charging that
// quantity against the customer would punish them for the shop's decision.
const COUNTING_STATUSES = ['pending', 'approved', 'preparing', 'fulfilled', 'delivered'];

const PERIOD_LABELS = {
  order: 'order',
  day: 'day',
  week: 'week',
  month: 'month',
  lifetime: 'lifetime',
};

function positiveInt(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function flag(value) {
  return value === true || value === 1 || value === '1' || value === 'true';
}

// Validates a product's limit fields. `partial` keeps the existing meaning of an
// omitted field (an admin editing the description must not silently switch a
// limit back on), while a full product save passes everything.
function normalizeLimitConfig(input = {}, { partial = false } = {}) {
  const enabledRaw = input.order_limit_enabled;
  const enabled = enabledRaw === undefined && partial ? undefined : flag(enabledRaw);

  const maxRaw = input.max_per_customer;
  let max = null;
  if (maxRaw !== undefined && maxRaw !== null && String(maxRaw).trim() !== '') {
    max = positiveInt(maxRaw);
    if (max === null) return { error: 'max_per_customer must be a whole number of at least 1' };
    if (max > MAX_LIMIT_QUANTITY) {
      return { error: `max_per_customer must not exceed ${MAX_LIMIT_QUANTITY}` };
    }
  }
  if (enabled === true && !max) {
    return { error: 'max_per_customer is required when an order limit is enabled' };
  }

  let scope;
  if (input.limit_scope !== undefined) {
    scope = String(input.limit_scope || '').trim().toLowerCase();
    if (!LIMIT_SCOPES.includes(scope)) {
      return { error: `limit_scope must be one of ${LIMIT_SCOPES.join(', ')}` };
    }
  } else if (!partial) {
    scope = DEFAULT_SCOPE;
  }

  let period;
  if (input.limit_period !== undefined) {
    period = String(input.limit_period || '').trim().toLowerCase();
    if (!LIMIT_PERIODS.includes(period)) {
      return { error: `limit_period must be one of ${LIMIT_PERIODS.join(', ')}` };
    }
  } else if (!partial) {
    period = DEFAULT_PERIOD;
  }

  return { config: { enabled, max, scope, period } };
}

function limitOf(product) {
  const enabled = flag(product && product.order_limit_enabled) && positiveInt(product && product.max_per_customer);
  if (!enabled) return null;
  const scope = LIMIT_SCOPES.includes(product.limit_scope) ? product.limit_scope : DEFAULT_SCOPE;
  const period = LIMIT_PERIODS.includes(product.limit_period) ? product.limit_period : DEFAULT_PERIOD;
  return { max: positiveInt(product.max_per_customer), scope, period };
}

// Start of the restriction window, in milliseconds. `null` means "no window":
// the whole order history counts (lifetime), or the limit only covers the order
// being placed (per_order).
function periodStart(period, nowMs = Date.now()) {
  const d = new Date(nowMs);
  if (period === 'day') return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  if (period === 'week') {
    const day = d.getUTCDay(); // 0 = Sunday
    const sinceMonday = (day + 6) % 7;
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - sinceMonday);
  }
  if (period === 'month') return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  return null;
}

// One order may appear as stored JSON text, an array, or already parsed lines.
function orderLines(order) {
  let value = order && order.products;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return []; }
  }
  return Array.isArray(value) ? value : [];
}

function lineQty(line) {
  const qty = Number(line && (line.quantity ?? line.qty));
  return Number.isSafeInteger(qty) && qty > 0 ? qty : 0;
}

// Two orders belong to the same person when they share the account id or the
// email. Email catches the case that matters in practice: the same customer
// signing in and also ordering as a guest typed the same address.
function sameCustomer(order, customer) {
  if (!customer) return false;
  const userId = Number(customer.user_id);
  if (Number.isFinite(userId) && userId > 0 && Number(order && order.user_id) === userId) return true;
  const email = String(customer.email || '').trim().toLowerCase();
  return Boolean(email) && String((order && order.customer_email) || '').trim().toLowerCase() === email;
}

// Units of one product this customer already holds in counting orders inside the
// window. `excludeOrderId` lets the endpoint that reports remaining quantity
// ignore nothing (it reports the total) while a check can exclude a repeat.
function usedUnits(orders, productId, { customer, period, nowMs = Date.now(), excludeOrderId = null } = {}) {
  const since = periodStart(period, nowMs);
  let used = 0;
  for (const order of Array.isArray(orders) ? orders : []) {
    if (!order) continue;
    if (excludeOrderId != null && Number(order.id) === Number(excludeOrderId)) continue;
    const status = String(order.status || '');
    if (status && !COUNTING_STATUSES.includes(status)) continue;
    if (!sameCustomer(order, customer)) continue;
    if (since !== null) {
      const at = Date.parse(order.created_at || '');
      if (!Number.isFinite(at) || at < since) continue;
    }
    for (const line of orderLines(order)) {
      if (Number(line && line.id) !== Number(productId)) continue;
      used += lineQty(line);
    }
  }
  return used;
}

function limitMessage({ name, max, used, remaining, scope }) {
  if (scope === 'per_order') {
    return `This product allows ${max} unit(s) per order. Reduce the quantity to ${max} or fewer.`;
  }
  // Match the wording in the requirement so the server, the app and the
  // documentation never disagree about what the customer reads.
  return `You have already ordered ${used} units of this product. You can only purchase ${remaining} more units within the current purchase limit period.`;
}

// The checkout guard. Takes the lines the customer is about to submit, the
// catalog rows, and that customer's orders, and returns every line that would
// exceed its product's limit. Stock is checked separately by the caller — both
// checks run, because a quantity can be legal for the customer and impossible
// for the warehouse.
function checkPurchaseLimits({ lines, products, orders, customer, nowMs = Date.now() }) {
  const byId = new Map((products || []).map((product) => [Number(product.id), product]));
  const requested = new Map();
  for (const line of Array.isArray(lines) ? lines : []) {
    const id = Number(line && line.id);
    if (!Number.isFinite(id) || id < 1) continue;
    requested.set(id, (requested.get(id) || 0) + lineQty(line));
  }

  const errors = [];
  for (const [productId, qty] of requested) {
    const product = byId.get(productId);
    if (!product) continue;
    const limit = limitOf(product);
    if (!limit) continue;

    if (limit.scope === 'per_order') {
      if (qty > limit.max) {
        errors.push({
          product_id: productId,
          name: product.name,
          max: limit.max,
          used: qty,
          remaining: limit.max,
          scope: limit.scope,
          period: limit.period,
          message: limitMessage({ name: product.name, max: limit.max, used: qty, remaining: limit.max, period: limit.period, scope: limit.scope }),
        });
      }
      continue;
    }

    const used = usedUnits(orders, productId, { customer, period: limit.period, nowMs });
    const remaining = Math.max(0, limit.max - used);
    if (qty > remaining) {
      errors.push({
        product_id: productId,
        name: product.name,
        max: limit.max,
        used,
        remaining,
        scope: limit.scope,
        period: limit.period,
        message: limitMessage({ name: product.name, max: limit.max, used, remaining, period: limit.period, scope: limit.scope }),
      });
    }
  }
  return { errors };
}

module.exports = {
  LIMIT_SCOPES,
  LIMIT_PERIODS,
  DEFAULT_SCOPE,
  DEFAULT_PERIOD,
  MAX_LIMIT_QUANTITY,
  COUNTING_STATUSES,
  PERIOD_LABELS,
  normalizeLimitConfig,
  limitOf,
  periodStart,
  usedUnits,
  checkPurchaseLimits,
};
