const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');
const SCHEMA = require('./schema');

const dataDir = path.join(__dirname, '..', 'data');
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

// Allow tests to point at an isolated database file.
const dbPath = process.env.INVENTRAK_DB_PATH || path.join(dataDir, 'inventrak.db');
const db = new Database(dbPath);

// Fresh databases get the full current layout from src/schema.js (including
// the UNIQUE stock constraint and the customer_phone column); the migrations
// below only upgrade databases created before those existed.
db.exec(SCHEMA);

// Migration for databases created before the UNIQUE(product_id, location_id)
// constraint existed on `stock`. Without the constraint, INSERT OR IGNORE in
// the stock-movement handlers never ignores, so every movement inserted a
// duplicate row that then absorbed the same UPDATE — corrupting per-location
// counts and totals. Rebuild the table with the constraint, merging any
// duplicate rows by summing their quantities.
const stockIndexes = db.prepare('PRAGMA index_list(\'stock\')').all();
const hasUniqueStockPair = stockIndexes.some(i => i.origin === 'u');

if (!hasUniqueStockPair) {
  db.transaction(() => {
    db.exec(`
      ALTER TABLE stock RENAME TO stock_legacy;
      CREATE TABLE stock (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        product_id INTEGER,
        location_id INTEGER,
        quantity REAL DEFAULT 0,
        FOREIGN KEY(product_id) REFERENCES products(id),
        FOREIGN KEY(location_id) REFERENCES locations(id),
        UNIQUE(product_id, location_id)
      );
      INSERT INTO stock (product_id, location_id, quantity)
        SELECT product_id, location_id, SUM(quantity)
        FROM stock_legacy
        GROUP BY product_id, location_id;
      DROP TABLE stock_legacy;
    `);
  })();
}

// Migrations: order inquiries gained a customer phone number (SMS status
// updates), then a delivery address + payment method (checkout). Additive, so
// existing databases are untouched apart from the new nullable columns.
// Best-before capture on physical counts: the adjustment row carries the
// expiry date staff read off the label; approval stamps the reset lot with
// it. Additive, so existing databases are untouched apart from the column.
const adjustmentColumns = db.prepare('PRAGMA table_info(stock_adjustments)').all();
if (!adjustmentColumns.some(c => c.name === 'expiry_date')) {
  db.exec('ALTER TABLE stock_adjustments ADD COLUMN expiry_date TEXT');
}
// Submitter identity on physical counts: the staff app records WHO submitted
// each adjustment, so the admin approval queue can show the requester and the
// staff "My Requests" screen can filter to the signed-in user's own rows.
// Additive, so existing databases are untouched apart from the columns.
if (!adjustmentColumns.some(c => c.name === 'created_by_id')) {
  db.exec('ALTER TABLE stock_adjustments ADD COLUMN created_by_id INTEGER');
}
if (!adjustmentColumns.some(c => c.name === 'created_by')) {
  db.exec('ALTER TABLE stock_adjustments ADD COLUMN created_by TEXT');
}
// ...and the same submitter identity on TRANSFERS. A rejected transfer's
// correction note is only actionable by the person who proposed the move, so
// the row has to name them; without it every transfer looks identical to the
// staff app's "Mine" filter. Nullable and additive — transfers created before
// this existed keep created_by NULL and simply never match "Mine", which is
// the rule the adjustment rows above already follow.
const transferColumns = db.prepare('PRAGMA table_info(stock_transfers)').all();
if (!transferColumns.some(c => c.name === 'created_by_id')) {
  db.exec('ALTER TABLE stock_transfers ADD COLUMN created_by_id INTEGER');
}
if (!transferColumns.some(c => c.name === 'created_by')) {
  db.exec('ALTER TABLE stock_transfers ADD COLUMN created_by TEXT');
}

const inquiryColumns = db.prepare('PRAGMA table_info(order_inquiries)').all();
if (!inquiryColumns.some(c => c.name === 'customer_phone')) {
  db.exec('ALTER TABLE order_inquiries ADD COLUMN customer_phone TEXT');
}
if (!inquiryColumns.some(c => c.name === 'delivery_address')) {
  db.exec('ALTER TABLE order_inquiries ADD COLUMN delivery_address TEXT');
}
if (!inquiryColumns.some(c => c.name === 'delivery_booking_reference')) {
  db.exec('ALTER TABLE order_inquiries ADD COLUMN delivery_booking_reference TEXT');
}
if (!inquiryColumns.some(c => c.name === 'delivery_booking_url')) {
  db.exec('ALTER TABLE order_inquiries ADD COLUMN delivery_booking_url TEXT');
}
if (!inquiryColumns.some(c => c.name === 'delivery_booked_at')) {
  db.exec('ALTER TABLE order_inquiries ADD COLUMN delivery_booked_at TEXT');
}
if (!inquiryColumns.some(c => c.name === 'payment_method')) {
  db.exec('ALTER TABLE order_inquiries ADD COLUMN payment_method TEXT DEFAULT \'cod\'');
}
// Checkout ownership + progress timeline: user_id links an inquiry to the
// account that placed it (per-account history scoping); status_history is the
// JSON timeline of status changes (Placed -> Approved -> Delivered) shown on
// the mobile cards. Additive.
if (!inquiryColumns.some(c => c.name === 'user_id')) {
  db.exec('ALTER TABLE order_inquiries ADD COLUMN user_id INTEGER');
}
if (!inquiryColumns.some(c => c.name === 'status_history')) {
  db.exec('ALTER TABLE order_inquiries ADD COLUMN status_history TEXT');
}
// Payment step (GCash/card): payment_status/reference/url/qr/provider are
// added by the checkout handler after the inquiry is inserted. Additive.
if (!inquiryColumns.some(c => c.name === 'payment_status')) {
  db.exec('ALTER TABLE order_inquiries ADD COLUMN payment_status TEXT DEFAULT \'unpaid\'');
}
if (!inquiryColumns.some(c => c.name === 'payment_reference')) {
  db.exec('ALTER TABLE order_inquiries ADD COLUMN payment_reference TEXT');
}
if (!inquiryColumns.some(c => c.name === 'payment_url')) {
  db.exec('ALTER TABLE order_inquiries ADD COLUMN payment_url TEXT');
}
if (!inquiryColumns.some(c => c.name === 'payment_qr')) {
  db.exec('ALTER TABLE order_inquiries ADD COLUMN payment_qr TEXT');
}
if (!inquiryColumns.some(c => c.name === 'payment_provider')) {
  db.exec('ALTER TABLE order_inquiries ADD COLUMN payment_provider TEXT');
}

// Google sign-in: users table gains a nullable google_sub (Google's stable
// account id) so OAuth-created accounts can be matched/linked by identity.
// Additive, like the columns above.
const googleUserColumns = db.prepare('PRAGMA table_info(users)').all();
if (!googleUserColumns.some(c => c.name === 'google_sub')) {
  db.exec('ALTER TABLE users ADD COLUMN google_sub TEXT');
}

// Product images (supplier photo library -> /images/* served by both backends).
const productColumns = db.prepare('PRAGMA table_info(products)').all();
if (!productColumns.some(c => c.name === 'image')) {
  db.exec('ALTER TABLE products ADD COLUMN image TEXT');
}
// Per-customer purchase limits (catalog-orders/purchase-limits.js). Additive and
// off by default: an existing catalog keeps selling exactly as it did until an
// admin turns a limit on for a product.
if (!productColumns.some(c => c.name === 'order_limit_enabled')) {
  db.exec('ALTER TABLE products ADD COLUMN order_limit_enabled INTEGER DEFAULT 0');
}
if (!productColumns.some(c => c.name === 'max_per_customer')) {
  db.exec('ALTER TABLE products ADD COLUMN max_per_customer INTEGER');
}
if (!productColumns.some(c => c.name === 'limit_scope')) {
  db.exec("ALTER TABLE products ADD COLUMN limit_scope TEXT DEFAULT 'across_orders'");
}
if (!productColumns.some(c => c.name === 'limit_period')) {
  db.exec("ALTER TABLE products ADD COLUMN limit_period TEXT DEFAULT 'month'");
}
// Cancellation detail: the customer's explanation next to the chosen reason, and
// a refund marker for an order cancelled after payment was collected. Additive.
if (!inquiryColumns.some(c => c.name === 'cancellation_note')) {
  db.exec('ALTER TABLE order_inquiries ADD COLUMN cancellation_note TEXT');
}
if (!inquiryColumns.some(c => c.name === 'refund_status')) {
  db.exec('ALTER TABLE order_inquiries ADD COLUMN refund_status TEXT');
}

// QR product identification: products gain a stable human-readable SKU used by
// printed labels and by the QR lookup endpoint (which also accepts the tag
// payload INVENTRAK:PROD:<id> and a bare id). Additive column; then a one-time
// backfill assigns a deterministic system SKU ("PRD-000001", derived from the
// id — collision-free by construction) to every product missing one, so the
// QR migration is self-seeding on both fresh and legacy databases.
if (!productColumns.some(c => c.name === 'sku')) {
  // SQLite cannot ADD COLUMN ... UNIQUE — add plain, backfill, then enforce
  // uniqueness with a dedicated index (also speeds the QR lookup by sku).
  db.exec('ALTER TABLE products ADD COLUMN sku TEXT');
  const { skuForProductId } = require('./catalog-orders/qr-codes');
  const backfill = db.prepare('UPDATE products SET sku = ? WHERE id = ? AND (sku IS NULL OR sku = \'\')');
  db.transaction(() => {
    for (const row of db.prepare('SELECT id FROM products ORDER BY id').all()) {
      backfill.run(skuForProductId(row.id), row.id);
    }
  })();
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_products_sku ON products(sku)');
}

// FEFO (First-Expired, First-Out): stock_lots gains a nullable expiry_date.
// NULL expiry keeps pure FIFO ordering; lots WITH an expiry are always
// consumed before non-expiring ones, soonest expiry first (arrival order as
// the tiebreaker). Additive — existing databases are untouched.
const stockLotColumns = db.prepare('PRAGMA table_info(stock_lots)').all();
if (!stockLotColumns.some(c => c.name === 'expiry_date')) {
  db.exec('ALTER TABLE stock_lots ADD COLUMN expiry_date TEXT');
}

// Best-before alerts: inventory_alerts gains a nullable expiry_date so an
// 'expiring_soon' / 'expired' alert can carry the date it is warning about
// (low_stock alerts leave it NULL). Additive — existing rows are untouched.
const alertColumns = db.prepare('PRAGMA table_info(inventory_alerts)').all();
if (!alertColumns.some(c => c.name === 'expiry_date')) {
  db.exec('ALTER TABLE inventory_alerts ADD COLUMN expiry_date TEXT');
}

// Migration: users gained email verification + an optional phone number for
// SMS codes (signup verification). Existing rows default to VERIFIED (1) so
// accounts created before verification existed are never locked out; only new
// registrations start unverified. Additive.
const userColumns = db.prepare('PRAGMA table_info(users)').all();
const userNames = new Set(userColumns.map(c => c.name));
if (!userNames.has('email_verified')) {
  db.exec('ALTER TABLE users ADD COLUMN email_verified INTEGER DEFAULT 1');
}
if (!userNames.has('phone')) {
  db.exec('ALTER TABLE users ADD COLUMN phone TEXT');
}
// Admin MFA: mfa_secret (base32 TOTP secret) + mfa_enabled (0/1). Additive;
// existing admins are unaffected until they enroll through the dashboard.
if (!userNames.has('mfa_secret')) {
  db.exec('ALTER TABLE users ADD COLUMN mfa_secret TEXT');
}
if (!userNames.has('mfa_enabled')) {
  db.exec('ALTER TABLE users ADD COLUMN mfa_enabled INTEGER DEFAULT 0');
}
// Admin MFA recovery codes: JSON array of HMAC hashes (single-use backup
// codes for a lost authenticator app). Additive.
if (!userNames.has('mfa_recovery')) {
  db.exec('ALTER TABLE users ADD COLUMN mfa_recovery TEXT');
}
// Saved delivery addresses: a JSON array on the account row. Existing accounts
// start with no saved address and keep typing one at checkout, exactly as
// before — the column is additive and nullable.
if (!userNames.has('addresses')) {
  db.exec('ALTER TABLE users ADD COLUMN addresses TEXT');
}

// Cost of goods: products gain a nullable `cost` — what the café actually pays,
// as opposed to `price`, what the customer pays. Costing had no basis at all
// before this, so every existing product is legitimately uncosted rather than
// backfilled with a guess. Additive.
if (!productColumns.some(c => c.name === 'cost')) {
  db.exec('ALTER TABLE products ADD COLUMN cost REAL');
}

// Customer Records: inquiries and sales gain a customer_id linking them to the
// Customer Record they belong to. Additive and nullable — historical/seeded rows
// keep customer_id NULL (they carry only a free-text name; backfill with
// scripts/backfill-customers.js rather than guessing at boot).
if (!inquiryColumns.some(c => c.name === 'customer_id')) {
  db.exec('ALTER TABLE order_inquiries ADD COLUMN customer_id INTEGER');
}

// Order lifecycle: fulfilment preference, rejection reason and the cancellation
// record. Additive and nullable (fulfillment_method carries a default), so
// existing inquiries keep working and read back as 'pickup' with no reason —
// which is the truth for rows created before these fields existed.
if (!inquiryColumns.some(c => c.name === 'fulfillment_method')) {
  db.exec('ALTER TABLE order_inquiries ADD COLUMN fulfillment_method TEXT DEFAULT \'pickup\'');
}
if (!inquiryColumns.some(c => c.name === 'rejection_reason')) {
  db.exec('ALTER TABLE order_inquiries ADD COLUMN rejection_reason TEXT');
}
if (!inquiryColumns.some(c => c.name === 'cancelled_at')) {
  db.exec('ALTER TABLE order_inquiries ADD COLUMN cancelled_at TEXT');
}
if (!inquiryColumns.some(c => c.name === 'cancellation_reason')) {
  db.exec('ALTER TABLE order_inquiries ADD COLUMN cancellation_reason TEXT');
}
if (!inquiryColumns.some(c => c.name === 'payment_customer_reference')) {
  db.exec('ALTER TABLE order_inquiries ADD COLUMN payment_customer_reference TEXT');
}
if (!inquiryColumns.some(c => c.name === 'payment_updated_at')) {
  db.exec('ALTER TABLE order_inquiries ADD COLUMN payment_updated_at TEXT');
}
if (!inquiryColumns.some(c => c.name === 'terms_version')) {
  db.exec('ALTER TABLE order_inquiries ADD COLUMN terms_version TEXT');
}
if (!inquiryColumns.some(c => c.name === 'terms_accepted_at')) {
  db.exec('ALTER TABLE order_inquiries ADD COLUMN terms_accepted_at TEXT');
}
if (!inquiryColumns.some(c => c.name === 'fulfillment_location_id')) {
  db.exec('ALTER TABLE order_inquiries ADD COLUMN fulfillment_location_id INTEGER');
}
if (!inquiryColumns.some(c => c.name === 'inventory_committed_at')) {
  db.exec('ALTER TABLE order_inquiries ADD COLUMN inventory_committed_at TEXT');
}
for (const [name, ddl] of [
  ['inventory_reserved_at', 'TEXT'],
  ['reservation_details', 'TEXT'],
  ['sale_committed_at', 'TEXT'],
  ['bulk_discount_amount', 'REAL DEFAULT 0'],
  ['bulk_discount_eligible_subtotal', 'REAL DEFAULT 0'],
  ['delivery_fee', 'REAL DEFAULT 0'],
  ['delivery_schedule', 'TEXT'],
  ['payment_records', 'TEXT DEFAULT \'[]\''],
  ['amount_paid', 'REAL DEFAULT 0'],
  ['return_requests', 'TEXT DEFAULT \'[]\''],
  ['change_request', 'TEXT'],
]) {
  if (!inquiryColumns.some(c => c.name === name)) {
    db.exec(`ALTER TABLE order_inquiries ADD COLUMN ${name} ${ddl}`);
  }
}
const salesColumns = db.prepare('PRAGMA table_info(sales_transactions)').all();
if (!salesColumns.some(c => c.name === 'customer_id')) {
  db.exec('ALTER TABLE sales_transactions ADD COLUMN customer_id INTEGER');
}
if (!salesColumns.some(c => c.name === 'order_inquiry_id')) {
  db.exec('ALTER TABLE sales_transactions ADD COLUMN order_inquiry_id INTEGER');
}
for (const [name, ddl] of [
  ['idempotency_key', 'TEXT'],
  ['idempotency_fingerprint', 'TEXT'],
  ['idempotency_response', 'TEXT'],
]) {
  if (!salesColumns.some(c => c.name === name)) {
    db.exec(`ALTER TABLE sales_transactions ADD COLUMN ${name} ${ddl}`);
  }
}
db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_sales_idempotency_key
  ON sales_transactions(idempotency_key) WHERE idempotency_key IS NOT NULL`);

module.exports = { db };
