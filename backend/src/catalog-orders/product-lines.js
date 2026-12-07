// Shared normalizer for order-inquiry line items (used by BOTH the SQLite and
// the npm-free backend so the stored records — and every response — are
// byte-identical).
//
// The mobile checkout sends structured lines:
//   { name, qty, price, original_price }
//   - price          = the unit price the customer actually pays (the day's
//                      DEAL price when the item was a flash pick, else the
//                      catalog price) — snapshotted at add-to-cart time
//   - original_price = the catalog price BEFORE the deal discount (only for
//                      pick items; omitted/null when no discount applied)
//
// Legacy entries (older clients, tests) are plain strings like "Butterscotch
// x2" — the normalizer parses those into the same shape (without prices).
// normalizeLines() returns the canonical array AND the order total computed
// from the line subtotals, so the stored estimated_cost always matches what
// the customer was charged.

// Parse a legacy string entry ("Widget x3" / "Widget" / "Widget (2)") into a
// { name, qty } pair. Unknown shapes stay as plain names with qty 1.
function parseLegacyString(entry) {
  const trimmed = String(entry).trim();
  const m = trimmed.match(/^(.*?)\s*x\s*(\d+)\s*$/i);
  if (m) return { name: m[1].trim(), qty: Number(m[2]) };
  return { name: trimmed, qty: 1 };
}

// Normalize one raw entry into the canonical line shape:
//   { id?, name, qty, unit_price, original_price, subtotal }
// Prices default to null when the client did not send them (legacy strings),
// so totals are only derived from lines that actually carry prices.
function normalizeLine(entry, index) {
  if (entry && typeof entry === 'object') {
    const name = String(entry.name || entry.product_name || 'Item').trim() || `Item ${index + 1}`;
    const qty = Math.max(1, Math.floor(Number(entry.qty ?? entry.quantity) || 1));
    const unitPrice = Number(entry.price) > 0 ? Number(entry.price) : null;
    const originalPrice = Number(entry.original_price) > 0 ? Number(entry.original_price) : null;
    // `product_id` is the name the sale endpoint and older checkout clients
    // use for the same thing. Ignoring it stored a line with no catalog link,
    // which fulfillment could never match — the order then failed every later
    // status change. Accept both spellings.
    const rawId = entry.id ?? entry.product_id;
    return {
      id: rawId !== undefined && rawId !== null ? Number(rawId) : null,
      name,
      qty,
      unit_price: unitPrice,
      original_price: originalPrice,
      subtotal: unitPrice !== null ? Math.round(unitPrice * qty * 100) / 100 : null,
    };
  }
  const { name, qty } = parseLegacyString(entry);
  return { id: null, name, qty, unit_price: null, original_price: null, subtotal: null };
}

// Normalize the raw `products` array sent to POST /api/order-inquiries.
// Returns { lines, total, hasPrices }.
//   - lines       — the canonical array (stored as the inquiry's products)
//   - total       — sum of the priced line subtotals, or null when no line
//                   carries a price (the caller then falls back to the
//                   submitted estimated_cost, preserving legacy behavior)
//   - hasPrices   — true when at least one line has a unit price
function normalizeLines(raw) {
  const entries = Array.isArray(raw) ? raw : [];
  const lines = entries.map(normalizeLine);
  const priced = lines.filter(l => l.subtotal !== null);
  const hasPrices = priced.length > 0;
  const total = hasPrices ? Math.round(priced.reduce((sum, l) => sum + l.subtotal, 0) * 100) / 100 : null;
  return { lines, total, hasPrices };
}

// Catalog-linked checkouts are priced from the backend catalog. Mobile prices
// are display estimates and can be edited by a client, so do not use them as
// the stored order total or provider charge amount.
function priceLinesFromCatalog(lines, products) {
  const byId = new Map((Array.isArray(products) ? products : []).map((product) => [Number(product.id), product]));
  const pricedLines = [];
  let totalMinor = 0;
  for (const line of Array.isArray(lines) ? lines : []) {
    const id = Number(line && line.id);
    if (!Number.isSafeInteger(id) || id < 1) {
      return { error: 'QR Ph orders must use current catalog products; refresh the catalog and try again' };
    }
    const product = byId.get(id);
    if (!product || (product.status && product.status !== 'active')) {
      return { error: 'Product ' + id + ' is unavailable for QR Ph checkout' };
    }
    const rawPrice = Number(product.price);
    if (product.price == null || String(product.price).trim() === '' || !Number.isFinite(rawPrice) || rawPrice < 0) {
      return { error: 'The current price for ' + (product.name || 'this product') + ' is not available' };
    }
    const qty = Number(line.qty);
    if (!Number.isSafeInteger(qty) || qty < 1 || qty > 10000) {
      return { error: 'QR Ph order quantities must be whole numbers between 1 and 10000' };
    }
    const unitPrice = Math.round(rawPrice * 100) / 100;
    const subtotalMinor = Math.round(unitPrice * 100) * qty;
    totalMinor += subtotalMinor;
    pricedLines.push({
      ...line,
      name: product.name,
      category: product.category || '',
      unit_price: unitPrice,
      original_price: null,
      subtotal: subtotalMinor / 100,
    });
  }
  if (!pricedLines.length) return { error: 'QR Ph checkout requires at least one catalog item' };
  if (!Number.isSafeInteger(totalMinor)) return { error: 'QR Ph order total is too large' };
  return { lines: pricedLines, total: totalMinor / 100 };
}

// Friendly one-line-per-product rendering used by the mobile history screen
// and the admin table for legacy rows that predate structured lines.
function summarizeLines(lines) {
  return lines.map(l => (l.qty > 1 ? `${l.name} x${l.qty}` : l.name)).join(', ');
}

// Friendly summary for a RAW products value, which may be the canonical line
// objects, a JSON string of them, legacy plain strings ("Widget x2"), or a
// JSON string of those. Notification bodies get the stored value as-is;
// joining line OBJECTS directly rendered "[object Object]" in customer
// emails, so every raw shape is normalized to a line first. Always returns a
// non-empty string so a body never reads "Your order inquiry () is now APPROVED".
function summarizeProducts(raw) {
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      // Not JSON — a legacy free-text value; show it verbatim.
      return value;
    }
  }
  const entries = Array.isArray(value) ? value : [];
  const text = summarizeLines(entries.map((entry, index) => normalizeLine(entry, index)));
  return text || 'your items';
}

module.exports = { normalizeLines, priceLinesFromCatalog, summarizeLines, summarizeProducts };
