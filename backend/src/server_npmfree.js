const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { passwordError } = require('./auth/password-policy');
const { hashPassword, verifyPassword, consumeComparisonTime } = require('./auth/password-hash');
const {
  TOKEN_TTL_MS,
  MFA_TOKEN_TTL_MS,
  RESET_CODE_TTL_MS,
  VERIFICATION_CODE_TTL_MS,
  MAX_BODY_BYTES,
  BACKUP_MAX_BODY_BYTES,
  READ_CACHE_TTL,
  BULK_PRICES_MAX_ENTRIES,
  MAX_BATCH_LINES,
  PRODUCT_NAME_MAX_LENGTH,
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
} = require('./config');
const { notifyInquiryStatus, notifyWelcome, notifyPasswordReset, notifyVerificationCode, setNotificationRecorder } = require('./notify');
const { DEMO_SEED, SEED_EPOCH, mulberry32, DEMO_LOCATIONS, DEMO_CUSTOMERS } = require('./prng');
const { createLoginLockout } = require('./auth/login-lockout');
const { classifyFsnCatalog, parseFsnWindow } = require('./insights/fsn');
const { criticalLevelMap, criticalLevelFromMap, stockStatus } = require('./inventory/critical-level');
const { buildPaymentStep, qrphUnavailableReason, validatePayMongoWebhook, applyVerifiedQrPhPayment } = require('./payments');
const { skuForProductId, isSkuShape, handleQrProductLookup, handleTagPageLookup, renderTagPageHtml } = require('./catalog-orders/qr-codes');
const { normalizeLines, priceLinesFromCatalog } = require('./catalog-orders/product-lines');
const { planOrderFulfillment, planAutomaticOrderFulfillment } = require('./catalog-orders/order-fulfillment');
const { currentOrderTerms } = require('./catalog-orders/order-terms');
const { normalizeDeliveryBooking } = require('./catalog-orders/delivery-booking');
// Saved delivery addresses — same rules as the SQLite backend. Stored on the
// account row, so the drivers need no new dataset or table.
const {
  parseAddresses,
  addAddress,
  updateAddress,
  removeAddress,
} = require('./account/addresses');
const {
  SYLVER_POLICY_DEMO, PAYMENT_METHODS, applyBulkDiscount,
  planStockReservation, availableOrderTerms,
} = require('./catalog-orders/company-policy');
// Lifecycle RULES are shared with the SQLite backend — see the module header.
// Storage differs; who may move an inquiry where does not.
const {
  normalizeFulfillment,
  normalizeReason,
  normalizeCancellation,
  appendStatusEvent,
  checkStatusChange,
  checkCancellation,
} = require('./catalog-orders/inquiry-lifecycle');
// Per-customer purchase limits: same RULES as the SQLite backend, applied to
// this backend's JSON order rows.
const {
  normalizeLimitConfig,
  checkPurchaseLimits,
  limitOf,
  usedUnits,
} = require('./catalog-orders/purchase-limits');
const { computeCostingSnapshot, snapshotRow, toPublic, parseCostEntry, targetMarginPercent } = require('./insights/costing');
const { stripCost, stripCostAll } = require('./catalog-orders/product-visibility');
const { resolveCustomer, summarize } = require('./catalog-orders/customers');
const { reconcile } = require('./insights/reconciliation');
const { calculateReplenishment, classifyAbc } = require('./insights/replenishment');
const { buildReorderSuggestions } = require('./insights/reorder-suggestions');
const { compareLots } = require('./stock-control/lot-allocation');
const { parseExpiryDate, isPastExpiry } = require('./stock-control/expiry');
const { schedule, shelfDetail } = require('./inventory/stocktake');
const { buildEnvelope, envelopeError, restoreResult } = require('./governance/backup');
const backupRemote = require('./governance/backup-remote');
const {
  generateSecret,
  verifyTOTP,
  otpauthUrl,
  generateRecoveryCodes,
  normalizeRecoveryCode,
  matchRecoveryCode,
} = require('./auth/totp');
const { audit, AUDIT_LOG_FILE } = require('./audit');
const { sanitizeObject, isValidName, isValidEmail, isValidPhone } = require('./sanitize');
const cache = require('./cache');
const { isDemoAccountBlocked } = require('./auth/demo-accounts');
const settings = require('./governance/settings');
// Demo-account gate consults the LIVE settings toggle (Governance → System
// Settings) in addition to the operator's env var — either one blocks the
// seeded logins.
function isDemoBlocked(username) {
  return settings.getDemoAccountsDisabled() || isDemoAccountBlocked(username);
}
const { parseDateRange, rangeDays } = require('./date-range');
const {
  ADMIN_TIER,
  STAFF_TIER,
  MANAGEMENT_TIER,
  ASSIGNABLE_BY_ADMIN,
  ASSIGNABLE_BY_MANAGEMENT,
  isKnownRole,
  canAccessAdminPortal,
  canAccessStaffPortal,
  canAccessCustomerPortal,
} = require('./roles');
const {
  verifyGoogleIdToken,
  isConfigured: googleAuthConfigured,
  relayConfigured,
  webClientId,
  createRelayState,
  consumeRelayState,
  isAllowedReturnUrl,
  hashifyWebReturnUrl,
  buildGoogleAuthUrl,
  exchangeCodeForTokens,
  relayCallbackUrl,
  googleUsername,
} = require('./auth/google-auth');

// Brute-force throttling shared with the SQLite backend (same module, same
// semantics): failed logins per (username, IP) lock the account with an
// exponentially growing wait.
const loginLockout = createLoginLockout();

// Password reset codes are single-use and expire after this long (env-tunable
// so tests can exercise expiry without sleeping for 30 minutes). The raw code
// is never stored — only its SHA-256 hash, so a database leak can't be used
// to reset accounts. Mirrors the SQLite backend's constant exactly.
// RESET_CODE_TTL_MS and VERIFICATION_CODE_TTL_MS are imported from config.js

function generateCode() {
  return String(crypto.randomInt(0, 1000000)).padStart(6, '0');
}
// Codes are stored as an HMAC-SHA256 keyed with the token secret (TOKEN_SECRET
// is declared in the auth section below — this function only runs at request
// time, after the module is fully loaded). Plain SHA-256 of a 6-digit code is
// offline-brute-forceable in seconds from a leaked database; the keyed hash
// cannot be recovered without the secret. The hash stays deterministic, so
// lookups remain exact matches (SQLite indexed query / Firestore map).
function hashCode(code) {
  return crypto.createHmac('sha256', TOKEN_SECRET).update(String(code)).digest('hex');
}

// Storage driver: 'json' (default), 'firestore', or 'supabase'.
// Precedence: CLI flag > DB_DRIVER env > auto-detect from credentials.
function firestoreConfigured({ env = process.env } = {}) {
  if (env.FIRESTORE_EMULATOR_HOST) return true;
  return Boolean(env.FIREBASE_PROJECT_ID && (env.FIREBASE_SERVICE_ACCOUNT_JSON || env.GOOGLE_APPLICATION_CREDENTIALS));
}

function supabaseConfigured({ env = process.env } = {}) {
  return Boolean(env.SUPABASE_URL && (env.SUPABASE_KEY || env.SUPABASE_ANON_KEY));
}

function resolveDriver({ env = process.env, argv = process.argv } = {}) {
  if (argv.includes('--firestore')) return 'firestore';
  if (argv.includes('--supabase')) return 'supabase';
  const explicit = env.DB_DRIVER;
  if (explicit === 'json' || explicit === 'firestore' || explicit === 'supabase') return explicit;
  if (supabaseConfigured({ env })) return 'supabase';
  return firestoreConfigured({ env }) ? 'firestore' : 'json';
}

const DB_DRIVER = resolveDriver();
const useFirestore = DB_DRIVER === 'firestore';
const useSupabase = DB_DRIVER === 'supabase';
const store = useSupabase
  ? require('./store-supabase')
  : useFirestore
    ? require('./store-firestore')
    : require('./store-json');

// Allow tests to point the fallback at an isolated data directory.
const dataDir = process.env.INVENTRAK_DATA_DIR || path.join(__dirname, '..', 'data');
const productsFile = path.join(dataDir, 'products.json');
const inventoryFile = path.join(dataDir, 'inventory.json');
const movementsFile = path.join(dataDir, 'stock_movements.json');
const orderFile = path.join(dataDir, 'order_inquiries.json');
const adjustmentsFile = path.join(dataDir, 'stock_adjustments.json');
const transfersFile = path.join(dataDir, 'stock_transfers.json');
const openapiFile = path.join(__dirname, '..', 'openapi.json');
// Stocktake counts: the in-memory equivalent of the SQLite inventory_counts
// table. Persisted like the other ledgers so the reconciliation survives a
// redeploy on the Firestore/Supabase drivers.
const countsFile = path.join(dataDir, 'inventory_counts.json');

// In-memory datasets. The JSON driver keeps users/sales/alerts in memory (as
// it always has); the Firestore driver hydrates them from the cloud at boot
// and persists every mutation, so they survive restarts.
// Demo users are seeded as bcrypt hashes (never plaintext). In Firestore mode
// these are the fallback until the cloud '@users' dataset is hydrated; legacy
// PLAINTEXT rows (old registrations, pre-hashing migrations) are upgraded on
// successful login via verifyPassword().needsRehash.
let users = [
  {
    id: 1,
    username: 'admin',
    password: hashPassword('admin123'),
    role: 'admin',
    email: 'admin@inventrak.com',
    phone: null,
    email_verified: true,
    created_at: new Date().toISOString(),
  },
  {
    id: 2,
    username: 'customer',
    password: hashPassword('customer123'),
    role: 'customer',
    email: 'customer@example.com',
    phone: null,
    email_verified: true,
    created_at: new Date().toISOString(),
  },
  // Demo staff account: proposes adjustments/transfers + scans stock, but
  // cannot approve anything (admin-only decision routes).
  {
    id: 3,
    username: 'staff',
    password: hashPassword('staff123'),
    role: 'staff',
    email: 'staff@inventrak.com',
    phone: null,
    email_verified: true,
    created_at: new Date().toISOString(),
  },
  // Management tier (roles.js): Super Admin manages accounts/roles; the Owner
  // has full business oversight and authorizes access decisions.
  {
    id: 4,
    username: 'owner',
    password: hashPassword('owner123'),
    role: 'owner',
    email: 'owner@inventrak.com',
    phone: null,
    email_verified: true,
    created_at: new Date().toISOString(),
  },
  {
    id: 5,
    username: 'superadmin',
    password: hashPassword('super123'),
    role: 'super_admin',
    email: 'superadmin@inventrak.com',
    phone: null,
    email_verified: true,
    created_at: new Date().toISOString(),
  },
];
let nextUserId = 6;
let salesTransactions = [];
let nextSaleId = 1;
let nextInquiryId = 1;
// Stocktake counts (mirrors the SQLite inventory_counts table).
const inventoryCounts = [];
let nextCountId = 1;
function persistCounts() {
  writeJSON(countsFile, inventoryCounts);
}

// Mirror the in-memory tables that live outside the regular file store for the
// JSON driver, so they survive restarts and hydrate across deploys on the cloud
// drivers (same pattern as @lots / @costingRecords / @customers).
function persistExtended() {
  if (useFirestore || useSupabase) {
    writeJSON('@unitConversions', unitConversions);
    writeJSON('@notificationLog', notificationLog);
    writeJSON('@backOrders', backOrders);
    writeJSON('@correctionRequests', correctionRequests);
  }
}

// ---------- backup / restore (driver-aware) ----------
//
// The npm-free backend's "database" is a set of named datasets held by the
// active store driver, which is why the snapshot code lives here: only this
// module knows how each dataset is laid out. The envelope, the validation and
// the response shape are shared with the SQLite backend
// (governance/backup.js), so management sees the same feature either way.
//
// Two kinds of dataset:
//   • row sets (the base documents + the '@' cloud datasets) — carried as
//     arrays of rows, exactly like a table.
//   • DOCUMENT datasets (inventory.json is { locations, items }) — carried as
//     a ONE-ROW array so `tables` stays uniformly a map of row arrays instead
//     of growing a second, differently-shaped section.
const BACKUP_DOCUMENT_FILES = {
  products: productsFile,
  inventory: inventoryFile,
  stock_movements: movementsFile,
  order_inquiries: orderFile,
  stock_adjustments: adjustmentsFile,
  stock_transfers: transfersFile,
};
// Datasets that only ever live in the cloud store (and in memory).
const BACKUP_CLOUD_DATASETS = [
  'users',
  'sales_transactions',
  'inventory_alerts',
  'stock_lots',
  'costing_records',
  'unit_conversions',
  'notification_records',
  'back_orders',
  'correction_requests',
  'customers',
];
// Optional in v1 snapshots so backups made before settings persistence remain
// restorable. New snapshots always carry the effective runtime configuration.
const BACKUP_OPTIONAL_DATASETS = ['system_settings'];

function backupDriverName() {
  if (useFirestore) return 'firestore';
  if (useSupabase) return 'supabase';
  return 'json';
}

function cloudBacked() {
  return useFirestore || useSupabase;
}

function asRowArray(value) {
  if (Array.isArray(value)) return value;
  return value == null ? [] : [value];
}

function backupDatasets() {
  const tables = {};
  for (const [name, file] of Object.entries(BACKUP_DOCUMENT_FILES)) {
    tables[name] = asRowArray(readJSON(file));
  }
  if (cloudBacked()) {
    tables.users = users;
    tables.sales_transactions = salesTransactions;
    tables.inventory_alerts = alerts;
    tables.stock_lots = stockLots;
    tables.costing_records = costingRecords;
    tables.unit_conversions = unitConversions;
    tables.notification_records = notificationLog;
    tables.back_orders = backOrders;
    tables.correction_requests = correctionRequests;
    tables.customers = customers;
  }
  tables.system_settings = [settings.getSettings()];
  return tables;
}

function nextIdAfter(rows) {
  return Math.max(0, ...rows.map(r => Number(r && r.id) || 0)) + 1;
}

/**
 * Replace every dataset from a snapshot. Unknown datasets are refused (a typo
 * must not be read as "delete nothing"), and the snapshot must be complete for
 * the running mode, so a partial upload cannot silently leave half the old
 * data in place.
 * Returns { restored } or { error }.
 */
function restoreBackupDatasets(tables) {
  const allowed = new Set([
    ...Object.keys(BACKUP_DOCUMENT_FILES),
    ...BACKUP_CLOUD_DATASETS,
    ...BACKUP_OPTIONAL_DATASETS,
  ]);
  const unknown = Object.keys(tables).filter(name => !allowed.has(name));
  if (unknown.length) return { error: `unknown dataset(s) for this backend: ${unknown.join(', ')}` };

  const required = Object.keys(BACKUP_DOCUMENT_FILES).concat(cloudBacked() ? BACKUP_CLOUD_DATASETS : []);
  const missing = required.filter(name => !Object.prototype.hasOwnProperty.call(tables, name));
  if (missing.length) return { error: `snapshot is missing dataset(s): ${missing.join(', ')}` };

  for (const [name, rows] of Object.entries(tables)) {
    if (!Array.isArray(rows)) return { error: `snapshot dataset "${name}" is not an array of rows` };
  }
  if (Object.prototype.hasOwnProperty.call(tables, 'system_settings')) {
    if (tables.system_settings.length !== 1) {
      return { error: 'snapshot dataset "system_settings" must contain exactly one settings row' };
    }
    const validSettings = settings.validateSettingsPatch(tables.system_settings[0]);
    if (!validSettings.ok) {
      return { error: `snapshot system settings are invalid: ${validSettings.errors.join('; ')}` };
    }
  }

  const restored = {};
  for (const [name, file] of Object.entries(BACKUP_DOCUMENT_FILES)) {
    const rows = tables[name];
    // The inventory document round-trips through its single-row wrapper.
    const value = name === 'inventory' ? rows[0] || null : rows;
    writeJSON(file, value);
    restored[name] = rows.length;
  }

  if (cloudBacked()) {
    users = tables.users;
    nextUserId = nextIdAfter(users);
    salesTransactions = tables.sales_transactions;
    nextSaleId = nextIdAfter(salesTransactions);
    alerts = tables.inventory_alerts;
    nextAlertId = nextIdAfter(alerts);
    stockLots = tables.stock_lots;
    nextLotId = nextIdAfter(stockLots);
    costingRecords = tables.costing_records;
    unitConversions = tables.unit_conversions;
    nextConversionId = nextIdAfter(unitConversions);
    notificationLog = tables.notification_records;
    nextNotificationId = nextIdAfter(notificationLog);
    backOrders = tables.back_orders;
    nextBackOrderId = nextIdAfter(backOrders);
    correctionRequests = tables.correction_requests;
    nextCorrectionId = nextIdAfter(correctionRequests);
    customers = tables.customers;
    nextCustomerId = nextIdAfter(customers);
    writeJSON('@users', users);
    writeJSON('@sales', salesTransactions);
    writeJSON('@alerts', alerts);
    persistExtended();
    persistLots();
  }

  if (Object.prototype.hasOwnProperty.call(tables, 'system_settings')) {
    settings.updateSettings(tables.system_settings[0]);
    restored.system_settings = 1;
  }

  return { restored };
}

let alerts = [];
let nextAlertId = 1;
// Costing snapshots: one immutable row per order inquiry, mirroring the
// costing_records table in the SQLite backend. Hydrated from the cloud store
// like @lots so the economics of past orders survive a redeploy.
let costingRecords = [];

// Unit conversion catalog: the small table behind unit conversion management.
// Only linear rate conversions are supported (from_unit -> to_unit at rate),
// which is enough for the common packaging conversions (kg<->g, L<->mL,
// pcs<->pack, etc.). Identity rows are forbidden because they make every
// conversion silently a no-op.
let unitConversions = [];
let nextConversionId = 1;

// Notification ledger: the dedicated notification records the checklist asked
// for. Every fire-and-forget notification the system attempts is recorded here
// so admins have a sent/delivered/failed view instead of hunting through logs.
let notificationLog = [];
let nextNotificationId = 1;

// Back-order ledger: one row per order inquiry that could not be fully
// fulfilled. A back order is conceptually an inquiry-level status, but it also
// carries the reason and the requested-by date so the staff and customer apps
// can treat "back ordered" as a real workflow, not just a label.
let backOrders = [];
let nextBackOrderId = 1;

// Approval correction ledger: the missing piece behind "approver comments and
// correction requests". When an admin rejects a submission, the comment is
// stored here and linked to the submission so staff can see exactly what to
// fix before resubmitting.
let correctionRequests = [];
let nextCorrectionId = 1;

// Customer Records: the business entity behind orders and sales, distinct from
// `users` (which are accounts). Kept in memory and persisted to '@customers'
// under a cloud driver, exactly like @lots and @costingRecords.
let customers = [];
let nextCustomerId = 1;

function persistCustomers() {
  if (useFirestore || useSupabase) writeJSON('@customers', customers);
}

// Memoized movement-aware critical levels (see critical-level.js). Declared up
// here because bootstrap() derives alerts before the helper block below runs.
let criticalCache = { at: 0, map: new Map() };

// Helper: persist every ledger that lives outside the ordinary file bucket.
// split out so the new ledgers do not need their own free-form persist function
// in each mutation site.
// verificationCodes: HMAC-SHA256 hash -> { user_id, expires_at }
let verificationCodes = new Map();

function persistVerificationCodes() {
  if (!useFirestore) return;
  writeJSON(
    '@verificationCodes',
    [...verificationCodes.entries()].map(([codeHash, t]) => ({
      code_hash: codeHash,
      user_id: t.user_id,
      expires_at: t.expires_at,
    })),
  );
}

// resetTokens: HMAC-SHA256 hash -> { user_id, expires_at }
let resetTokens = new Map();

function persistResetTokens() {
  if (!useFirestore) return;
  writeJSON(
    '@resetTokens',
    [...resetTokens.entries()].map(([codeHash, t]) => ({
      code_hash: codeHash,
      user_id: t.user_id,
      expires_at: t.expires_at,
    })),
  );
}

// --- Demo-token auth: HMAC-signed so a token cannot be forged. The SQLite
// backend signs JWTs with a secret; this mirrors that with zero dependencies.
const TOKEN_SECRET = process.env.NPMFREE_TOKEN_SECRET || 'inventrak-npmfree-token-secret';
// Mirrors the SQLite backend's 24h JWT lifetime. Env-tunable so tests can
// exercise expiry without waiting a day.
// TOKEN_TTL_MS is imported from config.js

if (!process.env.NPMFREE_TOKEN_SECRET) {
  // The fallback is PUBLIC (it lives in this repo): on a server running
  // without the env var, anyone who reads the source can forge admin tokens.
  // Render deploys must set NPMFREE_TOKEN_SECRET (see DEPLOY.md).
  console.warn(
    '[security] NPMFREE_TOKEN_SECRET is not set — using the PUBLIC fallback secret. ' +
      'Set NPMFREE_TOKEN_SECRET on the deployed server (Render: Service → Environment), ' +
      'or anyone who reads this repo can forge admin tokens.',
  );

  // In production, fail fast if NPMFREE_TOKEN_SECRET is not configured
  if (process.env.NODE_ENV === 'production') {
    console.error('[security] FATAL: NPMFREE_TOKEN_SECRET must be set in production');
    process.exit(1);
  }
}

// MFA challenge tokens are short-lived (10 minutes) so a leaked challenge
// can't be replayed into a session later.
// MFA_TOKEN_TTL_MS is imported from config.js

// Token format: demo-token-<userId>.<expiresAtEpochMs>.<jti>.<scope>.<sig>
// The expiry and jti are part of the SIGNED payload, so an attacker cannot
// extend a token or swap its scope, and the signature comparison runs in
// constant time. jti makes each token unique so logout can revoke it.
// Persisted revoked tokens — loaded at startup, pruned on read.
const REVOKED_FILE = path.join(__dirname, '..', 'data', 'revoked-tokens.json');
const revokedTokens = new Map(); // jti -> expiresAtMs
try {
  const raw = JSON.parse(require('fs').readFileSync(REVOKED_FILE, 'utf8'));
  const now = Date.now();
  for (const [jti, exp] of Object.entries(raw)) {
    if (exp > now) revokedTokens.set(jti, exp);
  }
} catch {
  /* first run or missing file — start empty */
}

function persistRevokedTokens() {
  const obj = {};
  for (const [jti, exp] of revokedTokens) obj[jti] = exp;
  try {
    require('fs').writeFileSync(REVOKED_FILE, JSON.stringify(obj, null, 2));
  } catch {}
}

function signToken(userId, opts = {}) {
  // Session TTL follows the live System Settings value (hours → ms) unless a
  // specific ttl was requested (MFA challenges keep their own short TTL).
  const exp = Date.now() + (opts.ttlMs || settings.getSessionTokenTtlMs());
  const jti = crypto.randomBytes(16).toString('hex');
  const scope = opts.scope || 'session';
  const payload = `${userId}.${exp}.${jti}.${scope}`;
  const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(payload).digest('base64url');
  return `demo-token-${payload}.${sig}`;
}

function pruneRevokedTokens() {
  const now = Date.now();
  let changed = false;
  for (const [jti, exp] of revokedTokens) {
    if (exp <= now) {
      revokedTokens.delete(jti);
      changed = true;
    }
  }
  if (changed) persistRevokedTokens();
}

// Returns { user, jti, scope, exp } or null. A revoked (logged-out) jti is
// rejected exactly like an expired token.
function verifyToken(token) {
  if (!token || !token.startsWith('demo-token-')) return null;
  const parts = token.slice('demo-token-'.length).split('.');
  if (parts.length !== 5) return null;
  const [idStr, expStr, jti, scope, sig] = parts;
  const id = Number(idStr);
  const exp = Number(expStr);
  if (!Number.isInteger(id) || id < 1 || !Number.isFinite(exp) || exp <= Date.now()) return null;
  pruneRevokedTokens();
  if (revokedTokens.has(jti)) return null;
  const expected = crypto
    .createHmac('sha256', TOKEN_SECRET)
    .update(`${idStr}.${expStr}.${jti}.${scope}`)
    .digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  const user = users.find(u => u.id === id);
  if (!user) return null;
  return { user, jti, scope, exp };
}

// All persistence flows through the active store driver. The store keys on
// the basename (products.json, inventory.json, ...) plus the virtual datasets
// ('@users', '@sales', '@alerts') that only the Firestore driver persists.
function readJSON(file) {
  return store.read(path.basename(file));
}

function writeJSON(file, obj) {
  store.write(path.basename(file), obj);
}

function readOpenapi() {
  try {
    return JSON.parse(fs.readFileSync(openapiFile, 'utf8'));
  } catch {
    return null;
  }
}

// Did this boot write the packaged demo data into an otherwise empty store?
// The backup scheduler needs to know: a boot that seeded itself holds nothing
// real, and its snapshot must never become the newest one an operator restores.
let bootSeededDemoData = false;

// First-boot seeding. Deterministic demo data: same fixed-seed PRNG and draw
// order as the SQLite seeder, so fresh boots of either backend produce
// IDENTICAL stock and sales. In JSON mode this runs synchronously at module
// load (as it always has); in Firestore mode it runs inside start() after the
// cloud cache is loaded, so it only seeds what is genuinely absent.
function bootstrap() {
  if (useFirestore || useSupabase) {
    // Hydrate the in-memory datasets from Firestore so registrations, sales
    // and alerts accumulate across restarts instead of resetting.
    const persistedUsers = readJSON('@users');
    const persistedSales = readJSON('@sales');
    const persistedAlerts = readJSON('@alerts');
    if (Array.isArray(persistedUsers) && persistedUsers.length) {
      users = persistedUsers;
      nextUserId = Math.max(...persistedUsers.map(u => u.id)) + 1;
    }
    if (Array.isArray(persistedSales) && persistedSales.length) {
      salesTransactions = persistedSales;
      nextSaleId = Math.max(...persistedSales.map(s => s.id)) + 1;
    }
    if (Array.isArray(persistedAlerts) && persistedAlerts.length) {
      alerts = persistedAlerts;
      nextAlertId = Math.max(...persistedAlerts.map(a => a.id)) + 1;
    }
    // FEFO lot ledger: hydrate across restarts so expiry-based consumption
    // order survives a redeploy (same as users/sales/alerts above).
    const persistedLots = readJSON('@lots');
    if (Array.isArray(persistedLots) && persistedLots.length) {
      stockLots = persistedLots;
      nextLotId = Math.max(...persistedLots.map(l => l.id)) + 1;
    }
    // Costing snapshots hydrate the same way: a redeploy must not erase the
    // profit figures a customer was quoted.
    const persistedCosting = readJSON('@costingRecords');
    if (Array.isArray(persistedCosting)) {
      costingRecords = persistedCosting;
    }
    const persistedConversions = readJSON('@unitConversions');
    if (Array.isArray(persistedConversions)) {
      unitConversions = persistedConversions;
    }
    const persistedNotifications = readJSON('@notificationLog');
    if (Array.isArray(persistedNotifications)) {
      notificationLog = persistedNotifications;
    }
    const persistedBackOrders = readJSON('@backOrders');
    if (Array.isArray(persistedBackOrders)) {
      backOrders = persistedBackOrders;
    }
    const persistedCorrections = readJSON('@correctionRequests');
    if (Array.isArray(persistedCorrections)) {
      correctionRequests = persistedCorrections;
    }
    // Customer Records hydrate the same way — one row per real person must
    // survive a redeploy, or customer history silently resets.
    const persistedCustomers = readJSON('@customers');
    if (Array.isArray(persistedCustomers) && persistedCustomers.length) {
      customers = persistedCustomers;
      nextCustomerId = Math.max(...customers.map(c => Number(c.id) || 0)) + 1;
    }
    // Hydrated users may predate verification (or come from a plaintext-era
    // migration) — treat any row that isn't explicitly false as verified, so
    // existing accounts are never locked out by the new signup gate.
    users = users.map(u => ({
      ...u,
      email_verified: u.email_verified !== false,
      phone: u.phone == null ? null : u.phone,
    }));
    const persistedResets = readJSON('@resetTokens');
    if (Array.isArray(persistedResets)) {
      resetTokens = new Map(persistedResets.map(t => [t.code_hash, { user_id: t.user_id, expires_at: t.expires_at }]));
    }
    const persistedVerifications = readJSON('@verificationCodes');
    if (Array.isArray(persistedVerifications)) {
      verificationCodes = new Map(
        persistedVerifications.map(t => [t.code_hash, { user_id: t.user_id, expires_at: t.expires_at }]),
      );
    }
  }

  if (!readJSON(inventoryFile)) {
    const products = readJSON(productsFile) || [];
    const rand = mulberry32(DEMO_SEED);
    const items = products.map((p, idx) => {
      const stocks = {};
      let total = 0;
      // Draws 1-3: location stock (same formula as the SQLite seeder).
      DEMO_LOCATIONS.forEach(l => {
        const q = Math.floor(rand() * 160) + 20;
        stocks[l] = q;
        total += q;
      });
      // The remaining draws belong to the sales stream; consume them so the
      // next product's stock draws line up with the SQLite seeder's stream.
      // Must match seedSales() exactly: 1 FSN frequency draw + 2 draws
      // (qty, daysAgo) per customer.
      for (let i = 0; i < DEMO_CUSTOMERS.length * 2 + 1; i++) rand();
      return {
        product: formatProduct(p, idx),
        locations: stocks,
        total,
      };
    });
    writeJSON(inventoryFile, { locations: DEMO_LOCATIONS, items });
    // A seeded catalog and nothing else: this container's data is the demo.
    bootSeededDemoData = true;
  }

  seedSales();

  // Low-stock alerts are DERIVED, not seeded: refreshAlerts() reconciles them
  // against each product's movement-aware critical level once the seeded sales
  // history exists, so a fresh boot produces the identical alert set the
  // SQLite backend derives. Only on a fresh boot (alerts empty) so real event-
  // driven alerts are never overwritten. Deferred to the next tick because
  // bootstrap() runs before the module's `let stockLots` has been evaluated.
  if (alerts.length === 0) {
    process.nextTick(() => {
      try {
        refreshAlerts();
      } catch (err) {
        console.error('[alerts] initial refresh failed:', err.message);
      }
    });
  }

  if (!readJSON(movementsFile)) writeJSON(movementsFile, []);
  if (!readJSON(orderFile)) writeJSON(orderFile, []);
  if (!readJSON(adjustmentsFile)) writeJSON(adjustmentsFile, []);
  if (!readJSON(transfersFile)) writeJSON(transfersFile, []);

  if (useFirestore || useSupabase) {
    writeJSON('@users', users);
    writeJSON('@sales', salesTransactions);
    writeJSON('@alerts', alerts);
    persistExtended();
  }
}
if (!useFirestore && !useSupabase) bootstrap();

// Seed the in-memory sales history from the same stream (draws 4-9 per
// product: 2 per customer), mirroring the SQLite seeder exactly.
function seedSales() {
  if (salesTransactions.length > 0) return;
  const products = readJSON(productsFile) || [];
  if (!products.length) return;
  bootSeededDemoData = true;
  const rand = mulberry32(DEMO_SEED);
  products.forEach((p, idx) => {
    // Draws 1-3 belong to location stock; consume them to keep the stream
    // aligned with the SQLite seeder's per-product draw order.
    DEMO_LOCATIONS.forEach(() => rand());
    const price = p['Price'] || p.price || 1;
    // Same FSN frequency draw as the SQLite seeders (app.js / seed.js):
    // rare (~15%) sells only outside the 90-day window (Non-moving),
    // active products sell across the last 45 days (Fast/Slow mix).
    const fsnRoll = rand();
    const isFsnRare = fsnRoll >= 0.85;
    DEMO_CUSTOMERS.forEach(cust => {
      const saleQty = isFsnRare ? Math.floor(rand() * 2) + 1 : Math.floor(rand() * 15) + 1;
      const daysAgo = isFsnRare ? 90 + Math.floor(rand() * 90) : Math.floor(rand() * 45);
      salesTransactions.push({
        id: nextSaleId++,
        product_id: idx + 1,
        qty: saleQty,
        unit_price: price,
        total_amount: saleQty * price,
        transaction_date: new Date(SEED_EPOCH - daysAgo * 86400000).toISOString(),
        customer_name: cust,
        // Seeded history predates Customer Records and carries only a free-text
        // name, so customer_id is NULL. Stated explicitly (rather than omitted)
        // so the row shape matches SQLite's SELECT *, which always emits the key
        // — the cross-backend contract test compares key sets.
        customer_id: null,
      });
    });
  });
}

function formatProduct(p, idx) {
  const now = new Date().toISOString();
  const pick = (a, b, fallback) => (a !== undefined ? a : b !== undefined ? b : fallback);
  return {
    id: idx + 1,
    name: pick(p['Product Name'], p.name, ''),
    category: pick(p['Category'], p.category, ''),
    brand: pick(p['Brand'], p.brand, ''),
    description: pick(p['Description'], p.description, ''),
    size: pick(p['Size'], p.size, ''),
    unit: pick(p['Unit'], p.unit, ''),
    // Preserve an explicit null (partial PUT nulls the column) to match SQLite.
    price: pick(p['Price'], p.price, 0),
    // Cost of goods: absent in the seeded catalog means "not costed", which
    // must surface as null (not 0) so costing.js can tell them apart.
    cost: pick(p['Cost'], p.cost, null) === undefined ? null : (pick(p['Cost'], p.cost, null) || null),
    status: pick(p['status'], p.status, 'active'),
    // Firestore maps null -> ''; normalize back to null for SQLite parity.
    image: pick(p['Image'], p.image, '') || null,
    // QR identification: stored custom SKU wins; otherwise the deterministic
    // system SKU from the positional id — the same rule the SQLite backfill
    // and seed use, so both backends surface identical skus.
    sku: pick(p['Sku'], p.sku, null) || skuForProductId(idx + 1),
    // Per-customer purchase limit. Same shape as the SQLite row after
    // products.js normalizes it, because the contract tests compare the two
    // backends key by key.
    order_limit_enabled: Boolean(Number(pick(p.order_limit_enabled, p.order_limit_enabled, 0))),
    max_per_customer: p.max_per_customer == null ? null : Number(p.max_per_customer),
    limit_scope: p.limit_scope || 'across_orders',
    limit_period: p.limit_period || 'month',
    created_at: p.created_at || now,
    updated_at: p.updated_at || now,
  };
}

// Seeded products.json rows carry no status field (treated as active); active
// is the only status that may be sold or stocked (mirrors the SQLite
// `WHERE status = 'active'` checks — a nulled status counts as inactive).
function isProductActive(p) {
  return p && (p['status'] === undefined || p['status'] === 'active');
}

// Exact-path matcher for the parametrized routes (e.g. /api/products/1):
// requires exactly `segments` path parts with a numeric final segment, so
// deeper paths 404 exactly like Express routes do.
function isParamPath(url, prefix, segments) {
  const parts = url.split('?')[0].split('/').filter(Boolean);
  return (
    parts.length === segments &&
    parts.slice(0, segments - 1).join('/') === prefix &&
    /^\d+$/.test(parts[parts.length - 1])
  );
}

// Numeric id from the final path segment of a URL matched by isParamPath
// (e.g. '/api/notifications/12' -> 12). Returns NaN when the final segment is
// not numeric, so callers can reject it rather than silently treating it as 0.
function lastParamInt(url) {
  const parts = url.split('?')[0].split('/').filter(Boolean);
  const last = parts[parts.length - 1];
  return Number(last);
}

// Dynamic demand: actual sales volume, mirroring the SQLite backend's
// sales-transaction SUM(qty) with the same fallbacks (100 bulk / 1000 single).
function computeDemand(productId, fallback = 100) {
  const qty = salesTransactions
    .filter(s => Number(s.product_id) === Number(productId))
    .reduce((sum, s) => sum + (Number(s.qty) || 0), 0);
  return qty > 0 ? qty : fallback;
}

// Lot ledger for the npm-free backend. The SQLite backend persists real lots
// in the stock_lots table; here we keep the equivalent ledger in memory (and
// in the cloud store via '@lots' when Firestore/Supabase drivers are active)
// so FEFO ordering behaves identically on every driver. Lots are appended on
// stock-in (or approved transfer/adjustment) and decremented on stock-out.
let stockLots = [];
let nextLotId = 1;

function persistLots() {
  if (useFirestore || useSupabase) writeJSON('@lots', stockLots);
}

// Legacy backfill: lots predating the FEFO ledger (or a fresh boot where
// nothing has moved yet) need one lot per product/location so FEFO ordering
// and the best-before alerts have something to order against.
//
// It runs on EVERY read, not only when the ledger is completely empty. The
// previous version bailed out as soon as ANY movement had recorded one lot,
// so the quantities that had never moved stayed lot-less: FEFO silently
// ignored them, the leftover fell through the "legacy/overflow" branch with
// no expiry attached, and the lot ledger stopped reconciling with stock.
// The backfill is keyed per (product, location) and covers only the shortfall,
// so a pair that already balances gains nothing and re-reading is a no-op.
function ensureLotsFromSnapshot(inv) {
  let added = false;
  // Units already accounted for by a real lot, per (product, location).
  const covered = new Map();
  for (const l of stockLots) {
    const key = `${l.product_id}@${l.location_id}`;
    covered.set(key, (covered.get(key) || 0) + Number(l.qty || 0));
  }
  inv.items.forEach(item => {
    inv.locations.forEach(loc => {
      const qty = item.locations[loc] || 0;
      if (qty <= 0) return;
      const locationId = inv.locations.indexOf(loc) + 1;
      const key = `${item.product.id}@${locationId}`;
      // Backfill only the SHORTFALL. A pair with some dated lots but less on
      // the shelf than the lots account for (seeded stock that never moved)
      // still needs a non-expiring lot for the difference; a pair that already
      // balances gets nothing, so re-reading never inflates the ledger.
      const shortfall = qty - (covered.get(key) || 0);
      if (shortfall <= 0) return;
      stockLots.push({
        id: nextLotId++,
        product_id: item.product.id,
        location_id: locationId,
        qty: shortfall,
        received_at: new Date().toISOString(),
        expiry_date: null,
      });
      covered.set(key, qty);
      added = true;
    });
  });
  if (added) persistLots();
}

function recordLot(productId, locationId, qty, now, expiryDate) {
  stockLots.push({
    id: nextLotId++,
    product_id: productId,
    location_id: locationId,
    qty,
    received_at: now,
    expiry_date: expiryDate || null,
  });
  persistLots();
}

// Allocation policy is shared with SQLite: FEFO is the dated-goods default,
// and FIFO can be selected in Governance → System Settings.
function consumeLots(productId, locationId, qty) {
  let remaining = qty;
  // Consumption manifest (mirrors the SQLite consumeStockLots): what was
  // actually taken, grouped per lot by expiry_date, so a transfer can
  // recreate matching destination lots — expiry travels with the goods.
  // lot_id and received_at are additive (groupManifestByExpiry keys on
  // expiry_date only) and exist so a caller can report WHICH batch went.
  const manifest = [];
  const candidates = stockLots
    .filter(
      l => Number(l.product_id) === Number(productId) && Number(l.location_id) === Number(locationId) && l.qty > 0,
    )
    .sort((a, b) => compareLots(a, b, settings.getInventoryAlgorithmSettings().lot_allocation_policy));
  for (const lot of candidates) {
    if (remaining <= 0) break;
    const take = Math.min(lot.qty, remaining);
    lot.qty -= take;
    remaining -= take;
    manifest.push({
      lot_id: lot.id,
      expiry_date: lot.expiry_date == null ? null : lot.expiry_date,
      received_at: lot.received_at == null ? null : lot.received_at,
      qty: take,
    });
  }
  if (remaining > 0) {
    // Stock existed without a matching lot (legacy/overflow path) — treat it
    // as non-expiring in the manifest so the destination still balances.
    manifest.push({ lot_id: null, expiry_date: null, received_at: null, qty: remaining });
  }
  if (candidates.length || manifest.length) persistLots();
  return manifest;
}

// Collapse a consumption manifest into one group per distinct expiry_date,
// preserving consumption order (mirrors the SQLite backend).
function groupManifestByExpiry(manifest) {
  const groups = [];
  for (const entry of manifest) {
    const expiry = entry.expiry_date == null ? null : entry.expiry_date;
    const existing = groups.find(g => g.expiry_date === expiry);
    if (existing) existing.qty += entry.qty;
    else groups.push({ expiry_date: expiry, qty: entry.qty });
  }
  return groups;
}

function getInventory() {
  const inv = readJSON(inventoryFile) || { locations: [], items: [] };
  return inv;
}

// ===== Derived alerts (mirrors the SQLite backend) =====
//
// Alerts are DERIVED rather than stored by hand: low-stock alerts come from
// each product's movement-aware critical level (critical-level.js) and
// best-before alerts come from the FEFO lot ledger. Same shared module, same
// numbers, so the two backends stay byte-identical (contract-tested).

// Memoized for a minute so a stock movement never re-runs the FSN pass
// (declared with the other module state, above bootstrap()).
function criticalLevels(now = Date.now()) {
  if (criticalCache.map.size && now - criticalCache.at < 60000) return criticalCache.map;
  const products = (readJSON(productsFile) || []).map((p, idx) => ({ id: idx + 1, name: p.name, price: p.price }));
  const sales = salesTransactions.length ? salesTransactions : readJSON('@sales') || [];
  criticalCache = { at: now, map: criticalLevelMap(products, sales) };
  return criticalCache.map;
}

function criticalLevelOf(productId) {
  return criticalLevelFromMap(criticalLevels(), productId);
}

// Raised by a movement that drops a location to/below its critical level.
// Returns `{ threshold, current_qty, raised }` when the location is at or
// below its critical level, else null — mirrors the return value of the
// SQLite backend's alert branch in applyMovementEffect, so both drivers
// report the same thing to a caller (the till screen).
function upsertLowStockAlert(productId, locationId, qty) {
  const threshold = criticalLevelOf(productId);
  if (qty > threshold) return null;
  const existing = alerts.find(
    a =>
      a.product_id === Number(productId) &&
      a.location_id === Number(locationId) &&
      a.alert_type === 'low_stock' &&
      a.status === 'active',
  );
  if (existing) {
    existing.current_qty = qty;
    existing.threshold = threshold;
    if (useFirestore || useSupabase) writeJSON('@alerts', alerts);
    return { threshold, current_qty: qty, raised: false };
  }
  const inv = getInventory();
  const item = inv.items.find(i => i.product && Number(i.product.id) === Number(productId));
  alerts.push({
    id: nextAlertId++,
    product_id: Number(productId),
    location_id: Number(locationId),
    product_name: (item && item.product && item.product.name) || `Product ${productId}`,
    location_name: inv.locations[Number(locationId) - 1] || 'All',
    alert_type: 'low_stock',
    threshold,
    current_qty: qty,
    expiry_date: null,
    status: 'active',
    created_at: new Date().toISOString(),
    resolved_at: null,
  });
  if (useFirestore || useSupabase) writeJSON('@alerts', alerts);
  return { threshold, current_qty: qty, raised: true };
}

// Reconcile every active low-stock alert against the current critical levels:
// raise, refresh, and auto-resolve — the same pass the SQLite backend runs.
function refreshLowStockAlerts() {
  const inv = getInventory();
  const map = criticalLevels();
  const locations = inv.locations || [];
  const live = new Set();

  (inv.items || []).forEach(item => {
    const productId = Number(item.product && item.product.id);
    if (!Number.isFinite(productId)) return;
    const level = criticalLevelFromMap(map, productId);
    Object.entries(item.locations || {}).forEach(([locName, qty]) => {
      const locationId = locations.indexOf(locName) + 1;
      if (!locationId) return;
      const quantity = Number(qty) || 0;
      if (quantity > level) return;
      live.add(`${productId}:${locationId}`);
      const existing = alerts.find(
        a =>
          a.product_id === productId &&
          a.location_id === locationId &&
          a.alert_type === 'low_stock' &&
          a.status === 'active',
      );
      if (existing) {
        existing.current_qty = quantity;
        existing.threshold = level;
        return;
      }
      alerts.push({
        id: nextAlertId++,
        product_id: productId,
        location_id: locationId,
        product_name: (item.product && item.product.name) || `Product ${productId}`,
        location_name: locations[locationId - 1] || 'All',
        alert_type: 'low_stock',
        threshold: level,
        current_qty: quantity,
        expiry_date: null,
        status: 'active',
        created_at: new Date().toISOString(),
        resolved_at: null,
      });
    });
  });

  alerts.forEach(a => {
    if (a.alert_type !== 'low_stock' || a.status !== 'active') return;
    if (!live.has(`${a.product_id}:${a.location_id}`)) {
      a.status = 'resolved';
      a.resolved_at = new Date().toISOString();
    }
  });
  if (useFirestore || useSupabase) writeJSON('@alerts', alerts);
}

// Best-before alerts derived from the FEFO lot ledger: a lot still in stock
// expiring inside the window raises 'expiring_soon', a past-date lot raises
// 'expired'. threshold carries the DAYS REMAINING (negative once past).
const EXPIRY_WARNING_DAYS = 30;

// ---------- unit conversion catalog ----------

function normalizeUnit(u) {
  if (u == null) return '';
  return String(u).trim().toLowerCase();
}

function upsertUnitConversion({ from_unit, to_unit, rate, note }) {
  from_unit = normalizeUnit(from_unit);
  to_unit = normalizeUnit(to_unit);
  if (!from_unit || !to_unit) return { error: 'from_unit and to_unit are required' };
  if (from_unit === to_unit) return { error: 'conversion cannot be an identity' };
  const rateNum = Number(rate);
  if (!Number.isFinite(rateNum) || rateNum <= 0) return { error: 'rate must be a positive number' };
  const idx = unitConversions.findIndex((c) => c.from_unit === from_unit && c.to_unit === to_unit);
  const row = {
    id: idx >= 0 ? unitConversions[idx].id : nextConversionId++,
    from_unit,
    to_unit,
    rate: rateNum,
    note: note == null ? null : String(note || '').trim(),
    created_by: null,
    created_at: idx >= 0 ? unitConversions[idx].created_at : new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  if (idx >= 0) unitConversions[idx] = row;
  else unitConversions.push(row);
  persistExtended();
  return { conversion: row };
}

function listUnitConversions() {
  return unitConversions.map((c) => ({ ...c }));
}

function removeUnitConversion(id) {
  const idx = unitConversions.findIndex((c) => Number(c.id) === Number(id));
  if (idx < 0) return { notFound: true };
  const removed = unitConversions.splice(idx, 1)[0];
  persistExtended();
  return { removed };
}

// Convert a quantity from one unit into another using the catalog. When there
// is no matching conversion row, returns null rather than guessing.
function convertUnit(fromUnit, toUnit, value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  if (normalizeUnit(fromUnit) === normalizeUnit(toUnit)) return value;
  const row = unitConversions.find(
    (c) => c.from_unit === normalizeUnit(fromUnit) && c.to_unit === normalizeUnit(toUnit),
  );
  if (row) {
    const rate = Number(row.rate);
    const converted = value * rate;
    return Number.isFinite(rate) && rate > 0 && Number.isFinite(converted) ? converted : null;
  }
  const reverse = unitConversions.find(
    (c) => c.from_unit === normalizeUnit(toUnit) && c.to_unit === normalizeUnit(fromUnit),
  );
  if (!reverse || !(Number(reverse.rate) > 0)) return null;
  const converted = value / Number(reverse.rate);
  return Number.isFinite(converted) ? converted : null;
}

// ---------- notification ledger ----------

function recordNotification({ event, channel, recipient, subject, status, detail, related_id, related_type }) {
  const row = {
    id: nextNotificationId++,
    event: String(event || '').trim(),
    channel: String(channel || '').trim(),
    recipient: recipient == null ? null : String(recipient || '').trim(),
    subject: subject == null ? null : String(subject || '').trim(),
    status: status == null ? 'attempted' : String(status).trim(),
    detail: detail == null ? null : String(detail || '').trim(),
    related_id: related_id == null ? null : Number(related_id) || null,
    related_type: related_type == null ? null : String(related_type || '').trim(),
    created_at: new Date().toISOString(),
  };
  notificationLog.push(row);
  persistExtended();
  return row;
}

// Register the ledger as the notify layer's recorder so every message the
// system attempts lands here (sent/logged/failed) for the admin notifications
// view -- without this the ledger would exist but stay permanently empty.
setNotificationRecorder(recordNotification);

function listNotifications({ limit = 200, offset = 0, event, channel, status } = {}) {
  let rows = notificationLog.slice();
  rows.reverse();
  if (event) rows = rows.filter((r) => r.event === event);
  if (channel) rows = rows.filter((r) => r.channel === channel);
  if (status) rows = rows.filter((r) => r.status === status);
  const total = rows.length;
  rows = rows.slice(offset, offset + limit);
  rows.reverse();
  return { rows, total, limit, offset };
}

// ---------- back orders ----------

function upsertBackOrder({ inquiry_id, reason, requested_by_date, status, note }) {
  const existing = backOrders.find((b) => Number(b.inquiry_id) === Number(inquiry_id));
  const row = {
    id: existing ? existing.id : nextBackOrderId++,
    inquiry_id: Number(inquiry_id),
    reason: reason == null ? existing?.reason ?? null : String(reason || '').trim(),
    requested_by_date: requested_by_date == null ? existing?.requested_by_date ?? null : String(requested_by_date || '').trim(),
    status: String(status || existing?.status || 'open').trim(),
    note: note == null ? existing?.note ?? null : String(note || '').trim(),
    updated_at: new Date().toISOString(),
    created_at: existing ? existing.created_at : new Date().toISOString(),
  };
  if (existing) { Object.assign(existing, row); }
  else { backOrders.push(row); }
  persistExtended();
  return { backOrder: row };
}

function listBackOrders() {
  return backOrders.map((b) => ({ ...b }));
}

function getBackOrderForInquiry(inquiryId) {
  return backOrders.find((b) => Number(b.inquiry_id) === Number(inquiryId)) || null;
}

// ---------- correction requests ----------

function createCorrectionRequest({ submission_id, submission_type, comment, requested_by }) {
  if (submission_id == null || submission_id === '') return { error: 'submission_id is required' };
  if (!comment || !String(comment).trim()) return { error: 'comment is required' };
  const row = {
    id: nextCorrectionId++,
    submission_id: Number(submission_id),
    submission_type: String(submission_type || '').trim(),
    comment: String(comment).trim(),
    requested_by: requested_by == null ? null : String(requested_by || '').trim(),
    status: 'open',
    created_at: new Date().toISOString(),
  };
  correctionRequests.push(row);
  persistExtended();
  return { correctionRequest: row };
}

function listCorrectionRequests({ submission_id, status } = {}) {
  let rows = correctionRequests.slice();
  if (submission_id != null && submission_id !== '') rows = rows.filter((r) => Number(r.submission_id) === Number(submission_id));
  if (status) rows = rows.filter((r) => r.status === status);
  return rows.map((r) => ({ ...r }));
}

// The newest OPEN correction for one submission — the projection the
// adjustment/transfer listings carry so an approver's reject comment reaches
// the staff app that already polls those endpoints.
function openCorrectionFor(submissionId, submissionType) {
  const matches = correctionRequests.filter(
    (c) => c.status === 'open' && c.submission_type === submissionType && Number(c.submission_id) === Number(submissionId),
  );
  return matches.length ? matches[matches.length - 1] : null;
}

function resolveCorrectionRequest(id, status) {
  const row = correctionRequests.find((r) => Number(r.id) === Number(id));
  if (!row) return { notFound: true };
  row.status = String(status || 'closed').trim();
  row.updated_at = new Date().toISOString();
  persistExtended();
  return { correctionRequest: row };
}

function refreshExpiryAlerts(now = new Date()) {
  const today = new Date(now.getTime());
  today.setUTCHours(0, 0, 0, 0);
  const inv = getInventory();
  const locations = inv.locations || [];
  const live = new Set();

  // Collapse the lot ledger to one row per (product, location, expiry).
  const grouped = new Map();
  for (const lot of stockLots) {
    if (!lot.expiry_date || Number(lot.qty) <= 0) continue;
    const key = `${lot.product_id}:${lot.location_id}:${lot.expiry_date}`;
    grouped.set(key, (grouped.get(key) || 0) + Number(lot.qty));
  }

  for (const [key, qty] of grouped) {
    const [rawProduct, rawLocation, expiry] = key.split(':');
    const productId = Number(rawProduct);
    const locationId = Number(rawLocation);
    const exp = new Date(`${expiry}T00:00:00Z`);
    if (!Number.isFinite(exp.getTime())) continue;
    const daysLeft = Math.round((exp.getTime() - today.getTime()) / 86400000);
    if (daysLeft > EXPIRY_WARNING_DAYS) continue;

    const type = daysLeft < 0 ? 'expired' : 'expiring_soon';
    live.add(`${productId}:${locationId}:${type}`);

    const flipped = alerts.find(
      a =>
        a.product_id === productId &&
        a.location_id === locationId &&
        a.alert_type === (type === 'expired' ? 'expiring_soon' : 'expired') &&
        a.status === 'active',
    );
    if (flipped) {
      flipped.status = 'resolved';
      flipped.resolved_at = new Date().toISOString();
    }

    const existing = alerts.find(
      a => a.product_id === productId && a.location_id === locationId && a.alert_type === type && a.status === 'active',
    );
    if (existing) {
      existing.threshold = daysLeft;
      existing.current_qty = qty;
      existing.expiry_date = expiry;
      continue;
    }
    const item = (inv.items || []).find(i => i.product && Number(i.product.id) === productId);
    alerts.push({
      id: nextAlertId++,
      product_id: productId,
      location_id: locationId,
      product_name: (item && item.product && item.product.name) || `Product ${productId}`,
      location_name: locations[locationId - 1] || 'All',
      alert_type: type,
      threshold: daysLeft,
      current_qty: qty,
      expiry_date: expiry,
      status: 'active',
      created_at: new Date().toISOString(),
      resolved_at: null,
    });
  }

  alerts.forEach(a => {
    if (a.status !== 'active') return;
    if (a.alert_type !== 'expiring_soon' && a.alert_type !== 'expired') return;
    if (!live.has(`${a.product_id}:${a.location_id}:${a.alert_type}`)) {
      a.status = 'resolved';
      a.resolved_at = new Date().toISOString();
    }
  });
  if (useFirestore || useSupabase) writeJSON('@alerts', alerts);
}

// Stocktake overdue flags — the in-memory twin of alert-helpers.js's pass.
// Same pure scheduler (src/stocktake.js) fed from the JSON store, so the
// npm-free backend produces the same board and the same flags as SQLite.
function refreshStocktakeAlerts(now = Date.now()) {
  const cycleDays = settings.getStocktakeCycleDays();
  const inv = getInventory();
  const locations = (inv.locations || []).map((name, index) => ({ id: index + 1, name }));

  const stock = [];
  for (const item of inv.items || []) {
    if (!item || !item.product) continue;
    for (let i = 0; i < (inv.locations || []).length; i++) {
      const name = inv.locations[i];
      if (item.locations[name] === undefined) continue; // no row -> no stock record
      stock.push({ product_id: Number(item.product.id), location_id: i + 1, quantity: Number(item.locations[name]) || 0 });
    }
  }
  const counts = (inventoryCounts.length ? inventoryCounts : readJSON('@counts') || []).map(c => ({
    product_id: Number(c.product_id),
    location_id: Number(c.location_id),
    counted_at: c.counted_at,
  }));

  const board = schedule({ locations, stock, counts, cycleDays, now });
  const live = new Set();

  for (const row of board.rows) {
    if (row.status !== 'overdue' && row.status !== 'never_counted') continue;
    live.add(row.location_id);
    const daysPastDue = Math.max(0, -(row.days_until_due == null ? 0 : row.days_until_due));
    const staleLines = row.stale_lines + row.never_counted_lines;

    const existing = alerts.find(
      a =>
        (a.product_id == null || a.product_id === '') &&
        Number(a.location_id) === row.location_id &&
        a.alert_type === 'stale_count' &&
        a.status === 'active',
    );
    if (existing) {
      existing.threshold = daysPastDue;
      existing.current_qty = staleLines;
      continue;
    }
    alerts.push({
      id: nextAlertId++,
      product_id: null,
      location_id: row.location_id,
      product_name: null,
      location_name: row.location,
      alert_type: 'stale_count',
      threshold: daysPastDue,
      current_qty: staleLines,
      expiry_date: null,
      status: 'active',
      created_at: new Date(now).toISOString(),
      resolved_at: null,
    });
  }

  alerts.forEach(a => {
    if (a.status !== 'active') return;
    if (a.alert_type !== 'stale_count') return;
    if (!live.has(Number(a.location_id))) {
      a.status = 'resolved';
      a.resolved_at = new Date(now).toISOString();
    }
  });
  if (useFirestore || useSupabase) writeJSON('@alerts', alerts);
  return board;
}

function refreshAlerts() {
  refreshLowStockAlerts();
  refreshExpiryAlerts();
  refreshStocktakeAlerts();
}

function computeAlerts() {
  return alerts.filter(a => a.status === 'active');
}

function bodyError(res, err) {
  if (err && err.status === 413) return sendJson(res, 413, { error: 'Payload Too Large' });
  return sendJson(res, 400, { error: 'Invalid JSON' });
}

function parseBody(req, callback) {
  return parseBodyWithLimit(req, MAX_BODY_BYTES, callback);
}

function parseBodyWithLimit(req, limitBytes, callback) {
  let body = '';
  let tooLarge = false;
  req.on('data', chunk => {
    if (tooLarge) return;
    body += chunk;
    // Count raw bytes (not chars) so multibyte UTF-8 bodies are capped at the
    // same limit Express/body-parser applies.
    if (Buffer.byteLength(body) > limitBytes) {
      tooLarge = true;
      body = '';
    }
  });
  req.on('end', () => {
    if (tooLarge) return callback({ status: 413 });
    try {
      callback(null, JSON.parse(body || '{}'));
    } catch (err) {
      callback(err);
    }
  });
}

function parseRawBodyWithLimit(req, limitBytes, callback) {
  const chunks = [];
  let size = 0;
  let tooLarge = false;
  req.on('data', (chunk) => {
    if (tooLarge) return;
    size += chunk.length;
    if (size > limitBytes) {
      tooLarge = true;
      chunks.length = 0;
      return;
    }
    chunks.push(chunk);
  });
  req.on('end', () => {
    if (tooLarge) return callback({ status: 413 });
    callback(null, Buffer.concat(chunks, size));
  });
}

let requestCounter = 0;
function sendJson(res, status, payload, cacheControl) {
  const requestId = `req-${++requestCounter}-${Date.now().toString(36)}`;
  const headers = {
    'Content-Type': 'application/json',
    'X-Request-Id': requestId,
    'Access-Control-Allow-Origin': res.getHeader('Access-Control-Allow-Origin') || '*',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Credentials': 'true',
    'Content-Security-Policy': 'default-src \'none\'; frame-ancestors \'none\'',
  };
  if (cacheControl) headers['Cache-Control'] = cacheControl;
  res.writeHead(status, headers);
  res.end(JSON.stringify(payload));
}

const ALLOWED_ORIGINS = (process.env.CORS_ORIGINS || '')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);
function setCorsHeaders(req, res) {
  const origin = req.headers.origin || '';
  // In production, only allow explicitly listed origins. In local dev with no
  // CORS_ORIGINS set, allow all (convenience). This prevents arbitrary sites
  // from making authenticated API calls to the deployed server.
  const allowed = ALLOWED_ORIGINS.length === 0 || ALLOWED_ORIGINS.includes(origin);
  res.setHeader('Access-Control-Allow-Origin', allowed ? origin || '*' : ALLOWED_ORIGINS[0]);
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Credentials', 'true');
}

// Defense-in-depth response headers applied to every response. HSTS is only
// sent when the request actually arrived over TLS (Render terminates HTTPS
// and sets X-Forwarded-Proto) — never on a local plaintext dev server.
function setSecurityHeaders(req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-XSS-Protection', '0');
  res.setHeader('Permissions-Policy', 'microphone=(), geolocation=()');
  if (req.headers['x-forwarded-proto'] === 'https') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
}

// --- Demo-token auth (mirrors the SQLite backend's protected routes) ---
function authUser(req) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];
  if (!token) return { missing: true };
  const result = verifyToken(token);
  if (!result) return { invalid: true };
  // Stash the raw token + jti so handlers (logout, audit) can revoke it.
  req.token = token;
  req.tokenJti = result.jti;
  req.tokenScope = result.scope;
  return { user: result.user, jti: result.jti };
}

function requireAuth(req, res, adminOnly = false, next) {
  const result = authUser(req);
  if (result.missing) return sendJson(res, 401, { error: 'Access token required' });
  if (result.invalid) return sendJson(res, 403, { error: 'Invalid or expired token' });
  // `adminOnly` may be a boolean (true = the admin tier, false = any authed
  // user) or an explicit array of allowed roles for the staff split. The tier
  // membership comes from roles.js so this mirrors the SQLite backend exactly.
  const allowed = Array.isArray(adminOnly) ? adminOnly : adminOnly ? ADMIN_TIER : null;
  if (allowed && !allowed.includes(result.user.role)) {
    const error = allowed === MANAGEMENT_TIER ? 'Owner or Super Admin access required' : 'Admin access required';
    return sendJson(res, 403, { error });
  }
  req.user = result.user;
  return next(req, res);
}

const swaggerUiHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>Sylver's API Docs</title>
  <link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5/swagger-ui.css" />
</head>
<body style="margin:0">
  <div id="swagger-ui"></div>
  <script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
  <script>
    window.onload = function () {
      window.ui = SwaggerUIBundle({
        url: '/api/openapi.json',
        dom_id: '#swagger-ui',
        deepLinking: true,
      });
    };
  </script>
</body>
</html>`;

const server = http.createServer((req, res) => {
  const url = req.url;
  setCorsHeaders(req, res);
  setSecurityHeaders(req, res);

  // Force HTTPS behind the Render/Cloud proxy: a plaintext request is
  // redirected before any logic runs. Local dev has no X-Forwarded-Proto, so
  // nothing changes there.
  if (req.headers['x-forwarded-proto'] === 'http') {
    const host = req.headers.host || 'localhost';
    res.writeHead(301, { Location: `https://${host}${req.url}` });
    return res.end();
  }

  if (req.method === 'OPTIONS') {
    const origin = req.headers.origin || '*';
    res.writeHead(204, {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Allow-Credentials': 'true',
    });
    return res.end();
  }

  if (req.method === 'POST' && url.split('?')[0] === '/api/webhooks/paymongo') {
    return parseRawBodyWithLimit(req, 256 * 1024, (bodyErrorResult, rawBody) => {
      if (bodyErrorResult) return sendJson(res, bodyErrorResult.status || 400, { error: bodyErrorResult.status === 413 ? 'Payload Too Large' : 'Invalid webhook body' });
      const verified = validatePayMongoWebhook(rawBody, req.headers['paymongo-signature']);
      if (!verified.ok) return sendJson(res, verified.status, { error: verified.error });
      if (verified.ignored) return sendJson(res, 200, { received: true, ignored: true });

      const orders = readJSON(orderFile) || [];
      const order = orders.find((row) => String(row.payment_reference || '') === verified.reference);
      if (!order) {
        audit('inquiry.paymongo_webhook_ignored', { eventId: verified.event_id, reference: verified.reference, reason: 'order_not_found' });
        return sendJson(res, 200, { received: true, ignored: true });
      }
      const now = new Date().toISOString();
      const applied = applyVerifiedQrPhPayment(order, verified, now);
      if (!applied.ok) {
        audit('inquiry.paymongo_webhook_ignored', { eventId: verified.event_id, inquiryId: Number(order.id), reason: applied.error });
        return sendJson(res, 200, { received: true, ignored: true });
      }
      if (!applied.changed) return sendJson(res, 200, { received: true, duplicate: true });

      Object.assign(order, {
        payment_records: applied.payment_records,
        amount_paid: applied.amount_paid,
        payment_status: applied.payment_status,
        payment_updated_at: applied.payment_updated_at,
      });
      writeJSON(orderFile, orders);
      audit('inquiry.payment_verified', {
        inquiryId: Number(order.id), payment_status: applied.payment_status,
        amount: verified.amount_minor / 100, provider: 'paymongo',
        eventId: verified.event_id, paymentId: verified.payment_id,
      });
      notifyInquiryStatus(order, 'payment_verified');
      return sendJson(res, 200, { received: true, payment_status: applied.payment_status });
    });
  }

  // ================= HEALTH =================

  // Public liveness AND readiness probe (Render's healthCheckPath and the
  // keep-alive workflow ping this).
  //
  // It used to return 200 unconditionally, which made it a lie the moment the
  // database went away: requests are answered from the in-memory cache, so an
  // instance that could no longer reach Supabase still said "ok" while its
  // writes piled up in a failing queue. The probe now touches the active store
  // (store.probe() in the driver) and answers 503 when it cannot, so Render
  // marks the instance unhealthy and the keep-alive run fails instead of
  // quietly "succeeding" against a broken backend.
  if (req.method === 'GET' && url.split('?')[0] === '/api/health') {
    const mem = process.memoryUsage();
    const body = {
      driver: useSupabase ? 'supabase' : firestoreConfigured() ? 'firestore' : 'json',
      uptime: Math.floor(process.uptime()),
      memoryMB: Math.round(mem.heapUsed / 1048576),
      products: (readJSON(productsFile) || []).length,
      time: new Date().toISOString(),
      cache: cache.stats(),
    };
    const ready = typeof store.probe === 'function' ? store.probe() : Promise.resolve({ ok: true });
    Promise.resolve(ready)
      .then((database) => {
        if (database && database.ok) return sendJson(res, 200, { ok: true, status: 'ok', ...body, database: 'ok' });
        sendJson(res, 503, {
          ...body,
          ok: false,
          status: 'degraded',
          database: 'unreachable',
          error: (database && database.error) || 'the storage driver did not report readiness',
        });
      })
      .catch((err) => sendJson(res, 503, {
        ...body,
        ok: false,
        status: 'degraded',
        database: 'unreachable',
        error: err.message,
      }));
    return;
  }

  // Public build/driver identity — mirrors routes/meta.js on the SQLite
  // backend (same shape; the contract test asserts both stay identical).
  // `redactUrl` lives here as well as there because both handlers carry their
  // own copy of the shape; the contract test compares the keys, so a change in
  // one and not the other fails CI.
  const redactUrl = (block) => ({ ...block, url: null });
  // Public store payment details — mirrors routes/system/meta.js on the SQLite
  // backend. The customer reads these before signing in, at the payment step.
  if (req.method === 'GET' && url.split('?')[0] === '/api/payment-details') {
    return sendJson(res, 200, {
      ok: true,
      ...settings.getPaymentDetails(),
      // Same shape as the SQLite backend: false means QR Ph takes no real
      // money here (no gateway, or a test key), so the checkout must not
      // offer it.
      gateway: { qrph_available: !qrphUnavailableReason() },
    });
  }

  // Nothing sensitive: name, version, deploy commit, storage driver, uptime.
  if (req.method === 'GET' && url.split('?')[0] === '/api/meta') {
    let commit = null;
    const rawCommit = String(process.env.RENDER_GIT_COMMIT || process.env.GIT_COMMIT || '').trim();
    if (/^[0-9a-f]{7,40}$/i.test(rawCommit)) commit = rawCommit.toLowerCase();
    else if (/^sha:[0-9a-f]{7,40}$/i.test(rawCommit)) commit = rawCommit.slice(4).toLowerCase();
    let version = null;
    try {
      version = require('../package.json').version || null;
    } catch {
      version = null;
    }
    return sendJson(res, 200, {
      ok: true,
      name: 'inventrak-backend',
      version,
      commit,
      driver: useSupabase ? 'supabase' : firestoreConfigured() ? 'firestore' : 'json',
      startedAt: process.env.INVENTRAK_STARTED_AT || null,
      // Mirrors routes/meta.js: whether the audit trail is durable, and is there
      // a scheduled backup that lands. Shape only — never the key, and never the
      // project URL, because this surface is public (routes/meta.js explains it).
      audit: redactUrl(require('./audit').remoteStatus()),
      backup: redactUrl(backupRemote.status()),
      // Mirrors routes/meta.js: the margin policy the admin margin panel
      // grades against, so the client never hardcodes a number the server can
      // be told to change.
      costing: { target_margin_percent: targetMarginPercent() },
      // Mirrors routes/meta.js: shipped app versions, read from app.json.
      apps: require('./app-versions'),
      time: new Date().toISOString(),
    });
  }

  // ================= PUBLIC TAG PAGE (camera-friendly) =================
  // GET /t/:code — the URL printed on QR tags so a phone's NATIVE camera app
  // opens a working product page instead of "No usable data found" for a
  // plain-text payload. Read-only, public, no auth surface. Same identifier
  // grammar and 400/404/409 contract as the authenticated QR lookup; the
  // payload itself (INVENTRAK:PROD:<id>) remains the app-scanner contract.
  if (req.method === 'GET' && url.split('?')[0].startsWith('/t/')) {
    const parts = url.split('?')[0].split('/').filter(Boolean); // [t, ...code]
    let code = parts.slice(1).join('/');
    try { code = decodeURIComponent(code); } catch { /* keep the raw value */ }
    // `cost` is business-confidential: strip it from every non-admin product read
    // (the public tag page and the staff QR lookup). Staff are authenticated but
    // deliberately NOT entitled to the margin — locked by security.test.js.
    const products = (readJSON(productsFile) || []).map((p, idx) => stripCost(formatProduct(p, idx)));
    const inv = getInventory();
    const byId = new Map(inv.items.map(i => [Number(i.product && i.product.id), i]));
    const stockLookup = productId => {
      const item = byId.get(Number(productId));
      return item ? { locations: item.locations || {}, total: item.total || 0 } : { locations: {}, total: 0 };
    };
    // The dispatcher is synchronous, so the (async-shaped) lookup runs as a
    // promise chain that renders and sends the HTML when it settles.
    return handleTagPageLookup(req, res, sendJson, { code, products, stockLookup })
      .then((result) => {
        const html = renderTagPageHtml(result);
        // The API's default CSP blocks everything; the tag page needs images
        // + inline styles. Still frame-ancestors 'none' (no embedding).
        res.setHeader('Content-Security-Policy', 'default-src \'self\'; img-src \'self\' https:; style-src \'unsafe-inline\'; frame-ancestors \'none\'');
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.writeHead(result.status);
        res.end(html);
      })
      .catch(() => {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Tag page error');
      });
  }

  // ================= CACHE STATS (management) =================
  // Exposes cache hit rates, entry counts, and top keys for monitoring.
  if (req.method === 'GET' && url.split('?')[0] === '/api/cache/stats') {
    return requireAuth(req, res, MANAGEMENT_TIER, (req, res) => {
      return sendJson(res, 200, cache.stats());
    });
  }

  // ================= AUDIT TRAIL (management) =================
  // Mirrors the SQLite backend's /api/audit-trail (same response shape):
  // structured audit log entries, newest first.
  if (req.method === 'GET' && url.split('?')[0] === '/api/audit-trail') {
    return requireAuth(req, res, MANAGEMENT_TIER, (req, res) => {
      try {
        // Same file audit.js writes to (see audit.js for the default path).
        const auditFile = AUDIT_LOG_FILE;
        const params = new URL(url, 'http://localhost').searchParams;
        const parseLimit = (raw, fallback) => {
          const n = Number.parseInt(raw, 10);
          return Number.isFinite(n) && n > 0 ? Math.min(n, 1000) : fallback;
        };
        const status = (params.get('status') || '').toString();
        const limit = parseLimit(params.get('limit'), 200);
        const offset = parseLimit(params.get('offset'), 0);
        if (!fs.existsSync(auditFile)) {
          return sendJson(res, 200, { data: [], pagination: { total: 0, limit, offset } });
        }
        let logs = fs
          .readFileSync(auditFile, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map(line => {
            try {
              return JSON.parse(line);
            } catch {
              return null;
            }
          })
          .filter(Boolean)
          .reverse();
        // Optional lifecycle filter (?status=...) — same semantics as app.js.
        if (status) {
          const lower = status.toLowerCase();
          logs = logs.filter(
            e =>
              (e.details &&
                typeof e.details === 'object' &&
                e.details.status &&
                String(e.details.status).toLowerCase() === lower) ||
              (e.event || '').toLowerCase() === `order.status.${lower}`,
          );
        }
        const total = logs.length;
        return sendJson(res, 200, { data: logs.slice(offset, offset + limit), pagination: { total, limit, offset } });
      } catch (err) {
        return sendJson(res, 500, { error: 'Failed to load audit trail' });
      }
    });
  }

  // ================= SYSTEM SETTINGS (management tier) =================
  // Owner / Super Admin-only live configuration (Governance → System Settings).
  if (req.method === 'GET' && url.split('?')[0] === '/api/settings') {
    return requireAuth(req, res, MANAGEMENT_TIER, (req, res) => sendJson(res, 200, settings.getSettings()));
  }
  if (req.method === 'PUT' && url.split('?')[0] === '/api/settings') {
    return requireAuth(req, res, MANAGEMENT_TIER, (req, res) => {
      // Two optional QR data URLs, each allowed up to 400,000 characters by the
      // validator, cannot fit the 100 KB default body limit. Without the wider
      // limit here, saving a real QR image answered 413 and silently kept the
      // old settings.
      return parseBodyWithLimit(req, 1024 * 1024, (err, obj) => {
        if (err) return bodyError(res, err);
        const result = settings.updateSettings(obj);
        if (!result.ok) {
          return sendJson(res, 400, { error: 'Validation failed', details: result.errors });
        }
        audit('system.settings.updated', {
          userId: req.user.id,
          username: req.user.username,
          keys: Object.keys(obj || {}),
        });
        return sendJson(res, 200, { ok: true, settings: result.settings, message: 'Settings saved' });
      });
    });
  }

  // ================= INTEGRITY =================

  if (req.method === 'GET' && url.split('?')[0] === '/api/health/integrity') {
    return requireAuth(req, res, MANAGEMENT_TIER, (req, res) => {
      const errors = [];
      const inv = getInventory();
      const products = readJSON(productsFile) || [];
      inv.items.forEach(item => {
        const sum = Object.values(item.locations).reduce((a, b) => a + b, 0);
        if (Math.abs(sum - item.total) > 1e-6) {
          errors.push(`locations sum != total for product ${item.product.id}`);
        }
        Object.entries(item.locations).forEach(([loc, q]) => {
          if (q < 0) errors.push(`negative stock: product ${item.product.id}, ${loc} = ${q}`);
        });
      });
      const movements = readJSON(movementsFile) || [];
      movements.forEach(m => {
        const p = products[m.product_id - 1];
        if (!p || !isProductActive(p)) {
          errors.push(`movement references inactive/missing product ${m.product_id}`);
        }
      });
      return sendJson(res, 200, {
        ok: errors.length === 0,
        errors,
        checkedAt: new Date().toISOString(),
      });
    });
  }

  // ================= API DOCS =================

  if (req.method === 'GET' && url.split('?')[0] === '/api/openapi.json') {
    const spec = readOpenapi() || { error: 'openapi.json not found' };
    return sendJson(res, 200, spec);
  }

  if (req.method === 'GET' && url.split('?')[0] === '/api/docs') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    return res.end(swaggerUiHtml);
  }

  // ================= AUTH =================

  if (req.method === 'POST' && url.split('?')[0] === '/api/auth/login') {
    return parseBody(req, (err, obj) => {
      if (err) return bodyError(res, err);
      // Bot honeypot: real clients never send `website`; bots that fill every
      // field trip this and get rejected before any credential work.
      if (obj.website) {
        return sendJson(res, 400, { error: 'Validation failed', details: ['Unexpected field: website'] });
      }
      if (obj.portal && !['admin', 'staff', 'customer'].includes(obj.portal)) {
        return sendJson(res, 400, { error: 'Validation failed', details: ['portal must be admin, staff, or customer'] });
      }
      const portal = obj.portal || 'customer';
      if (!obj.username || !obj.password) {
        return sendJson(res, 400, { error: 'Validation failed', details: ['username and password are required'] });
      }
      const sourceIp = req.socket?.remoteAddress || '';
      // Locked out? Reject before doing any credential work (parity with the
      // SQLite backend, which checks after its field-validation middleware).
      const lock = loginLockout.check(obj.username, sourceIp);
      if (lock.locked) {
        audit('auth.lockout', { username: obj.username, ip: sourceIp, retryAfterMs: lock.retryAfterMs });
        return sendJson(res, 429, {
          error: 'Too many failed login attempts. Try again later.',
          retryAfterSeconds: Math.ceil(lock.retryAfterMs / 1000),
        });
      }
      const user = users.find(u => u.username === obj.username);
      if (!user) {
        // Equalize response time with the bcrypt path (username enumeration).
        consumeComparisonTime(obj.password);
        // Failed attempts count toward the lockout even for unknown usernames
        // (no username oracle).
        loginLockout.recordFailure(obj.username, sourceIp);
        audit('auth.login.failed', { username: obj.username, ip: sourceIp });
        return sendJson(res, 401, { error: 'Invalid username or password' });
      }
      const verified = verifyPassword(obj.password, user.password);
      if (!verified.ok) {
        loginLockout.recordFailure(obj.username, sourceIp);
        audit('auth.login.failed', { username: obj.username, ip: sourceIp });
        return sendJson(res, 401, { error: 'Invalid username or password' });
      }
      // Successful login clears the failure counter.
      loginLockout.recordSuccess(obj.username, sourceIp);
      // Legacy plaintext row: upgrade in place so storage is never left with
      // a plaintext password after a successful login (persisted to the cloud
      // in Firestore mode).
      if (verified.needsRehash) {
        user.password = hashPassword(obj.password);
        if (useFirestore || useSupabase) writeJSON('@users', users);
      }
      // Seeded demo credentials can be switched off in production (OWASP: no
      // default/test accounts in a live system). Rejected with the generic
      // error so the response doesn't reveal the account exists.
      if (isDemoBlocked(user.username)) {
        loginLockout.recordFailure(obj.username, sourceIp);
        audit('auth.demo_account_blocked', { username: obj.username, ip: sourceIp });
        return sendJson(res, 401, { error: 'Invalid username or password' });
      }
      // Portal gate: Inventory Staff is a MOBILE role (see roles.js). The web
      // admin is desktop-only, so a staff login FROM THE WEB PORTAL is
      // refused with a specific code the portal turns into "use the mobile
      // app". The portal flag is sent by the web admin and customer app, so a
      // staff account cannot accidentally enter either surface. Runs before
      // MFA so staff-with-MFA gets a portal error, not a challenge.
      if (portal === 'admin' && !canAccessAdminPortal(user.role)) {
        audit('auth.login.portal_denied', { userId: user.id, username: user.username, ip: sourceIp });
        return sendJson(res, 403, {
          error:
            'Inventory Staff accounts are mobile-only. Use Sylver\'s Staff app to scan QR tags and submit counts.',
          code: 'portal_mobile_only',
        });
      }
      // Staff-app gate (mirror of the one above): the dedicated staff app is
      // EXCLUSIVELY for Inventory Staff. Admin-tier accounts are refused —
      // they work in the web admin — so a shared shift device can never end
      // up holding an owner/admin session with far broader reach.
      if (portal === 'staff' && !canAccessStaffPortal(user.role)) {
        audit('auth.login.staff_portal_denied', { userId: user.id, username: user.username, ip: sourceIp });
        return sendJson(res, 403, {
          error: 'The staff app is exclusively for Inventory Staff. Admins and owners use the web admin dashboard.',
          code: 'staff_app_exclusive',
        });
      }
      if (portal === 'customer' && !canAccessCustomerPortal(user.role)) {
        audit('auth.login.customer_portal_denied', { userId: user.id, username: user.username, ip: sourceIp });
        return sendJson(res, 403, {
          error: 'Inventory Staff accounts use Sylver\'s Staff app to scan and count stock.',
          code: 'customer_app_exclusive',
        });
      }
      // Admin MFA: when the administrator has enrolled, the password alone
      // yields only a short-lived challenge token, never a session.
      if (ADMIN_TIER.includes(user.role) && user.mfa_enabled) {
        audit('auth.login.mfa_required', { userId: user.id, username: user.username });
        return sendJson(res, 200, {
          mfa_required: true,
          mfaToken: signToken(user.id, { scope: 'mfa', ttlMs: MFA_TOKEN_TTL_MS }),
        });
      }
      audit('auth.login.success', { userId: user.id, username: user.username, ip: sourceIp });
      return sendJson(res, 200, {
        token: signToken(user.id),
        user: {
          id: user.id,
          username: user.username,
          role: user.role,
          email: user.email,
          email_verified: user.email_verified !== false,
        },
      });
    });
  }

  if (req.method === 'POST' && url.split('?')[0] === '/api/auth/google') {
    return parseBody(req, async(err, obj) => {
      if (err) return bodyError(res, err);
      if (!obj.idToken) {
        return sendJson(res, 400, { error: 'Validation failed', details: ['idToken is required'] });
      }
      const portal = obj.portal || 'customer';
      if (portal !== 'customer') {
        return sendJson(res, 400, { error: 'Validation failed', details: ['portal must be customer'] });
      }
      if (!googleAuthConfigured()) {
        return sendJson(res, 501, {
          error: 'Google sign-in is not configured',
          details: ['Set GOOGLE_CLIENT_IDS (comma-separated OAuth client IDs) on this server'],
        });
      }
      const result = await verifyGoogleIdToken(obj.idToken);
      if (!result.ok) {
        return sendJson(res, 401, { error: 'Invalid Google token' });
      }
      const { sub, email } = result.payload;
      if (!email) {
        return sendJson(res, 401, { error: 'Invalid Google token' });
      }
      const lowerEmail = email.toLowerCase();
      // Find by email (case-insensitive); link google_sub to an existing
      // password account so Google sign-in is the SAME identity, not a dup.
      let user = users.find(u => String(u.email || '').toLowerCase() === lowerEmail);
      if (user && !canAccessCustomerPortal(user.role)) {
        audit('auth.login.customer_portal_denied', { userId: user.id, username: user.username });
        return sendJson(res, 403, {
          error: 'Inventory Staff accounts use Sylver\'s Staff app to scan and count stock.',
          code: 'customer_app_exclusive',
        });
      }
      if (!user) {
        // New OAuth account: deduped username from Google's verified profile
        // name (e.g. "Jerico Cunanan" not the email prefix), random password
        // (Google owns the identity), email pre-verified.
        const base = googleUsername(result.payload.name, email);
        let username = base;
        let n = 1;
        while (users.some(u => u.username === username)) username = `${base}${n++}`;
        user = {
          id: nextUserId++,
          username,
          password: hashPassword(crypto.randomBytes(24).toString('hex')),
          role: 'customer',
          email: lowerEmail,
          phone: null,
          email_verified: true,
          google_sub: sub,
          created_at: new Date().toISOString(),
        };
        users.push(user);
        if (useFirestore || useSupabase) writeJSON('@users', users);
      } else if (!user.google_sub) {
        user.google_sub = sub;
        if (useFirestore || useSupabase) writeJSON('@users', users);
      }
      // Admin MFA applies to Google sign-in too: an admin who enrolled MFA
      // must complete the second factor regardless of the first factor.
      if (ADMIN_TIER.includes(user.role) && user.mfa_enabled) {
        audit('auth.login.mfa_required', { userId: user.id, username: user.username });
        return sendJson(res, 200, {
          mfa_required: true,
          mfaToken: signToken(user.id, { scope: 'mfa', ttlMs: MFA_TOKEN_TTL_MS }),
        });
      }
      audit('auth.login.success', { userId: user.id, username: user.username });
      return sendJson(res, 200, {
        token: signToken(user.id),
        user: {
          id: user.id,
          username: user.username,
          role: user.role,
          email: user.email,
          email_verified: user.email_verified !== false,
        },
      });
    });
  }

  // ================= MFA + SESSION (admin) =================

  // Second factor: exchange the short-lived MFA challenge for a real session.
  if (req.method === 'POST' && url.split('?')[0] === '/api/auth/mfa/verify') {
    return parseBody(req, (err, obj) => {
      if (err) return bodyError(res, err);
      if (!obj.mfaToken || !obj.code) {
        return sendJson(res, 400, { error: 'Validation failed', details: ['mfaToken and code are required'] });
      }
      // A 6-digit code is a small space — wrong guesses are throttled per IP
      // (same lockout module the login path uses).
      const sourceIp = req.socket?.remoteAddress || '';
      const lock = loginLockout.check('mfa', sourceIp);
      if (lock.locked) {
        return sendJson(res, 429, {
          error: 'Too many verification attempts. Try again later.',
          retryAfterSeconds: Math.ceil(lock.retryAfterMs / 1000),
        });
      }
      const result = verifyToken(obj.mfaToken);
      if (!result || result.scope !== 'mfa') {
        return sendJson(res, 401, { error: 'Invalid or expired MFA session' });
      }
      const user = result.user;
      if (!ADMIN_TIER.includes(user.role) || !user.mfa_secret) {
        return sendJson(res, 401, { error: 'Invalid or expired MFA session' });
      }
      // Second factor = TOTP code OR one of the single-use recovery codes
      // (backup for a lost authenticator app). Recovery codes are hashed at
      // rest and consumed on use.
      let usedRecovery = false;
      let codeOk = verifyTOTP(user.mfa_secret, obj.code);
      if (!codeOk && matchRecoveryCode(user.mfa_recovery, obj.code, hashCode)) {
        codeOk = true;
        usedRecovery = true;
        const norm = normalizeRecoveryCode(obj.code);
        const usedHash = hashCode(norm);
        user.mfa_recovery = (user.mfa_recovery || []).filter(h => h !== usedHash);
        if (useFirestore || useSupabase) writeJSON('@users', users);
      }
      if (!codeOk) {
        loginLockout.recordFailure('mfa', sourceIp);
        audit('auth.mfa.failed', { userId: user.id, username: user.username, ip: sourceIp });
        return sendJson(res, 401, { error: 'Invalid verification code' });
      }
      loginLockout.recordSuccess('mfa', sourceIp);
      audit(usedRecovery ? 'auth.mfa.recovery_used' : 'auth.mfa.verified', {
        userId: user.id,
        username: user.username,
      });
      return sendJson(res, 200, {
        token: signToken(user.id),
        user: {
          id: user.id,
          username: user.username,
          role: user.role,
          email: user.email,
          email_verified: user.email_verified !== false,
        },
      });
    });
  }

  // Admin-only: generate a fresh TOTP secret (not enabled until confirmed).
  if (req.method === 'POST' && url.split('?')[0] === '/api/auth/mfa/setup') {
    return requireAuth(req, res, true, (req, res) => {
      if (req.user.mfa_enabled) {
        return sendJson(res, 409, { error: 'MFA is already enabled' });
      }
      const secret = generateSecret();
      req.user.mfa_secret = secret;
      if (useFirestore || useSupabase) writeJSON('@users', users);
      audit('auth.mfa.setup', { userId: req.user.id, username: req.user.username });
      return sendJson(res, 200, { secret, otpauth_url: otpauthUrl(secret, req.user.username) });
    });
  }

  // Admin-only: prove possession of the secret by entering a live code, then
  // MFA is enabled for every future login.
  if (req.method === 'POST' && url.split('?')[0] === '/api/auth/mfa/confirm') {
    return requireAuth(req, res, true, (req, res) =>
      parseBody(req, (err, obj) => {
        if (err) return bodyError(res, err);
        if (!obj.code) {
          return sendJson(res, 400, { error: 'Validation failed', details: ['code is required'] });
        }
        if (!req.user.mfa_secret) {
          return sendJson(res, 409, { error: 'Start MFA setup first' });
        }
        if (!verifyTOTP(req.user.mfa_secret, obj.code)) {
          return sendJson(res, 401, { error: 'Invalid verification code' });
        }
        // Issue one-time recovery codes at enrollment: plaintext returned EXACTLY
        // once, only hashes stored at rest.
        const recoveryCodes = generateRecoveryCodes(10);
        req.user.mfa_enabled = true;
        // Hash the NORMALIZED form (no dashes) — the verify path normalizes user
        // input before hashing, so storage must match or codes never match.
        req.user.mfa_recovery = recoveryCodes.map(c => hashCode(normalizeRecoveryCode(c)));
        if (useFirestore || useSupabase) writeJSON('@users', users);
        audit('auth.mfa.enabled', { userId: req.user.id, username: req.user.username });
        return sendJson(res, 200, {
          ok: true,
          message: 'MFA enabled',
          recovery_codes: recoveryCodes,
        });
      }),
    );
  }

  // Admin-only: regenerate the one-time recovery codes (invalidates the old
  // set). Requires MFA already enabled; plaintext returned exactly once.
  if (req.method === 'POST' && url.split('?')[0] === '/api/auth/mfa/recovery-codes') {
    return requireAuth(req, res, true, (req, res) => {
      if (!req.user.mfa_enabled || !req.user.mfa_secret) {
        return sendJson(res, 409, { error: 'MFA is not enabled' });
      }
      const recoveryCodes = generateRecoveryCodes(10);
      req.user.mfa_recovery = recoveryCodes.map(c => hashCode(normalizeRecoveryCode(c)));
      if (useFirestore || useSupabase) writeJSON('@users', users);
      audit('auth.mfa.recovery_regenerated', { userId: req.user.id, username: req.user.username });
      return sendJson(res, 200, { recovery_codes: recoveryCodes });
    });
  }

  // Admin-only: disable MFA — requires the current authenticator code.
  if (req.method === 'POST' && url.split('?')[0] === '/api/auth/mfa/disable') {
    return requireAuth(req, res, true, (req, res) =>
      parseBody(req, (err, obj) => {
        if (err) return bodyError(res, err);
        if (!obj.code) {
          return sendJson(res, 400, { error: 'Validation failed', details: ['code is required'] });
        }
        if (!req.user.mfa_enabled || !req.user.mfa_secret) {
          return sendJson(res, 409, { error: 'MFA is not enabled' });
        }
        if (!verifyTOTP(req.user.mfa_secret, obj.code)) {
          return sendJson(res, 401, { error: 'Invalid verification code' });
        }
        req.user.mfa_enabled = false;
        req.user.mfa_secret = null;
        req.user.mfa_recovery = [];
        if (useFirestore || useSupabase) writeJSON('@users', users);
        audit('auth.mfa.disabled', { userId: req.user.id, username: req.user.username });
        return sendJson(res, 200, { ok: true, message: 'MFA disabled' });
      }),
    );
  }

  // Logout destroys the session server-side: the presented token's jti goes
  // onto the revocation list, so a stolen/replayed token can't be reused.
  if (req.method === 'POST' && url.split('?')[0] === '/api/auth/logout') {
    return requireAuth(req, res, false, (req, res) => {
      if (req.tokenJti) {
        revokedTokens.set(req.tokenJti, Date.now() + TOKEN_TTL_MS);
        persistRevokedTokens();
      }
      audit('auth.logout', { userId: req.user.id, username: req.user.username });
      return sendJson(res, 200, { ok: true });
    });
  }

  if (req.method === 'POST' && url.split('?')[0] === '/api/auth/register') {
    return parseBody(req, async(err, obj) => {
      if (err) return bodyError(res, err);
      // Bot honeypot: real clients never send `website`; bots that fill every
      // form field trip this and get rejected before any account work.
      if (obj.website) {
        return sendJson(res, 400, { error: 'Validation failed', details: ['Unexpected field: website'] });
      }
      if (!obj.username || !obj.password || !obj.email || !obj.phone) {
        return sendJson(res, 400, {
          error: 'Validation failed',
          details: ['username, password, email and phone are required'],
        });
      }
      // Mirror the SQLite backend's register validation: maxLength on
      // password/email/username (SQLite rejects >100-char passwords, so must
      // this server), then the shared strong-password policy. Note: for a
      // request that fails BOTH maxLength and the password policy, SQLite
      // reports maxLength first (validate() runs before the handler) while
      // this server reports the password error first — both are 400 with a
      // details array, so shape parity holds; the messages differ. Accepted.
      if (String(obj.password).length > 100) {
        return sendJson(res, 400, { error: 'Validation failed', details: ['password must be at most 100 characters'] });
      }
      if (String(obj.email).length > 100) {
        return sendJson(res, 400, { error: 'Validation failed', details: ['email must be at most 100 characters'] });
      }
      if (String(obj.username).length > 50) {
        return sendJson(res, 400, { error: 'Validation failed', details: ['username must be at most 50 characters'] });
      }
      if (String(obj.phone).length > 20 || !/^(\+63|63|0)?9\d{9}$/.test(String(obj.phone).trim())) {
        return sendJson(res, 400, {
          error: 'Validation failed',
          details: ['phone must be a valid PH mobile number (e.g. 09171234567 or +639171234567)'],
        });
      }
      const pwError = passwordError(obj.password);
      if (pwError) {
        return sendJson(res, 400, { error: 'Validation failed', details: [pwError] });
      }
      // Sanitize user input to prevent XSS in stored data
      const cleanUsername = sanitizeObject(obj.username);
      const cleanEmail = sanitizeObject(obj.email);
      // Reject if sanitization stripped everything (e.g. pure HTML tags)
      if (!cleanUsername || cleanUsername.length === 0) {
        return sendJson(res, 400, { error: 'Validation failed', details: ['username must contain valid characters'] });
      }
      if (!cleanEmail || cleanEmail.length === 0) {
        return sendJson(res, 400, { error: 'Validation failed', details: ['email must contain valid characters'] });
      }
      if (users.some(u => u.username === cleanUsername))
        return sendJson(res, 409, { error: 'Username already exists' });
      const user = {
        id: nextUserId++,
        username: cleanUsername,
        password: hashPassword(obj.password),
        role: 'customer',
        email: cleanEmail,
        phone: obj.phone,
        email_verified: false,
        created_at: new Date().toISOString(),
      };
      users.push(user);
      if (useFirestore || useSupabase) writeJSON('@users', users);
      audit('auth.register', { userId: user.id, username: obj.username });
      const code = generateCode();
      verificationCodes.set(hashCode(code), {
        user_id: user.id,
        expires_at: new Date(Date.now() + VERIFICATION_CODE_TTL_MS).toISOString(),
      });
      persistVerificationCodes();
      // Await so the response can tell the app whether the code actually went
      // out (email always, SMS when a phone was provided).
      const delivery = await notifyVerificationCode({
        email: obj.email,
        username: obj.username,
        code,
        phone: obj.phone,
        ttlMinutes: Math.max(1, Math.round(VERIFICATION_CODE_TTL_MS / 60000)),
      });
      return sendJson(res, 200, {
        token: signToken(user.id),
        user: { id: user.id, username: user.username, role: user.role, email: user.email, email_verified: false },
        notify: {
          email: !!(delivery && delivery[0] && delivery[0].sent),
          sms: !!(delivery && delivery[1] && delivery[1].sent),
        },
      });
    });
  }

  if (req.method === 'POST' && url.split('?')[0] === '/api/auth/verify-email') {
    return parseBody(req, (err, obj) => {
      if (err) return bodyError(res, err);
      if (!obj.code) {
        return sendJson(res, 400, { error: 'Validation failed', details: ['code is required'] });
      }
      if (String(obj.code).length > 10) {
        return sendJson(res, 400, { error: 'Validation failed', details: ['code must be at most 10 characters'] });
      }
      // Brute-force protection: a 6-digit code has only 1M combinations, so
      // wrong guesses are throttled per IP (parity with the SQLite backend).
      const sourceIp = req.socket?.remoteAddress || '';
      const lock = loginLockout.check('verify-email', sourceIp);
      if (lock.locked) {
        return sendJson(res, 429, {
          error: 'Too many verification attempts. Try again later.',
          retryAfterSeconds: Math.ceil(lock.retryAfterMs / 1000),
        });
      }
      const token = verificationCodes.get(hashCode(obj.code));
      if (!token || new Date(token.expires_at).getTime() < Date.now()) {
        loginLockout.recordFailure('verify-email', sourceIp);
        return sendJson(res, 401, { error: 'Invalid or expired verification code' });
      }
      // Single-use: consume the code BEFORE flipping the flag.
      verificationCodes.delete(hashCode(obj.code));
      const user = users.find(u => u.id === token.user_id);
      if (!user) {
        persistVerificationCodes();
        return sendJson(res, 401, { error: 'Invalid or expired verification code' });
      }
      user.email_verified = true;
      persistVerificationCodes();
      if (useFirestore || useSupabase) writeJSON('@users', users);
      audit('auth.email_verified', { userId: user.id, username: user.username });
      // Now that the address is proven, the welcome lands (fire-and-forget).
      notifyWelcome(user.email, user.username);
      loginLockout.recordSuccess('verify-email', sourceIp);
      return sendJson(res, 200, { ok: true, message: 'Email verified' });
    });
  }

  if (req.method === 'POST' && url.split('?')[0] === '/api/auth/resend-verification') {
    return parseBody(req, async(err, obj) => {
      if (err) return bodyError(res, err);
      if (!obj.email) {
        return sendJson(res, 400, { error: 'Validation failed', details: ['email is required'] });
      }
      if (String(obj.email).length > 100) {
        return sendJson(res, 400, { error: 'Validation failed', details: ['email must be at most 100 characters'] });
      }
      // Per-IP quota (identical for every email, so no enumeration oracle).
      const sourceIp = req.socket?.remoteAddress || '';
      const lock = loginLockout.check('resend-verification', sourceIp);
      if (lock.locked) {
        return sendJson(res, 429, {
          error: 'Too many verification requests. Try again later.',
          retryAfterSeconds: Math.ceil(lock.retryAfterMs / 1000),
        });
      }
      loginLockout.recordFailure('resend-verification', sourceIp);
      // Only UNVERIFIED accounts get a new code (still 200 either way).
      const user = users.find(
        u => u.email && u.email.toLowerCase() === String(obj.email).toLowerCase() && u.email_verified === false,
      );
      let notifyDelivery = null;
      if (user) {
        const code = generateCode();
        const now = Date.now();
        for (const [h, t] of [...verificationCodes]) {
          if (t.user_id === user.id || new Date(t.expires_at).getTime() < now) verificationCodes.delete(h);
        }
        verificationCodes.set(hashCode(code), {
          user_id: user.id,
          expires_at: new Date(now + VERIFICATION_CODE_TTL_MS).toISOString(),
        });
        persistVerificationCodes();
        const delivery = await notifyVerificationCode({
          email: user.email,
          username: user.username,
          code,
          phone: user.phone,
          ttlMinutes: Math.max(1, Math.round(VERIFICATION_CODE_TTL_MS / 60000)),
        });
        // Delivery status only when a code was actually generated (the
        // response never reveals whether the email has an account).
        notifyDelivery = {
          email: !!(delivery && delivery[0] && delivery[0].sent),
          sms: !!(delivery && delivery[1] && delivery[1].sent),
        };
      }
      return sendJson(res, 200, {
        ok: true,
        message: 'If an unverified account exists for that email, a new code has been sent.',
        ...(notifyDelivery ? { notify: notifyDelivery } : {}),
      });
    });
  }

  if (req.method === 'POST' && url.split('?')[0] === '/api/auth/forgot-password') {
    return parseBody(req, (err, obj) => {
      if (err) return bodyError(res, err);
      if (!obj.email) {
        return sendJson(res, 400, { error: 'Validation failed', details: ['email is required'] });
      }
      // Mirror the SQLite validate(): maxLength on email before anything else.
      if (String(obj.email).length > 100) {
        return sendJson(res, 400, { error: 'Validation failed', details: ['email must be at most 100 characters'] });
      }
      // Per-IP quota so a victim's inbox can't be flooded with reset emails
      // (keyed on a reserved account name; identical for every email, so it
      // cannot act as an enumeration oracle). Parity with the SQLite backend.
      const sourceIp = req.socket?.remoteAddress || '';
      const lock = loginLockout.check('forgot-password', sourceIp);
      if (lock.locked) {
        return sendJson(res, 429, {
          error: 'Too many reset requests. Try again later.',
          retryAfterSeconds: Math.ceil(lock.retryAfterMs / 1000),
        });
      }
      // Every request consumes quota (the action IS sending an email).
      loginLockout.recordFailure('forgot-password', sourceIp);
      const user = users.find(u => u.email && u.email.toLowerCase() === String(obj.email).toLowerCase());
      if (user) {
        const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
        const codeHash = hashCode(code);
        const now = Date.now();
        const expiresAt = new Date(now + RESET_CODE_TTL_MS).toISOString();
        // Prune this user's previous codes and anything already expired, then
        // store the new code (hash at rest, single-use).
        for (const [h, t] of [...resetTokens]) {
          if (t.user_id === user.id || new Date(t.expires_at).getTime() < now) resetTokens.delete(h);
        }
        resetTokens.set(codeHash, { user_id: user.id, expires_at: expiresAt });
        persistResetTokens();
        notifyPasswordReset(user.email, user.username, code, Math.max(1, Math.round(RESET_CODE_TTL_MS / 60000)));
      }
      // Always 200 — never reveal whether the email belongs to an account
      // (no user-enumeration oracle, same as the SQLite backend).
      return sendJson(res, 200, {
        ok: true,
        message: 'If an account exists for that email, a reset code has been sent.',
      });
    });
  }

  if (req.method === 'POST' && url.split('?')[0] === '/api/auth/reset-password') {
    return parseBody(req, (err, obj) => {
      if (err) return bodyError(res, err);
      if (!obj.code || !obj.password) {
        return sendJson(res, 400, { error: 'Validation failed', details: ['code and password are required'] });
      }
      // Mirror the SQLite validate(): maxLength on password before the policy.
      if (String(obj.password).length > 100) {
        return sendJson(res, 400, { error: 'Validation failed', details: ['password must be at most 100 characters'] });
      }
      const pwError = passwordError(obj.password);
      if (pwError) {
        return sendJson(res, 400, { error: 'Validation failed', details: [pwError] });
      }
      // A 6-digit code has only 1M combinations, so wrong guesses must be
      // throttled per IP (parity with the SQLite backend) — otherwise anyone
      // could brute-force a victim's code inside its TTL window. Keyed on a
      // reserved account name so an attacker cannot tell WHOSE code they are
      // guessing.
      const sourceIp = req.socket?.remoteAddress || '';
      const lock = loginLockout.check('reset-password', sourceIp);
      if (lock.locked) {
        return sendJson(res, 429, {
          error: 'Too many reset attempts. Try again later.',
          retryAfterSeconds: Math.ceil(lock.retryAfterMs / 1000),
        });
      }
      const codeHash = hashCode(obj.code);
      const token = resetTokens.get(codeHash);
      if (!token || new Date(token.expires_at).getTime() < Date.now()) {
        loginLockout.recordFailure('reset-password', sourceIp);
        return sendJson(res, 401, { error: 'Invalid or expired reset code' });
      }
      // Single-use: consume the code BEFORE applying the new hash, so a
      // replayed request can never reset the password twice.
      resetTokens.delete(codeHash);
      const user = users.find(u => u.id === token.user_id);
      if (!user) {
        persistResetTokens();
        return sendJson(res, 401, { error: 'Invalid or expired reset code' });
      }
      user.password = hashPassword(obj.password);
      persistResetTokens();
      if (useFirestore || useSupabase) writeJSON('@users', users);
      // A successful reset proves account ownership: clear the per-IP reset
      // quota and lift any login lockout on the account.
      loginLockout.recordSuccess('reset-password', sourceIp);
      loginLockout.clearAccount(user.username);
      return sendJson(res, 200, { ok: true, message: 'Password updated' });
    });
  }

  // ---- Google OAuth relay (server-side code exchange) — parity with the
  // SQLite backend's /api/auth/google/start + /api/auth/google/callback.
  if (req.method === 'GET' && url.split('?')[0] === '/api/auth/google/start') {
    const params = new URL(url, 'http://localhost').searchParams;
    const returnUrl = String(params.get('returnUrl') || '');
    const portal = params.get('portal') ? String(params.get('portal')) : 'customer';
    if (portal !== 'customer') {
      return sendJson(res, 400, { error: 'Validation failed', details: ['portal must be customer'] });
    }
    if (!isAllowedReturnUrl(returnUrl)) {
      return sendJson(res, 400, {
        error: 'Validation failed',
        details: ['returnUrl must be an app deep link (exp:// or the app scheme)'],
      });
    }
    if (!relayConfigured()) {
      return sendJson(res, 501, {
        error: 'Google sign-in is not configured',
        details: ['Set GOOGLE_CLIENT_IDS and GOOGLE_CLIENT_SECRET on this server'],
      });
    }
    const state = createRelayState(returnUrl, Date.now(), portal);
    res.writeHead(302, {
      Location: buildGoogleAuthUrl({ clientId: webClientId(), redirectUri: relayCallbackUrl(req), state }),
    });
    return res.end();
  }

  if (req.method === 'GET' && url.split('?')[0] === '/api/auth/google/callback') {
    return (async() => {
      const params = new URL(url, 'http://localhost').searchParams;
      const consumed = consumeRelayState(params.get('state'));
      if (!consumed.ok) {
        return sendJson(res, 400, {
          error: 'Invalid Google sign-in state',
          details: ['state missing, expired, or already used'],
        });
      }
      const { returnUrl } = consumed;
      // Hash-form redirect: a cached browser bundle may have sent a real path
      // (https://host/google-auth) which a static host 404s; moving the path
      // into the fragment makes the return always load index.html.
      const webReturn = hashifyWebReturnUrl(returnUrl);
      if (params.get('error')) {
        res.writeHead(302, { Location: `${webReturn}?error=${encodeURIComponent(params.get('error'))}` });
        return res.end();
      }
      const code = String(params.get('code') || '');
      if (!code) {
        return sendJson(res, 400, { error: 'Validation failed', details: ['code is required'] });
      }
      const exchanged = await exchangeCodeForTokens(code, {
        clientId: webClientId(),
        clientSecret: process.env.GOOGLE_CLIENT_SECRET,
        redirectUri: relayCallbackUrl(req),
      });
      if (!exchanged.ok) {
        return sendJson(res, 502, {
          error: 'Google token exchange failed',
          details: [exchanged.reason, exchanged.detail].filter(Boolean),
        });
      }
      const result = await verifyGoogleIdToken(exchanged.tokens.id_token);
      if (!result.ok || !result.payload.email) {
        return sendJson(res, 401, { error: 'Invalid Google token' });
      }
      const { sub, email } = result.payload;
      const lowerEmail = email.toLowerCase();
      let user = users.find(u => String(u.email || '').toLowerCase() === lowerEmail);
      if (user && !canAccessCustomerPortal(user.role)) {
        audit('auth.login.customer_portal_denied', { userId: user.id, username: user.username });
        res.writeHead(302, { Location: `${webReturn}?error=customer_app_exclusive` });
        return res.end();
      }
      if (!user) {
        const base = googleUsername(result.payload.name, email);
        let username = base;
        let n = 1;
        while (users.some(u => u.username === username)) username = `${base}${n++}`;
        user = {
          id: nextUserId++,
          username,
          password: hashPassword(crypto.randomBytes(24).toString('hex')),
          role: 'customer',
          email: lowerEmail,
          phone: null,
          email_verified: true,
          google_sub: sub,
          created_at: new Date().toISOString(),
        };
        users.push(user);
        if (useFirestore || useSupabase) writeJSON('@users', users);
      } else if (!user.google_sub) {
        user.google_sub = sub;
        if (useFirestore || useSupabase) writeJSON('@users', users);
      }
      const token = signToken(user.id);
      const q = new URLSearchParams({
        token,
        username: user.username,
        role: user.role,
        email: user.email,
        email_verified: user.email_verified !== false ? '1' : '0',
      });
      res.writeHead(302, { Location: `${webReturn}?${q.toString()}` });
      return res.end();
    })().catch(e => {
      return sendJson(res, 500, { error: 'Google sign-in failed', details: [String(e.message || e)] });
    });
  }

  if (req.method === 'GET' && url.split('?')[0] === '/api/auth/me') {
    return requireAuth(req, res, false, (req, res) => {
      return sendJson(res, 200, {
        id: req.user.id,
        username: req.user.username,
        role: req.user.role,
        email: req.user.email,
        email_verified: req.user.email_verified !== false,
        phone: req.user.phone === undefined || req.user.phone === '' ? null : req.user.phone,
        created_at: req.user.created_at,
      });
    });
  }

  // ================= SAVED ADDRESSES =================
  // One list per account, read and written whole. The npm-free users live in
  // the '@users' dataset, so no schema change is needed on any driver.
  const persistAddresses = () => {
    if (useFirestore || useSupabase) writeJSON('@users', users);
  };

  if (req.method === 'GET' && url.split('?')[0] === '/api/addresses') {
    return requireAuth(req, res, false, (req, res) =>
      sendJson(res, 200, { addresses: parseAddresses(req.user.addresses) }),
    );
  }

  if (req.method === 'POST' && url.split('?')[0] === '/api/addresses') {
    return requireAuth(req, res, false, (req, res) =>
      parseBody(req, (err, obj) => {
        if (err) return bodyError(res, err);
        const result = addAddress(req.user.addresses, obj || {});
        if (!result.ok) return sendJson(res, 400, { error: result.error, details: result.details });
        req.user.addresses = result.list;
        persistAddresses();
        audit('account.address_added', { userId: req.user.id, username: req.user.username, addressId: result.address.id });
        return sendJson(res, 201, { address: result.address, addresses: result.list });
      }),
    );
  }

  if ((req.method === 'PUT' || req.method === 'DELETE') && /^\/api\/addresses\/\d+$/.test(url.split('?')[0])) {
    const addressId = Number(url.split('?')[0].split('/').pop());
    return requireAuth(req, res, false, (req, res) => {
      if (req.method === 'DELETE') {
        const result = removeAddress(req.user.addresses, addressId);
        if (!result.ok) return sendJson(res, result.status || 400, { error: result.error });
        req.user.addresses = result.list;
        persistAddresses();
        audit('account.address_deleted', { userId: req.user.id, username: req.user.username, addressId });
        return sendJson(res, 200, { ok: true, addresses: result.list });
      }
      return parseBody(req, (err, obj) => {
        if (err) return bodyError(res, err);
        const result = updateAddress(req.user.addresses, addressId, obj || {});
        if (!result.ok) return sendJson(res, result.status || 400, { error: result.error, details: result.details });
        req.user.addresses = result.list;
        persistAddresses();
        audit('account.address_updated', { userId: req.user.id, username: req.user.username, addressId });
        return sendJson(res, 200, { address: result.address, addresses: result.list });
      });
    });
  }

  // ================= PRODUCTS =================

  if (req.method === 'GET' && url.split('?')[0] === '/api/products/categories') {
    const cats =
      cache.get('categories:all') ||
      (() => {
        const products = readJSON(productsFile) || [];
        const c = [
          ...new Set(
            products
              .filter(isProductActive)
              .map(p => p['Category'] || p.category)
              .filter(Boolean),
          ),
        ].sort();
        cache.set('categories:all', c);
        return c;
      })();
    return sendJson(res, 200, cats, READ_CACHE_TTL);
  }

  if (req.method === 'GET' && url.split('?')[0] === '/api/products') {
    const parsed = new URL(url, 'http://localhost');
    const page = parsed.searchParams.get('page');
    const limit = parsed.searchParams.get('limit');
    const search = parsed.searchParams.get('search');
    const category = parsed.searchParams.get('category');
    const products = readJSON(productsFile) || [];
    const statusParam = parsed.searchParams.get('status');
    const want = statusParam || 'active';
    // Format the FULL array with original indices first so ids stay stable
    // (SQLite keeps stable AUTOINCREMENT ids), then filter on status. Sort by
    // name to mirror the SQLite backend's `ORDER BY name ASC`.
    let formatted = products
      .map(formatProduct)
      .filter(f => (want === 'active' ? isProductActive(f) : f.status === want))
      .sort((a, b) => a.name.localeCompare(b.name, 'en'));
    // `cost` is business-confidential and this response is served with
    // `Cache-Control: public, max-age=300`, so it can sit in a shared CDN cache.
    // Strip it unconditionally — an admin must never be able to seed the cache
    // with a cost-bearing response that anonymous visitors then read. Admin-only
    // cost access lives on /api/products/costs instead (mirrors the SQLite
    // backend; see backend/src/product-visibility.js).
    formatted = stripCostAll(formatted);

    if (search) {
      const s = search.toLowerCase();
      formatted = formatted.filter(p => (p.name + ' ' + p.category + ' ' + p.brand).toLowerCase().includes(s));
    }
    if (category) {
      formatted = formatted.filter(p => p.category === category);
    }

    if (page !== null || limit !== null) {
      const pageNum = Math.max(1, parseInt(page, 10) || 1);
      const limitNum = Math.min(MAX_PAGE_SIZE, Math.max(1, parseInt(limit, 10) || DEFAULT_PAGE_SIZE));
      const offset = (pageNum - 1) * limitNum;
      return sendJson(
        res,
        200,
        {
          data: formatted.slice(offset, offset + limitNum),
          pagination: {
            page: pageNum,
            limit: limitNum,
            total: formatted.length,
            totalPages: Math.ceil(formatted.length / limitNum),
          },
        },
        READ_CACHE_TTL,
      );
    }
    return sendJson(res, 200, formatted, READ_CACHE_TTL);
  }

  // Customer Records (admin only) — the customer list with aggregates, and one
  // customer's order + purchase history. Mirrors routes/customers.js.
  if (req.method === 'GET' && url.split('?')[0] === '/api/customers') {
    return requireAuth(req, res, true, (req, res) => {
      const orders = readJSON(orderFile) || [];
      const sales = salesTransactions.length ? salesTransactions : readJSON('@sales') || [];
      const rows = summarize(customers, {
        inquiries: orders.filter(o => o.customer_id != null).map(o => ({ customer_id: o.customer_id, created_at: o.created_at })),
        sales: sales.filter(s => s.customer_id != null).map(s => ({ customer_id: s.customer_id, total_amount: s.total_amount, transaction_date: s.transaction_date })),
      }).sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'en'));
      return sendJson(res, 200, rows);
    });
  }

  if (req.method === 'GET' && /^\/api\/customers\/\d+$/.test(url.split('?')[0])) {
    return requireAuth(req, res, true, (req, res) => {
      const id = Number(url.split('?')[0].split('/')[3]);
      const customer = customers.find(c => Number(c.id) === id);
      if (!customer) return sendJson(res, 404, { error: 'Customer not found' });
      const orders = readJSON(orderFile) || [];
      const sales = salesTransactions.length ? salesTransactions : readJSON('@sales') || [];
      const inquiries = orders
        .filter(o => Number(o.customer_id) === id)
        .map(o => ({ id: o.id, status: o.status, estimated_cost: o.estimated_cost, created_at: o.created_at, status_history: o.status_history }))
        .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
      const mine = sales
        .filter(s => Number(s.customer_id) === id)
        .map(s => ({ id: s.id, product_id: s.product_id, qty: s.qty, total_amount: s.total_amount, transaction_date: s.transaction_date }))
        .sort((a, b) => String(b.transaction_date || '').localeCompare(String(a.transaction_date || '')));
      const [withAgg] = summarize([customer], { inquiries, sales: mine });
      return sendJson(res, 200, { ...withAgg, inquiries, sales: mine });
    });
  }

  // QR product identification (staff or admin): the scanned tag yields an
  // identifier, the database resolves it. Same response shape as the SQLite
  // backend's GET /api/products/qr/:code — contract tests assert parity.
  if (req.method === 'GET' && url.split('?')[0].startsWith('/api/products/qr/')) {
    const parts = url.split('?')[0].split('/').filter(Boolean); // [api, products, qr, ...code]
    // Clients may transmit the tag verbatim (INVENTRAK:PROD:12) or
    // URL-encoded (INVENTRAK%3APROD%3A12). The Express/SQLite backend decodes
    // path params automatically — mirror that here so both backends accept
    // both forms (qr-lookup.test.js locks this parity).
    let code = parts.slice(3).join('/');
    try { code = decodeURIComponent(code); } catch { /* keep the raw value */ }
    // `cost` is business-confidential: strip it from every non-admin product read
    // (the public tag page and the staff QR lookup). Staff are authenticated but
    // deliberately NOT entitled to the margin — locked by security.test.js.
    const products = (readJSON(productsFile) || []).map((p, idx) => stripCost(formatProduct(p, idx)));
    const inv = getInventory();
    const byId = new Map(inv.items.map(i => [Number(i.product && i.product.id), i]));
    const stockLookup = productId => {
      const item = byId.get(Number(productId));
      return item ? { locations: item.locations || {}, total: item.total || 0 } : { locations: {}, total: 0 };
    };
    const lotsFor = productId => {
      ensureLotsFromSnapshot(inv);
      // Join the location name like the SQLite backend's lotsFor does, so the
      // response shapes are identical (contract tests assert parity).
      return stockLots
        .filter(l => l.qty > 0 && Number(l.product_id) === Number(productId))
        .map(l => ({ ...l, location_name: inv.locations[Number(l.location_id) - 1] || `Location ${l.location_id}` }));
    };
    return requireAuth(req, res, STAFF_TIER, (req, res) =>
      handleQrProductLookup(req, res, sendJson, { code, products, stockLookup, lotsFor }),
    );
  }

  if (req.method === 'GET' && isParamPath(url, 'api/products', 3)) {
    const id = parseInt(url.split('?')[0].split('/').pop(), 10);
    const products = readJSON(productsFile) || [];
    if (!products[id - 1]) return sendJson(res, 404, { error: 'Product not found' });
    // Match the SQLite backend: the row is returned regardless of status, and
    // `cost` is stripped (business-confidential — admin-only access lives on
    // /api/products/costs).
    return sendJson(res, 200, stripCost(formatProduct(products[id - 1], id - 1)));
  }

  // GET /api/products/costs — admin-only cost-of-goods sheet (the bulk cost-entry
  // screen). Mirrors the SQLite backend. Declared BEFORE the /:id matcher above
  // is irrelevant here (that matcher requires a numeric final segment), and the
  // response is never given a public cache header.
  if (req.method === 'GET' && url.split('?')[0] === '/api/products/costs') {
    return requireAuth(req, res, true, (req, res) => {
      const rows = (readJSON(productsFile) || []).map((p, idx) => {
        const f = formatProduct(p, idx);
        return { id: f.id, sku: f.sku, name: f.name, price: f.price, cost: f.cost };
      });
      return sendJson(res, 200, rows);
    });
  }

  if (req.method === 'POST' && url.split('?')[0] === '/api/products') {
    return requireAuth(req, res, true, (req, res) => {
      return parseBody(req, (err, obj) => {
        if (err) return bodyError(res, err);
        if (!obj.name || !obj.category)
          return sendJson(res, 400, { error: 'Validation failed', details: ['name and category are required'] });
        if (String(obj.name).length > PRODUCT_NAME_MAX_LENGTH)
          return sendJson(res, 400, {
            error: 'Validation failed',
            details: [`name must be at most ${PRODUCT_NAME_MAX_LENGTH} characters`],
          });
        // Mirror the SQLite validate() schema: price is required and numeric > 0.
        // Zero is refused: a free line would make revenue, margin and profit
        // meaningless, and the catalog is a price list, not a giveaway.
        const priceNum = Number(obj.price);
        if (
          obj.price === undefined ||
          obj.price === null ||
          obj.price === '' ||
          !Number.isFinite(priceNum) ||
          priceNum <= 0
        ) {
          return sendJson(res, 400, {
            error: 'Validation failed',
            details: ['price is required and must be a number greater than 0'],
          });
        }
        const products = readJSON(productsFile) || [];
        // Cost of goods: optional and nullable. Absent/blank/null all mean
        // "not costed", which stays null so costing.js reports it honestly.
        if (obj.cost !== undefined && obj.cost !== null && obj.cost !== '' && !(Number(obj.cost) >= 0)) {
          return sendJson(res, 400, { error: 'Validation failed', details: ['cost must be a non-negative number or null'] });
        }
        const costNum = obj.cost === undefined || obj.cost === null || obj.cost === '' ? null : Number(obj.cost);
        // QR identification: optional custom SKU (same validation/shape rules
        // as the SQLite backend), else the deterministic system SKU from the
        // new row's positional id.
        let skuValue = null;
        if (obj.sku !== undefined && obj.sku !== null && String(obj.sku).trim() !== '') {
          const candidate = String(obj.sku).trim().toUpperCase();
          if (!isSkuShape(candidate)) {
            return sendJson(res, 400, { error: 'Validation failed', details: ['sku must be 3-32 characters: letters, numbers and dashes only'] });
          }
          const clash = products.some(p => {
            const existing = (p.Sku || p.sku || '').toString().toUpperCase();
            return existing && existing === candidate;
          });
          if (clash) {
            return sendJson(res, 409, { error: 'Validation failed', details: ['A product with this SKU already exists'] });
          }
          skuValue = candidate;
        }
        // Sanitize user-supplied text fields to prevent XSS in stored data
        const newProduct = {
          Sku: skuValue,
          'Product Name': sanitizeObject(obj.name),
          Category: sanitizeObject(obj.category),
          Brand: sanitizeObject(obj.brand || ''),
          Description: sanitizeObject(obj.description || ''),
          Size: sanitizeObject(obj.size || ''),
          Unit: sanitizeObject(obj.unit || 'pcs'),
          Price: priceNum,
          // Cost of goods (optional; null = not costed). Mirrors SQLite.
          Cost: costNum,
          status: 'active',
          Image: obj.image || '',
        };
        // Per-customer purchase limit (catalog-orders/purchase-limits.js).
        const limitConfig = normalizeLimitConfig(obj);
        if (limitConfig.error) {
          return sendJson(res, 400, { error: 'Validation failed', details: [limitConfig.error] });
        }
        newProduct.order_limit_enabled = limitConfig.config.enabled ? 1 : 0;
        newProduct.max_per_customer = limitConfig.config.max;
        newProduct.limit_scope = limitConfig.config.scope;
        newProduct.limit_period = limitConfig.config.period;
        products.push(newProduct);
        if (skuValue === null) {
          newProduct.Sku = skuForProductId(products.length);
        }
        writeJSON(productsFile, products);
        cache.invalidate('products');
        cache.invalidate('categories');

        // Give the new product an inventory row.
        //
        // The inventory file is built once at boot from the products that
        // existed THEN, so a product added afterwards had no row at all. Every
        // movement is guarded by `if (item)`, so stock-in silently did nothing
        // for it and a sale could never be recorded against it — while the
        // SQLite backend creates the stock row lazily (INSERT OR IGNORE) and
        // simply worked.
        //
        // `locations` starts EMPTY rather than zero at every location: that is
        // exactly what SQLite reports for a product with no `stock` rows yet
        // (`locations: {}`), and seeding zeroes here instead would make the two
        // backends disagree on GET /api/inventory. The first stock-in creates
        // the key.
        const invNew = getInventory();
        const newIdx = products.length - 1;
        invNew.items.push({ product: formatProduct(newProduct, newIdx), locations: {}, total: 0 });
        writeJSON(inventoryFile, invNew);
        cache.invalidate('inventory');

        return sendJson(res, 201, { id: products.length });
      });
    });
  }

  // Bulk price update: sets prices for many products in one request (the admin
  // price-list CSV import). Mirrors the SQLite backend exactly — same request
  // shape, same matching rules (numeric id first, then exact case-insensitive
  // name), same response key set for contract parity.
  if (req.method === 'POST' && url.split('?')[0] === '/api/products/bulk-prices') {
    return requireAuth(req, res, true, (req, res) => {
      return parseBody(req, (err, obj) => {
        if (err) return bodyError(res, err);
        if (!Array.isArray(obj.prices)) {
          return sendJson(res, 400, {
            error: 'Validation failed',
            details: ['prices must be an array of { name, price } entries'],
          });
        }
        if (obj.prices.length === 0) {
          return sendJson(res, 400, { error: 'Validation failed', details: ['prices must not be empty'] });
        }
        if (obj.prices.length > BULK_PRICES_MAX_ENTRIES) {
          return sendJson(res, 400, {
            error: 'Validation failed',
            details: [`prices must not exceed ${BULK_PRICES_MAX_ENTRIES} entries`],
          });
        }
        const products = readJSON(productsFile) || [];
        const skipped = [];
        let updated = 0;
        // Named in the audit event, not just counted — mirrors the SQLite
        // backend's /bulk-prices and its /bulk-costs handler. Capped at 25 so a
        // 2000-row sheet cannot blow up the audit row.
        const touched = [];
        for (const entry of obj.prices) {
          const name = entry && typeof entry.name === 'string' ? entry.name.trim() : null;
          const price = entry && entry.price;
          // String(price).trim() catches whitespace-only strings that Number()
          // would silently coerce to 0 (e.g. '   '). Mirrors SQLite exactly.
          if (
            price === undefined ||
            price === null ||
            price === '' ||
            (typeof price === 'string' && price.trim() === '') ||
            !Number.isFinite(Number(price)) ||
            Number(price) < 0
          ) {
            skipped.push({ name: name || '(unnamed)', reason: 'invalid price' });
            continue;
          }
          // Mirrors the single-product validate() cap (name maxLength 200) and
          // the SQLite bulk handler: over-long names can never match, so they
          // are reported instead of silently dropped.
          if (name && name.length > PRODUCT_NAME_MAX_LENGTH) {
            skipped.push({ name: name.slice(0, 60) + '…', reason: 'name too long' });
            continue;
          }
          const priceNum = Number(price);
          let idx = -1;
          // Numeric id wins when provided (stable array-position + 1 ids).
          if (entry.id !== undefined && entry.id !== null && entry.id !== '') {
            const idNum = Number(entry.id);
            if (Number.isInteger(idNum) && idNum >= 1 && idNum <= products.length) {
              idx = idNum - 1;
            }
          }
          if (idx === -1 && name) {
            idx = products.findIndex(
              p =>
                String(p['Product Name'] || p.name || '')
                  .trim()
                  .toLowerCase() === name.toLowerCase(),
            );
          }
          if (idx === -1) {
            skipped.push({ name: name || '(unnamed)', reason: 'not found' });
            continue;
          }
          products[idx]['Price'] = priceNum;
          updated += 1;
          if (touched.length < 25) {
            touched.push(String(products[idx]['Product Name'] || products[idx].name || `id ${idx + 1}`));
          }
        }
        writeJSON(productsFile, products);
        cache.invalidate('products');
        cache.invalidate('categories');
        if (updated > 0) {
          audit('product.price.bulk_update', {
            actor: req.user.username,
            actorRole: req.user.role,
            updated,
            total: obj.prices.length,
            skipped: skipped.length,
            products: touched,
          });
        }
        return sendJson(res, 200, { ok: true, total: obj.prices.length, updated, skipped });
      });
    });
  }

  // POST /api/products/bulk-costs — the cost-of-goods counterpart to the bulk
  // price import. Admin-only; `Cost` is stripped from every public read
  // (product-visibility.js), so this is one of only two ways to set it.
  //
  // Mirrors the SQLite backend exactly, including the deliberate asymmetry with
  // bulk-prices: there a blank price is a parsing accident and is rejected,
  // here a blank cost is an instruction to mark the product "not costed" and is
  // honoured. An entry with no `cost` key at all is skipped and left alone.
  if (req.method === 'POST' && url.split('?')[0] === '/api/products/bulk-costs') {
    return requireAuth(req, res, true, (req, res) => {
      return parseBody(req, (err, obj) => {
        if (err) return bodyError(res, err);
        if (!Array.isArray(obj.costs)) {
          return sendJson(res, 400, {
            error: 'Validation failed',
            details: ['costs must be an array of { name, cost } entries'],
          });
        }
        if (obj.costs.length === 0) {
          return sendJson(res, 400, { error: 'Validation failed', details: ['costs must not be empty'] });
        }
        if (obj.costs.length > BULK_PRICES_MAX_ENTRIES) {
          return sendJson(res, 400, {
            error: 'Validation failed',
            details: [`costs must not exceed ${BULK_PRICES_MAX_ENTRIES} entries`],
          });
        }
        const products = readJSON(productsFile) || [];
        const skipped = [];
        let updated = 0;
        let cleared = 0;
        const touched = [];
        for (const entry of obj.costs) {
          const name = entry && typeof entry.name === 'string' ? entry.name.trim() : null;
          const parsed = parseCostEntry(entry);
          if (parsed.skip) {
            skipped.push({ name: name || '(unnamed)', reason: 'no cost given' });
            continue;
          }
          if (parsed.error) {
            skipped.push({ name: name || '(unnamed)', reason: parsed.error });
            continue;
          }
          if (name && name.length > PRODUCT_NAME_MAX_LENGTH) {
            skipped.push({ name: name.slice(0, 60) + '…', reason: 'name too long' });
            continue;
          }
          let idx = -1;
          if (entry.id !== undefined && entry.id !== null && entry.id !== '') {
            const idNum = Number(entry.id);
            if (Number.isInteger(idNum) && idNum >= 1 && idNum <= products.length) idx = idNum - 1;
          }
          if (idx === -1 && name) {
            idx = products.findIndex(
              p => String(p['Product Name'] || p.name || '').trim().toLowerCase() === name.toLowerCase(),
            );
          }
          if (idx === -1) {
            skipped.push({ name: name || '(unnamed)', reason: 'not found' });
            continue;
          }
          if (parsed.clear) {
            products[idx]['Cost'] = null;
            cleared += 1;
          } else {
            products[idx]['Cost'] = parsed.value;
            updated += 1;
          }
          // Named in the audit event, not just counted — a change log that
          // says "3 costs updated" without saying which three is not a change
          // log. Capped so a 2000-row sheet cannot blow up the audit row.
          if (touched.length < 25) {
            touched.push(String(products[idx]['Product Name'] || products[idx].name || `id ${idx + 1}`));
          }
        }
        writeJSON(productsFile, products);
        cache.invalidate('products');
        cache.invalidate('categories');
        // Mirrors routes/products.js — the npm-free backend must not be the
        // one that quietly skips the audit trail.
        if (updated > 0 || cleared > 0) {
          audit('product.cost.bulk_update', {
            actor: (req.user && req.user.username) || 'unknown',
            actorRole: (req.user && req.user.role) || 'unknown',
            updated,
            cleared,
            total: obj.costs.length,
            skipped: skipped.length,
            products: touched,
          });
        }
        return sendJson(res, 200, { ok: true, total: obj.costs.length, updated, cleared, skipped });
      });
    });
  }

  if (req.method === 'PUT' && isParamPath(url, 'api/products', 3)) {
    const id = parseInt(url.split('?')[0].split('/').pop(), 10);
    return requireAuth(req, res, true, (req, res) => {
      return parseBody(req, (err, obj) => {
        if (err) return bodyError(res, err);
        // Same ProductInput rules as the SQLite route's validate(): this PUT is
        // a full replace, so a body missing name/category/price nulled every
        // column and still answered 200 — the product vanished.
        const missingRequired = ['name', 'category', 'price'].filter(
          field => obj[field] === undefined || obj[field] === null || obj[field] === '',
        );
        if (missingRequired.length) {
          return sendJson(res, 400, {
            error: 'Validation failed',
            details: missingRequired.map(field => `${field} is required`),
          });
        }
        if (!Number.isFinite(Number(obj.price)) || Number(obj.price) <= 0) {
          return sendJson(res, 400, { error: 'Validation failed', details: ['price must be a number greater than 0'] });
        }
        const products = readJSON(productsFile) || [];
        if (!products[id - 1]) return sendJson(res, 404, { error: 'Product not found' });
        const p = products[id - 1];
        // Mirror the SQLite backend: a partial PUT nulls the unspecified columns.
        // Sanitize text fields to prevent XSS in stored data.
        p['Product Name'] = obj.name != null ? sanitizeObject(obj.name) : null;
        p['Category'] = obj.category != null ? sanitizeObject(obj.category) : null;
        p['Brand'] = obj.brand != null ? sanitizeObject(obj.brand) : null;
        p['Description'] = obj.description != null ? sanitizeObject(obj.description) : null;
        p['Size'] = obj.size != null ? sanitizeObject(obj.size) : null;
        p['Unit'] = obj.unit != null ? sanitizeObject(obj.unit) : null;
        p['Price'] = obj.price !== undefined ? Number(obj.price) : null;
        // Cost of goods: full-replace like price, so null deliberately clears
        // it back to "not costed" (see costing.js cost_basis).
        if (obj.cost !== undefined && obj.cost !== null && !(Number(obj.cost) >= 0)) {
          return sendJson(res, 400, { error: 'Validation failed', details: ['cost must be a non-negative number or null'] });
        }
        p['Cost'] = obj.cost === undefined || obj.cost === '' ? null : (obj.cost === null ? null : Number(obj.cost));
        p['status'] = obj.status ?? null;
        p['Image'] = obj.image ?? null;
        // Purchase limit: omitted fields keep their stored values, so editing a
        // description here cannot switch a limit back on or off.
        const limitConfig = normalizeLimitConfig(obj, { partial: true });
        if (limitConfig.error) {
          return sendJson(res, 400, { error: 'Validation failed', details: [limitConfig.error] });
        }
        if (limitConfig.config.enabled !== undefined) {
          p.order_limit_enabled = limitConfig.config.enabled ? 1 : 0;
        }
        if (limitConfig.config.max !== null && limitConfig.config.max !== undefined) {
          p.max_per_customer = limitConfig.config.max;
        }
        if (limitConfig.config.scope !== undefined) p.limit_scope = limitConfig.config.scope;
        if (limitConfig.config.period !== undefined) p.limit_period = limitConfig.config.period;
        // QR identification: optional custom SKU on update, mirroring the
        // SQLite backend (same validation; absent/blank leaves the stored
        // SKU untouched so printed labels stay valid).
        if (obj.sku !== undefined && obj.sku !== null) {
          if (String(obj.sku).trim() === '') {
            return sendJson(res, 400, { error: 'Validation failed', details: ['sku cannot be cleared — reprint the tag instead'] });
          }
          const candidate = String(obj.sku).trim().toUpperCase();
          if (!isSkuShape(candidate)) {
            return sendJson(res, 400, { error: 'Validation failed', details: ['sku must be 3-32 characters: letters, numbers and dashes only'] });
          }
          const clash = products.some(pr => {
            const existing = ((pr.Sku || pr.sku || '') + '').toUpperCase();
            const at = products.indexOf(pr) + 1;
            return existing && existing === candidate && at !== id;
          });
          if (clash) {
            return sendJson(res, 409, { error: 'Validation failed', details: ['A product with this SKU already exists'] });
          }
          p['Sku'] = candidate;
        }
        writeJSON(productsFile, products);
        cache.invalidate('products');
        cache.invalidate('categories');
        return sendJson(res, 200, { ok: true });
      });
    });
  }

  // INVARIANT: product ids are array positions + 1, so the products array must
  // NEVER be spliced — only soft-deactivated (status = 'inactive'). Splicing
  // would silently reindex every downstream id (by-id lookups `products[id-1]`,
  // POST `{ id: products.length }`, the integrity check, inventory merges).
  if (req.method === 'DELETE' && isParamPath(url, 'api/products', 3)) {
    const id = parseInt(url.split('?')[0].split('/').pop(), 10);
    return requireAuth(req, res, true, (req, res) => {
      const products = readJSON(productsFile) || [];
      if (!products[id - 1]) return sendJson(res, 404, { error: 'Product not found' });
      products[id - 1]['status'] = 'inactive';
      writeJSON(productsFile, products);
      cache.invalidate('products');
      cache.invalidate('categories');
      return sendJson(res, 200, { ok: true, message: 'Product deactivated' });
    });
  }

  // ================= INVENTORY =================

  if (req.method === 'GET' && url.split('?')[0] === '/api/inventory/reorder-suggestions') {
    return requireAuth(req, res, true, (req, res) => {
      const inventory = getInventory();
      const rawProducts = readJSON(productsFile) || [];
      const products = rawProducts.flatMap((product, index) =>
        isProductActive(product) ? [formatProduct(product, index)] : [],
      );
      const sales = salesTransactions.length ? salesTransactions : readJSON('@sales') || [];
      const stockByProduct = new Map(
        (inventory.items || []).map(item => [
          Number(item && item.product && item.product.id),
          Number(item && item.total) || 0,
        ]),
      );
      const result = buildReorderSuggestions({
        products,
        sales,
        stockByProduct,
        criticalLevels: criticalLevels(),
        settings: settings.getInventoryAlgorithmSettings(),
      });
      return sendJson(res, 200, result);
    });
  }

  if (req.method === 'GET' && url.split('?')[0] === '/api/inventory') {
    const inv =
      cache.get('inventory:full') ||
      (() => {
        const i = getInventory();
        cache.set('inventory:full', i);
        return i;
      })();
    const parsed = new URL(url, 'http://localhost');
    const lowStock = parsed.searchParams.get('low_stock') === 'true';
    const location = parsed.searchParams.get('location');
    const products = readJSON(productsFile) || [];
    // Match the SQLite backend: every ACTIVE product appears, including ones
    // created after the inventory snapshot (those simply have no stock yet).
    const byId = new Map(inv.items.map(i => [Number(i.product && i.product.id), i]));
    // Always format the product from the LIVE products file (stable ids + live
    // status); reuse only the snapshot's stock so deactivated products drop
    // out exactly like the SQLite `WHERE status='active'` inventory query.
    const levelMap = criticalLevels();
    let items = products
      .map((p, idx) => {
        const existing = byId.get(idx + 1);
        const info = criticalLevelFromMap(levelMap, idx + 1);
        const total = existing ? existing.total : 0;
        return {
          product: formatProduct(p, idx),
          locations: existing ? existing.locations : {},
          total,
          // Movement-aware reorder bar + the resulting badge (critical-level.js).
          // The SQLite backend returns the same four fields on every item.
          critical_level: info.criticalLevel,
          movement_class: info.classification,
          movement_label: info.movementLabel,
          stock_status: stockStatus(total, info.criticalLevel, settings.getLowStockMultiplier()),
        };
      })
      .filter(item => item.product && isProductActive(item.product));
    if (location) {
      // Accept a numeric location id or a name, mirroring the SQLite
      // resolveLocation() helper (the numeric form is used by the UI).
      const locId = Number(location);
      const locName =
        Number.isInteger(locId) && locId >= 1 && locId <= inv.locations.length ? inv.locations[locId - 1] : location;
      items = items.map(item => ({
        ...item,
        locations: item.locations[locName] !== undefined ? { [locName]: item.locations[locName] } : {},
        total: item.locations[locName] || 0,
      }));
    }
    if (lowStock) items = items.filter(item => item.total < item.critical_level);
    const locations = inv.locations.map((name, index) => ({ id: index + 1, name }));
    return sendJson(res, 200, { locations, items }, READ_CACHE_TTL);
  }

  // ================= INVENTORY RECONCILIATION =================
  //
  // Shelf vs system. Staff record a count (counting is the staff role); the
  // reconciliation that turns counts into shrinkage is admin-tier because it
  // reports money at risk. Arithmetic is shared with SQLite via
  // reconciliation.js, so both drivers produce identical numbers.

  // GET /api/inventory/shelf-stocktake/:id — one shelf, ready to be walked.
  // Staff-tier and scoped to ONE shelf on purpose: the full board
  // (/api/stocktake) is admin-only because it is an oversight view, while the
  // person holding the phone only needs the shelf in front of them. Same pure
  // module as the SQLite route, so both drivers agree line for line.
  {
    const m = url.split('?')[0].match(/^\/api\/inventory\/shelf-stocktake\/(\d+)$/);
    if (req.method === 'GET' && m) {
      return requireAuth(req, res, false, (req, res) => {
        const locId = Number(m[1]);
        const inv = getInventory();
        const locName = inv.locations[locId - 1];
        if (!locName) return sendJson(res, 404, { error: 'Location not found' });

        const stock = [];
        for (const item of inv.items || []) {
          if (!item || !item.product) continue;
          if (item.locations[locName] === undefined) continue; // no row -> no stock record
          stock.push({ product_id: Number(item.product.id), location_id: locId, quantity: Number(item.locations[locName]) || 0 });
        }
        const counts = (inventoryCounts.length ? inventoryCounts : readJSON('@counts') || []).map(c => ({
          product_id: Number(c.product_id),
          location_id: Number(c.location_id),
          counted_at: c.counted_at,
        }));
        const products = (readJSON(productsFile) || []).map((p, idx) => ({
          id: idx + 1,
          name: p['Product Name'] || p.name || `Product ${idx + 1}`,
        }));

        return sendJson(res, 200, shelfDetail({
          location: { id: locId, name: locName },
          stock,
          counts,
          products,
          cycleDays: settings.getStocktakeCycleDays(),
        }));
      });
    }
  }

  // POST /api/inventory/counts — a shelf walk in one request. Validates the
  // whole batch before writing any of it, so a shelf is never left looking
  // deliberately half-counted. Mirrors the SQLite route exactly, including the
  // refusal of a duplicate product in one walk.
  if (req.method === 'POST' && url === '/api/inventory/counts') {
    return requireAuth(req, res, false, (req, res) => {
      return parseBody(req, (err, obj) => {
        if (err) return bodyError(res, err);
        const locId = Number(obj.location_id);
        const lines = obj.counts;
        if (!Number.isInteger(locId) || locId < 1) {
          return sendJson(res, 400, { error: 'Validation failed', details: ['location_id must be a positive number'] });
        }
        if (!Array.isArray(lines) || lines.length === 0) {
          return sendJson(res, 400, { error: 'Validation failed', details: ['counts must be a non-empty array'] });
        }
        if (lines.length > MAX_BATCH_LINES) {
          return sendJson(res, 400, {
            error: 'Validation failed',
            details: [`counts must hold at most ${MAX_BATCH_LINES} lines, got ${lines.length}`],
          });
        }

        const inv = getInventory();
        const locName = inv.locations[locId - 1];
        if (!locName) return sendJson(res, 404, { error: 'Location not found' });

        const productsFileRows = readJSON(productsFile) || [];
        const details = [];
        const seen = new Set();
        const staged = [];
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i] || {};
          const pid = Number(line.product_id);
          const qty = Number(line.counted_qty);
          if (!Number.isInteger(pid) || pid < 1) {
            details.push(`counts[${i}].product_id must be a positive number`);
            continue;
          }
          if (seen.has(pid)) {
            details.push(`counts[${i}].product_id ${pid} appears more than once`);
            continue;
          }
          seen.add(pid);
          if (line.counted_qty === undefined || line.counted_qty === null || line.counted_qty === '' ||
              !Number.isFinite(qty) || qty < 0) {
            details.push(`counts[${i}].counted_qty must be a non-negative number`);
            continue;
          }
          if (!productsFileRows[pid - 1] || !isProductActive(productsFileRows[pid - 1])) {
            details.push(`counts[${i}].product_id ${pid} not found`);
            continue;
          }
          staged.push({ product_id: pid, counted_qty: qty, note: typeof line.note === 'string' ? line.note : null });
        }
        if (details.length) return sendJson(res, 400, { error: 'Validation failed', details });

        const countedAt = new Date().toISOString();
        const actor = (req.user && req.user.username) || 'unknown';
        for (const line of staged) {
          const item = inv.items.find(i => i.product && Number(i.product.id) === line.product_id);
          const systemQty = item ? Number(item.locations[locName] || 0) : 0;
          inventoryCounts.push({
            id: nextCountId++,
            product_id: line.product_id,
            location_id: locId,
            counted_qty: line.counted_qty,
            system_qty: systemQty,
            counted_at: countedAt,
            counted_by: actor,
            note: line.note,
          });
        }
        persistCounts();

        audit('inventory.counted_batch', {
          actor,
          actorRole: (req.user && req.user.role) || null,
          location_id: locId,
          lines: staged.length,
          counted_at: countedAt,
        });

        // The phone updates its progress from this rather than refetching.
        const stock = [];
        for (const item of inv.items || []) {
          if (!item || !item.product) continue;
          if (item.locations[locName] === undefined) continue;
          stock.push({ product_id: Number(item.product.id), location_id: locId, quantity: Number(item.locations[locName]) || 0 });
        }
        const counts = (inventoryCounts.length ? inventoryCounts : readJSON('@counts') || []).map(c => ({
          product_id: Number(c.product_id),
          location_id: Number(c.location_id),
          counted_at: c.counted_at,
        }));
        const detail = shelfDetail({
          location: { id: locId, name: locName },
          stock,
          counts,
          products: productsFileRows.map((p, idx) => ({
            id: idx + 1,
            name: p['Product Name'] || p.name || `Product ${idx + 1}`,
          })),
          cycleDays: settings.getStocktakeCycleDays(),
        });

        return sendJson(res, 201, {
          ok: true,
          recorded: staged.length,
          location_id: locId,
          counted_at: countedAt,
          shelf: {
            status: detail.status,
            coverage: detail.coverage,
            lines_remaining: detail.summary.lines_remaining,
            fresh_lines: detail.summary.fresh_lines,
            total_lines: detail.summary.total_lines,
          },
        });
      });
    });
  }

  if (req.method === 'POST' && url === '/api/inventory/count') {
    return requireAuth(req, res, false, (req, res) => {
      return parseBody(req, (err, obj) => {
        if (err) return bodyError(res, err);
        const countPid = Number(obj.product_id);
        const countLoc = Number(obj.location_id);
        const countQty = Number(obj.counted_qty);
        // Mirror the SQLite validate() schema: ids positive integers, counted
        // quantity a non-negative number. A negative count is nonsense and a
        // NaN would silently become 0.
        if (!Number.isInteger(countPid) || countPid < 1) {
          return sendJson(res, 400, { error: 'Validation failed', details: ['product_id must be a positive number'] });
        }
        if (!Number.isInteger(countLoc) || countLoc < 1) {
          return sendJson(res, 400, { error: 'Validation failed', details: ['location_id must be a positive number'] });
        }
        if (obj.counted_qty === undefined || obj.counted_qty === null || obj.counted_qty === '' || !Number.isFinite(countQty) || countQty < 0) {
          return sendJson(res, 400, { error: 'Validation failed', details: ['counted_qty must be a non-negative number'] });
        }
        const products = readJSON(productsFile) || [];
        if (!products[countPid - 1] || !isProductActive(products[countPid - 1])) {
          return sendJson(res, 404, { error: 'Product not found' });
        }
        const inv = getInventory();
        const locName = inv.locations[countLoc - 1];
        if (!locName) return sendJson(res, 404, { error: 'Location not found' });

        // Snapshot what the system believes NOW — the only moment the system's
        // figure still matches the shelf the counter is looking at.
        const item = inv.items.find(i => i.product && Number(i.product.id) === countPid);
        const systemQty = item ? Number(item.locations[locName] || 0) : 0;

        const row = {
          id: nextCountId++,
          product_id: countPid,
          location_id: countLoc,
          counted_qty: countQty,
          system_qty: systemQty,
          counted_at: new Date().toISOString(),
          counted_by: (req.user && req.user.username) || 'unknown',
          note: obj.note || null,
        };
        inventoryCounts.push(row);
        persistCounts();

        audit('inventory.counted', {
          actor: row.counted_by,
          actorRole: (req.user && req.user.role) || null,
          count_id: row.id,
          product_id: countPid,
          location_id: countLoc,
          counted_qty: countQty,
          system_qty: systemQty,
          variance: countQty - systemQty,
        });

        return sendJson(res, 201, {
          ok: true,
          count_id: row.id,
          product_id: countPid,
          location_id: countLoc,
          counted_qty: countQty,
          system_qty: systemQty,
          variance: countQty - systemQty,
        });
      });
    });
  }

  if (req.method === 'GET' && url.split('?')[0] === '/api/inventory/reconciliation') {
    return requireAuth(req, res, true, (req, res) => {
      const parsed = new URL(url, 'http://localhost');
      const onlyVariance = parsed.searchParams.get('only_variance') === 'true';
      const filterPid = parsed.searchParams.get('product_id');
      const inv = getInventory();
      const products = readJSON(productsFile) || [];

      // Only the most recent count per product/location (mirrors SQLite).
      const latest = new Map();
      for (const c of inventoryCounts) {
        const key = `${c.product_id}@${c.location_id}`;
        const seen = latest.get(key);
        if (!seen || String(c.counted_at) > String(seen.counted_at)) latest.set(key, c);
      }
      let counts = [...latest.values()];
      if (filterPid) counts = counts.filter(c => Number(c.product_id) === Number(filterPid));

      const stock = [];
      for (const item of inv.items) {
        if (!item || !item.product) continue;
        for (let i = 0; i < inv.locations.length; i++) {
          const name = inv.locations[i];
          if (item.locations[name] === undefined) continue; // no row -> no stock record
          stock.push({ product_id: Number(item.product.id), location_id: i + 1, quantity: Number(item.locations[name]) || 0 });
        }
      }

      const sales = (salesTransactions.length ? salesTransactions : readJSON('@sales') || []).map(s => ({
        product_id: Number(s.product_id),
        qty: Number(s.qty) || 0,
        transaction_date: s.transaction_date,
      }));
      const productRows = products.map((p, idx) => ({
        id: idx + 1,
        name: p['Product Name'] || p.name || `Product ${idx + 1}`,
        category: p.Category || p.category || null,
        price: Number(p.Price != null ? p.Price : p.price) || 0,
      }));

      const report = reconcile({ counts, stock, sales, products: productRows });
      const rows = onlyVariance ? report.rows.filter(r => r.classification !== 'balanced') : report.rows;
      const locations = inv.locations.map((name, index) => ({ id: index + 1, name }));
      const names = Object.fromEntries(locations.map(l => [l.id, l.name]));
      return sendJson(res, 200, {
        ...report,
        rows: rows.map(r => ({ ...r, location: names[r.location_id] || `Location ${r.location_id}` })),
        locations,
      });
    });
  }

  // ================= LOCATIONS =================

  if (req.method === 'GET' && url.split('?')[0] === '/api/locations') {
    const inv = getInventory();
    return sendJson(
      res,
      200,
      inv.locations.map((name, index) => ({ id: index + 1, name })),
    );
  }

  if (req.method === 'POST' && url.split('?')[0] === '/api/locations') {
    return requireAuth(req, res, true, (req, res) => {
      return parseBody(req, (err, obj) => {
        if (err) return bodyError(res, err);
        const inv = getInventory();
        if (!obj.name) return sendJson(res, 400, { error: 'Validation failed', details: ['name is required'] });
        if (inv.locations.includes(obj.name)) return sendJson(res, 409, { error: 'Location already exists' });
        inv.locations.push(obj.name);
        writeJSON(inventoryFile, inv);
        cache.invalidate('inventory');
        return sendJson(res, 201, { id: inv.locations.length, name: obj.name });
      });
    });
  }

  if (req.method === 'DELETE' && isParamPath(url, 'api/locations', 3)) {
    const id = Number(url.split('?')[0].split('/').pop());
    return requireAuth(req, res, true, (req, res) => {
      const inv = getInventory();
      if (Number.isNaN(id) || id <= 0 || id > inv.locations.length)
        return sendJson(res, 404, { error: 'Location not found' });
      const removedName = inv.locations[id - 1];
      const hasStock = inv.items.some(item => (item.locations[removedName] || 0) > 0);
      if (hasStock) {
        return sendJson(res, 400, { error: 'Cannot delete location with existing stock. Transfer stock first.' });
      }
      // Referential integrity for the approval-workflow modules (mirrors the
      // SQLite backend): a location referenced by any pending adjustment or
      // transfer cannot be deleted.
      const adjustments = readJSON(adjustmentsFile) || [];
      const transfers = readJSON(transfersFile) || [];
      const adjRefs = adjustments.some(a => Number(a.location_id) === id);
      const trfRefs = transfers.some(t => Number(t.src_location) === id || Number(t.dst_location) === id);
      if (adjRefs || trfRefs) {
        return sendJson(res, 400, {
          error: 'Cannot delete location referenced by stock adjustments or transfers. Resolve them first.',
        });
      }
      inv.locations.splice(id - 1, 1);
      inv.items.forEach(item => {
        delete item.locations[removedName];
      });
      writeJSON(inventoryFile, inv);
      return sendJson(res, 200, { ok: true, message: 'Location deleted' });
    });
  }

  // ================= STOCK MOVEMENTS =================

  if (req.method === 'GET' && url.split('?')[0] === '/api/stock-movements') {
    const parsed = new URL(url, 'http://localhost');
    const page = parsed.searchParams.get('page');
    const limit = parsed.searchParams.get('limit');
    const type = parsed.searchParams.get('type');
    const productId = parsed.searchParams.get('product_id');
    let movements = readJSON(movementsFile) || [];
    // Cloud store cannot store null, so the store driver maps it to '' — fold
    // both representations back to null so JSON and Firestore modes (and the
    // SQLite backend) return byte-identical values.
    movements = movements.map(m => ({
      ...m,
      src_location: m.src_location === undefined || m.src_location === '' ? null : m.src_location,
      dst_location: m.dst_location === undefined || m.dst_location === '' ? null : m.dst_location,
    }));
    if (type) movements = movements.filter(m => m.type === type);
    if (productId) movements = movements.filter(m => Number(m.product_id) === Number(productId));
    if (page !== null || limit !== null) {
      const pageNum = Math.max(1, parseInt(page, 10) || 1);
      const limitNum = Math.min(MAX_PAGE_SIZE, Math.max(1, parseInt(limit, 10) || DEFAULT_PAGE_SIZE));
      const offset = (pageNum - 1) * limitNum;
      return sendJson(res, 200, {
        data: movements.slice(offset, offset + limitNum),
        pagination: {
          page: pageNum,
          limit: limitNum,
          total: movements.length,
          totalPages: Math.ceil(movements.length / limitNum),
        },
      });
    }
    return sendJson(res, 200, movements);
  }

  if (req.method === 'GET' && url.split('?')[0] === '/api/stock-lots') {
    const parsed = new URL(url, 'http://localhost');
    const productId = parsed.searchParams.get('product_id');
    const locationId = parsed.searchParams.get('location_id');
    const expiringWithin = parsed.searchParams.get('expiring_within');
    if (expiringWithin !== null) {
      const days = Number(expiringWithin);
      if (!Number.isFinite(days) || days < 0 || days > 3650) {
        return sendJson(res, 400, { error: 'expiring_within must be a number of days (0-3650)' });
      }
    }
    const inv = getInventory();
    const products = readJSON(productsFile) || [];
    ensureLotsFromSnapshot(inv);
    const locName = id => inv.locations[Number(id) - 1] || `Location ${id}`;
    const lots = stockLots
      .filter(l => l.qty > 0)
      .map(l => ({
        id: l.id,
        product_id: l.product_id,
        product_name:
          (products[Number(l.product_id) - 1] &&
            (products[Number(l.product_id) - 1]['Product Name'] || products[Number(l.product_id) - 1].name)) ||
          `Product ${l.product_id}`,
        location_id: l.location_id,
        location_name: locName(l.location_id),
        qty: l.qty,
        received_at: l.received_at,
        expiry_date: l.expiry_date === undefined ? null : l.expiry_date,
      }))
      .filter(l => {
        if (productId && Number(l.product_id) !== Number(productId)) return false;
        if (locationId && Number(l.location_id) !== Number(locationId)) return false;
        if (expiringWithin !== null) {
          if (l.expiry_date == null) return false;
          const cutoff = new Date(Date.now() + Number(expiringWithin) * 86400000).toISOString().slice(0, 10);
          if (l.expiry_date > cutoff) return false;
        }
        return true;
      })
      .sort((a, b) => compareLots(a, b, settings.getInventoryAlgorithmSettings().lot_allocation_policy));
    return sendJson(res, 200, lots);
  }

  if (req.method === 'POST' && url.split('?')[0] === '/api/stock-movement') {
    return requireAuth(req, res, true, (req, res) => {
      return parseBody(req, (err, obj) => {
        if (err) return bodyError(res, err);
        if (!obj.product_id || !obj.qty || !obj.type) {
          return sendJson(res, 400, { error: 'Validation failed', details: ['product_id, qty and type are required'] });
        }
        // Optional FEFO expiry — one shared parser, so this backend and the
        // SQLite route cannot drift on what a valid best-before date is.
        const expiry = parseExpiryDate(obj.expiry_date);
        if (expiry.error) return sendJson(res, 400, { error: expiry.error });
        const expiryDate = expiry.value;
        if (!['stock-in', 'stock-out', 'transfer', 'adjustment'].includes(obj.type)) {
          return sendJson(res, 400, {
            error: 'Invalid type. Must be one of: stock-in, stock-out, transfer, adjustment',
          });
        }
        // Mirror the SQLite validate() schema: qty must be a positive number
        // and product_id a positive integer. A negative qty stock-out would
        // otherwise ADD stock, and a non-numeric qty would string-concatenate
        // into the inventory totals.
        const enteredQty = Number(obj.qty);
        const pid = Number(obj.product_id);
        if (!Number.isFinite(enteredQty) || enteredQty <= 0) {
          return sendJson(res, 400, { error: 'Validation failed', details: ['qty must be a positive number'] });
        }
        // Mirror the SQLite validate(): reject non-numeric ids with 400, but
        // let fractional ids fall through to the product lookup (which 404s,
        // exactly like SQLite's `WHERE id = ?` with no matching row).
        if (Number.isNaN(pid) || pid < 1) {
          return sendJson(res, 400, { error: 'Validation failed', details: ['product_id must be a positive number'] });
        }
        // Required locations make movements effective and traceable.
        if (obj.type === 'stock-in' && !obj.dst_location) {
          return sendJson(res, 400, { error: 'Validation failed', details: ['dst_location is required for stock-in'] });
        }
        if (obj.type === 'stock-out' && !obj.src_location) {
          return sendJson(res, 400, {
            error: 'Validation failed',
            details: ['src_location is required for stock-out'],
          });
        }
        if (obj.type === 'transfer' && (!obj.src_location || !obj.dst_location)) {
          return sendJson(res, 400, { error: 'Validation failed', details: ['src_location and dst_location are required for transfer'] });
        }
        if (obj.type === 'adjustment' && !obj.src_location && !obj.dst_location) {
          return sendJson(res, 400, { error: 'Validation failed', details: ['a source or destination location is required for adjustment'] });
        }
        const products = readJSON(productsFile) || [];
        if (!products[pid - 1] || !isProductActive(products[pid - 1])) {
          return sendJson(res, 404, { error: 'Product not found or inactive' });
        }
        const product = formatProduct(products[pid - 1], pid - 1);
        const baseUnit = normalizeUnit(product.unit) || 'pcs';
        const enteredUnit = normalizeUnit(obj.qty_unit) || baseUnit;
        const qty = convertUnit(enteredUnit, baseUnit, enteredQty);
        if (qty === null) {
          return sendJson(res, 400, { error: `No unit conversion is configured from ${enteredUnit} to ${baseUnit}` });
        }
        // Pre-flight stock availability so a rejected movement leaves no trace
        // in the movement ledger (mirrors the SQLite backend).
        const inv = getInventory();
        const item = inv.items.find(i => i.product.id === pid);
        const locationIdFor = value => {
          if (value === undefined || value === null || value === '') return null;
          const text = typeof value === 'string' ? value.trim() : value;
          const numeric = Number(text);
          const id = Number.isInteger(numeric)
            ? numeric
            : inv.locations.findIndex(name => name === text) + 1;
          return id >= 1 && id <= inv.locations.length ? id : null;
        };
        const srcId = locationIdFor(obj.src_location);
        const dstId = locationIdFor(obj.dst_location);
        const locFor = id => inv.locations[Number(id) - 1];
        const hasSource = obj.src_location !== undefined && obj.src_location !== null && obj.src_location !== '';
        const hasDestination = obj.dst_location !== undefined && obj.dst_location !== null && obj.dst_location !== '';
        if ((hasSource && !srcId) || (hasDestination && !dstId)) {
          return sendJson(res, 404, { error: 'Location not found' });
        }
        if (obj.type === 'transfer' && srcId === dstId) {
          return sendJson(res, 400, { error: 'Source and destination locations must be different' });
        }
        if ((obj.type === 'stock-out' || obj.type === 'transfer') && srcId) {
          const available = item ? item.locations[locFor(srcId)] || 0 : 0;
          if (available < qty) return sendJson(res, 400, { error: 'Insufficient stock at source location' });
        }
        const movements = readJSON(movementsFile) || [];
        const newMovement = {
          id: movements.length + 1,
          product_id: pid,
          qty,
          type: obj.type,
          src_location: srcId,
          dst_location: dstId,
          notes: obj.notes || '',
          created_at: new Date().toISOString(),
          user: obj.user || (req.user && req.user.username) || 'system',
        };
        movements.unshift(newMovement);
        writeJSON(movementsFile, movements);
        cache.invalidate('inventory');

        if (item) {
          if (obj.type === 'stock-in' && dstId) {
            const loc = locFor(dstId);
            item.locations[loc] = (item.locations[loc] || 0) + qty;
            recordLot(pid, dstId, qty, new Date().toISOString(), expiryDate);
          } else if (obj.type === 'stock-out' && srcId) {
            const loc = locFor(srcId);
            item.locations[loc] = item.locations[loc] - qty;
            consumeLots(pid, srcId, qty);
          } else if (obj.type === 'transfer' && srcId && dstId) {
            const src = locFor(srcId);
            const dst = locFor(dstId);
            item.locations[src] = item.locations[src] - qty;
            item.locations[dst] = (item.locations[dst] || 0) + qty;
            // FEFO: destination lots mirror the consumed source lots (grouped
            // by expiry). A request-supplied expiry_date only applies when the
            // source had no dated lots (non-perishable goods).
            const transferManifest = groupManifestByExpiry(consumeLots(pid, srcId, qty));
            const dstGroups = transferManifest.some(g => g.expiry_date != null)
              ? transferManifest
              : expiryDate
                ? [{ expiry_date: expiryDate, qty }]
                : transferManifest;
            for (const g of dstGroups) {
              recordLot(pid, dstId, g.qty, new Date().toISOString(), g.expiry_date);
            }
          } else if (obj.type === 'adjustment' && (dstId || srcId)) {
            const locationId = dstId || srcId;
            const loc = locFor(locationId);
            item.locations[loc] = qty;
            // Mirror the SQLite adjustment behavior: the location's lot
            // history is replaced by a single lot of the corrected qty.
            stockLots = stockLots.filter(l => !(Number(l.product_id) === pid && Number(l.location_id) === locationId));
            if (qty > 0) recordLot(pid, locationId, qty, new Date().toISOString(), null);
          }
          item.total = Object.values(item.locations).reduce((sum, q) => sum + q, 0);
          writeJSON(inventoryFile, inv);
          // Mirror the SQLite backend: create/update a low-stock alert when a
          // source location drops below the threshold after a movement.
          if (obj.src_location) {
            const srcName = locFor(obj.src_location);
            const srcId = typeof obj.src_location === 'number' ? obj.src_location : inv.locations.indexOf(srcName) + 1;
            upsertLowStockAlert(item.product.id, srcId, item.locations[srcName] || 0);
          }
        }

        return sendJson(res, 200, { ok: true, quantity: qty, unit: baseUnit, entered_quantity: enteredQty, entered_unit: enteredUnit, message: `Stock ${obj.type} recorded successfully` });
      });
    });
  }

  // ================= STOCK ADJUSTMENT / TRANSFER + APPROVAL ROUTES =================
  //
  // Mirrors the SQLite backend's dedicated modules (same shapes, same flow):
  // adjustments and transfers are created PENDING and only change stock once
  // an admin approves them.

  function adjustmentRow(a, inv, products) {
    const product = products[Number(a.product_id) - 1] || null;
    const locationName = a.location_name || inv.locations[Number(a.location_id) - 1] || `Location ${a.location_id}`;
    let currentQty = 0;
    const item = inv.items.find(i => i.product && Number(i.product.id) === Number(a.product_id));
    if (item) currentQty = item.locations[locationName] || 0;
    return {
      id: Number(a.id),
      product_id: Number(a.product_id),
      product_name: (product && (product['Product Name'] || product.name)) || `Product ${a.product_id}`,
      location_id: Number(a.location_id),
      location_name: locationName,
      new_qty: Number(a.new_qty),
      reason: a.reason || '',
      expiry_date: a.expiry_date === undefined || a.expiry_date === '' ? null : a.expiry_date,
      status: a.status || 'pending',
      created_at: a.created_at,
      created_by_id: a.created_by_id === undefined || a.created_by_id === '' ? null : a.created_by_id,
      created_by: a.created_by === undefined || a.created_by === '' ? null : a.created_by,
      decided_at: a.decided_at === undefined || a.decided_at === '' ? null : a.decided_at,
      decided_by: a.decided_by === undefined || a.decided_by === '' ? null : a.decided_by,
      current_qty: currentQty,
      // Newest open correction request for this submission (null when none), so
      // a rejected request shows the approver's instruction on the phone.
      correction_comment: (openCorrectionFor(a.id, 'stock_adjustment') || {}).comment ?? null,
      correction_status: (openCorrectionFor(a.id, 'stock_adjustment') || {}).status ?? null,
    };
  }

  function transferRow(t, inv, products) {
    const product = products[Number(t.product_id) - 1] || null;
    const srcName = t.src_location_name || inv.locations[Number(t.src_location) - 1] || `Location ${t.src_location}`;
    const dstName = t.dst_location_name || inv.locations[Number(t.dst_location) - 1] || `Location ${t.dst_location}`;
    return {
      id: Number(t.id),
      product_id: Number(t.product_id),
      product_name: (product && (product['Product Name'] || product.name)) || `Product ${t.product_id}`,
      src_location: Number(t.src_location),
      src_location_name: srcName,
      dst_location: Number(t.dst_location),
      dst_location_name: dstName,
      qty: Number(t.qty),
      reason: t.reason || '',
      status: t.status || 'pending',
      created_at: t.created_at,
      created_by_id: t.created_by_id === undefined || t.created_by_id === '' ? null : t.created_by_id,
      created_by: t.created_by === undefined || t.created_by === '' ? null : t.created_by,
      decided_at: t.decided_at === undefined || t.decided_at === '' ? null : t.decided_at,
      decided_by: t.decided_by === undefined || t.decided_by === '' ? null : t.decided_by,
      correction_comment: (openCorrectionFor(t.id, 'stock_transfer') || {}).comment ?? null,
      correction_status: (openCorrectionFor(t.id, 'stock_transfer') || {}).status ?? null,
    };
  }

  function loadRows(kind, status) {
    const raw = readJSON(kind === 'adjustment' ? adjustmentsFile : kind === 'transfer' ? transfersFile : kind === 'order' ? orderFile : null) || [];
    const inv = getInventory();
    const products = readJSON(productsFile) || [];
    let rows = raw.map(r => (kind === 'adjustment' ? adjustmentRow(r, inv, products) : kind === 'transfer' ? transferRow(r, inv, products) : r));
    if (status) rows = rows.filter(r => r.status === status);
    return rows;
  }

  // End of loadRows helpers

  const pathPart = url.split('?')[0];

  if (req.method === 'GET' && pathPart === '/api/stock-adjustments') {
    return requireAuth(req, res, STAFF_TIER, (req, res) => {
      const parsed = new URL(url, 'http://localhost');
      const rows = loadRows('adjustment');
      const status = parsed.searchParams.get('status');
      let filtered = rows;
      if (status) {
        const statusMatch = status.toLowerCase();
        filtered = filtered.filter(r => String(r.status).toLowerCase() === statusMatch);
      }
      return sendJson(res, 200, filtered);
    });
  }

  // ================= BACK ORDER BY INQUIRY =================
  if (req.method === 'GET' && /^\/api\/order-inquiries\/\d+\/back-order$/.test(url.split('?')[0])) {
    return requireAuth(req, res, false, (req, res) => {
      const id = Number(url.split('/')[3]);
      const row = getBackOrderForInquiry(id);
      if (!row) return sendJson(res, 404, { error: 'No back order for that inquiry' });
      return sendJson(res, 200, row);
    });
  }

  if (req.method === 'POST' && url.split('?')[0] === '/api/stock-adjustments') {
    return requireAuth(req, res, STAFF_TIER, (req, res) => {
      return parseBody(req, (err, obj) => {
        if (err) return bodyError(res, err);
        const productId = Number(obj.product_id);
        const locationId = Number(obj.location_id);
        const newQty = Number(obj.new_qty);
        if (!Number.isFinite(productId) || productId < 1)
          return sendJson(res, 400, { error: 'Validation failed', details: ['product_id must be a positive number'] });
        if (!Number.isFinite(locationId) || locationId < 1)
          return sendJson(res, 400, { error: 'Validation failed', details: ['location_id must be a positive number'] });
        if (!Number.isFinite(newQty) || newQty < 0)
          return sendJson(res, 400, { error: 'Validation failed', details: ['new_qty must be a number >= 0'] });
        if (obj.reason && String(obj.reason).length > 300)
          return sendJson(res, 400, { error: 'Validation failed', details: ['reason must be at most 300 characters'] });
        // Best-before read off the label during the count. The format is
        // checked here so the error keeps this route's Validation-failed
        // envelope; the past-date rule is shared with stock receiving.
        let expiryDate = null;
        if (obj.expiry_date !== undefined && obj.expiry_date !== null && obj.expiry_date !== '') {
          const v = String(obj.expiry_date);
          const asDate = new Date(`${v}T00:00:00Z`);
          if (
            !/^\d{4}-\d{2}-\d{2}$/.test(v) ||
            Number.isNaN(asDate.getTime()) ||
            asDate.toISOString().slice(0, 10) !== v
          ) {
            return sendJson(res, 400, {
              error: 'Validation failed',
              details: ['expiry_date must be a valid date (YYYY-MM-DD)'],
            });
          }
          if (isPastExpiry(v)) {
            return sendJson(res, 400, { error: 'expiry_date cannot be in the past' });
          }
          expiryDate = v;
        }
        const products = readJSON(productsFile) || [];
        if (!products[productId - 1] || !isProductActive(products[productId - 1]))
          return sendJson(res, 404, { error: 'Product not found or inactive' });
        const inv = getInventory();
        if (!inv.locations[locationId - 1]) return sendJson(res, 404, { error: 'Location not found' });
        const rows = readJSON(adjustmentsFile) || [];
        const row = {
          id: rows.length + 1,
          product_id: productId,
          location_id: locationId,
          location_name: inv.locations[locationId - 1],
          new_qty: newQty,
          reason: obj.reason || '',
          expiry_date: expiryDate,
          status: 'pending',
          // Submitter identity: who counted (the staff app's signed-in user).
          // The admin queue displays it; "My Requests" filters on it.
          created_by_id: (req.user && req.user.id) || null,
          created_by: (req.user && req.user.username) || null,
          created_at: new Date().toISOString(),
          decided_at: null,
          decided_by: null,
        };
        audit('stock.adjustment.created', { userId: req.user.id, username: req.user.username, adjustmentId: row.id, productId, locationId, newQty, expiryDate: expiryDate || null });
        rows.unshift(row);
        writeJSON(adjustmentsFile, rows);
        return sendJson(res, 201, { ok: true, id: row.id, message: 'Adjustment created (pending approval)' });
      });
    });
  }

  // /api/stock-adjustments/{id}/approve | /reject (admin only)
  if (
    req.method === 'POST' &&
    url.startsWith('/api/stock-adjustments/') &&
    /^\/api\/stock-adjustments\/\d+\/(approve|reject)$/.test(pathPart)
  ) {
    return requireAuth(req, res, true, (req, res) => {
      // The body carries the approver's OPTIONAL reject comment; an empty body
      // parses to {} (parseBody) so approve/reject stay one-click calls.
      return parseBody(req, (err, obj) => {
        if (err) return bodyError(res, err);
        const id = Number(pathPart.split('/')[3]);
        const action = pathPart.split('/')[4];
        const rows = readJSON(adjustmentsFile) || [];
        const row = rows.find(r => Number(r.id) === id);
        if (!row) return sendJson(res, 404, { error: 'Adjustment not found' });
        if (row.status !== 'pending') return sendJson(res, 400, { error: 'Adjustment already decided' });

        const now = new Date().toISOString();
        const actor = (req.user && req.user.username) || 'admin';

        if (action === 'approve') {
        // Staleness guards (mirror SQLite): the product may have been
        // soft-deleted or the location removed since the request was created.
          const products = readJSON(productsFile) || [];
          if (!products[Number(row.product_id) - 1] || !isProductActive(products[Number(row.product_id) - 1])) {
            return sendJson(res, 400, { error: 'Product is no longer active' });
          }
          const invNow = getInventory();
          if (!invNow.locations[Number(row.location_id) - 1]) {
            return sendJson(res, 400, { error: 'Location no longer exists' });
          }
          // Apply the correction: set the location's stock to the proposed qty.
          const inv = getInventory();
          const item = inv.items.find(i => i.product && Number(i.product.id) === Number(row.product_id));
          if (item) {
            const locName = row.location_name || inv.locations[Number(row.location_id) - 1];
            item.locations[locName] = Number(row.new_qty);
            item.total = Object.values(item.locations).reduce((sum, q) => sum + q, 0);
            writeJSON(inventoryFile, inv);
            // Keep the FEFO lot ledger consistent (mirrors SQLite: an approved
            // adjustment replaces the location's lots with one lot of new_qty).
            // The recorded best-before travels with it so FEFO consumption and
            // best-before alerts track the stock automatically.
            stockLots = stockLots.filter(
              l => !(Number(l.product_id) === Number(row.product_id) && Number(l.location_id) === Number(row.location_id)),
            );
            if (Number(row.new_qty) > 0)
              recordLot(
                Number(row.product_id),
                Number(row.location_id),
                Number(row.new_qty),
                now,
                row.expiry_date || null,
              );
          }
          // Record the movement in the ledger (mirrors SQLite).
          const movements = readJSON(movementsFile) || [];
          movements.unshift({
            id: movements.length + 1,
            product_id: Number(row.product_id),
            qty: Number(row.new_qty),
            type: 'adjustment',
            src_location: null,
            dst_location: Number(row.location_id),
            notes: `Adjustment #${row.id}: ${row.reason || 'approved correction'}`,
            created_at: now,
            user: actor,
          });
          writeJSON(movementsFile, movements);
          row.status = 'approved';
          row.decided_at = now;
          row.decided_by = actor;
          writeJSON(adjustmentsFile, rows);
          audit('stock.adjustment.approved', { userId: req.user.id, username: req.user.username, adjustmentId: row.id });
          return sendJson(res, 200, { ok: true, message: 'Adjustment approved and applied to stock' });
        }

        row.status = 'rejected';
        row.decided_at = now;
        row.decided_by = actor;
        writeJSON(adjustmentsFile, rows);
        audit('stock.adjustment.rejected', { userId: req.user.id, username: req.user.username, adjustmentId: row.id });
        const comment = obj && obj.comment;
        if (comment && String(comment).trim()) {
          const created = createCorrectionRequest({
            submission_id: row.id,
            submission_type: 'stock_adjustment',
            comment,
            requested_by: actor,
          });
          if (created.correctionRequest) {
            audit('correction_request.created', {
              userId: req.user.id,
              correctionId: created.correctionRequest.id,
              submissionId: created.correctionRequest.submission_id,
              submissionType: 'stock_adjustment',
            });
            return sendJson(res, 200, {
              ok: true,
              message: 'Adjustment rejected (stock unchanged); correction request sent to the submitter',
            });
          }
        }
        return sendJson(res, 200, { ok: true, message: 'Adjustment rejected (stock unchanged)' });
      });
    });
  }

  if (req.method === 'GET' && pathPart === '/api/stock-transfers') {
    return requireAuth(req, res, STAFF_TIER, (req, res) => {
      const parsed = new URL(url, 'http://localhost');
      return sendJson(res, 200, loadRows('transfer', parsed.searchParams.get('status')));
    });
  }

  if (req.method === 'POST' && url.split('?')[0] === '/api/stock-transfers') {
    return requireAuth(req, res, STAFF_TIER, (req, res) => {
      return parseBody(req, (err, obj) => {
        if (err) return bodyError(res, err);
        const productId = Number(obj.product_id);
        const srcId = Number(obj.src_location);
        const dstId = Number(obj.dst_location);
        const qty = Number(obj.qty);
        if (!Number.isFinite(productId) || productId < 1)
          return sendJson(res, 400, { error: 'Validation failed', details: ['product_id must be a positive number'] });
        if (!Number.isFinite(srcId) || srcId < 1)
          return sendJson(res, 400, {
            error: 'Validation failed',
            details: ['src_location must be a positive number'],
          });
        if (!Number.isFinite(dstId) || dstId < 1)
          return sendJson(res, 400, {
            error: 'Validation failed',
            details: ['dst_location must be a positive number'],
          });
        if (!Number.isFinite(qty) || qty <= 0)
          return sendJson(res, 400, { error: 'Validation failed', details: ['qty must be a positive number'] });
        if (obj.reason && String(obj.reason).length > 300)
          return sendJson(res, 400, { error: 'Validation failed', details: ['reason must be at most 300 characters'] });
        if (srcId === dstId) return sendJson(res, 400, { error: 'Source and destination must differ' });
        const products = readJSON(productsFile) || [];
        if (!products[productId - 1] || !isProductActive(products[productId - 1]))
          return sendJson(res, 404, { error: 'Product not found or inactive' });
        const inv = getInventory();
        if (!inv.locations[srcId - 1] || !inv.locations[dstId - 1])
          return sendJson(res, 404, { error: 'Location not found' });
        const rows = readJSON(transfersFile) || [];
        const row = {
          id: rows.length + 1,
          product_id: productId,
          src_location: srcId,
          src_location_name: inv.locations[srcId - 1],
          dst_location: dstId,
          dst_location_name: inv.locations[dstId - 1],
          qty,
          reason: obj.reason || '',
          status: 'pending',
          created_at: new Date().toISOString(),
          // Submitter identity travels with the transfer for the same reason it
          // does on a physical count: a rejected transfer's correction note has
          // to reach the person who proposed it, and "Mine" needs a name.
          created_by_id: req.user.id,
          created_by: req.user.username,
          decided_at: null,
          decided_by: null,
        };
        rows.unshift(row);
        writeJSON(transfersFile, rows);
        return sendJson(res, 201, { ok: true, id: row.id, message: 'Transfer created (pending approval)' });
      });
    });
  }

  // /api/stock-transfers/{id}/approve | /reject (admin only)
  if (
    req.method === 'POST' &&
    url.startsWith('/api/stock-transfers/') &&
    /^\/api\/stock-transfers\/\d+\/(approve|reject)$/.test(pathPart)
  ) {
    return requireAuth(req, res, true, (req, res) => {
      // The body carries the approver's OPTIONAL reject comment; an empty body
      // parses to {} (parseBody) so approve/reject stay one-click calls.
      return parseBody(req, (err, obj) => {
        if (err) return bodyError(res, err);
        const id = Number(pathPart.split('/')[3]);
        const action = pathPart.split('/')[4];
        const rows = readJSON(transfersFile) || [];
        const row = rows.find(r => Number(r.id) === id);
        if (!row) return sendJson(res, 404, { error: 'Transfer not found' });
        if (row.status !== 'pending') return sendJson(res, 400, { error: 'Transfer already decided' });

        const now = new Date().toISOString();
        const actor = (req.user && req.user.username) || 'admin';

        if (action === 'approve') {
        // Staleness guards (mirror SQLite): product active + both locations
        // still exist.
          const products = readJSON(productsFile) || [];
          if (!products[Number(row.product_id) - 1] || !isProductActive(products[Number(row.product_id) - 1])) {
            return sendJson(res, 400, { error: 'Product is no longer active' });
          }
          const inv = getInventory();
          if (!inv.locations[Number(row.src_location) - 1] || !inv.locations[Number(row.dst_location) - 1]) {
            return sendJson(res, 400, { error: 'Location no longer exists' });
          }
          const item = inv.items.find(i => i.product && Number(i.product.id) === Number(row.product_id));
          const srcName = row.src_location_name || inv.locations[Number(row.src_location) - 1];
          const dstName = row.dst_location_name || inv.locations[Number(row.dst_location) - 1];
          const available = item ? item.locations[srcName] || 0 : 0;
          if (available < Number(row.qty)) return sendJson(res, 400, { error: 'Insufficient stock at source location' });
          if (item) {
            item.locations[srcName] = (item.locations[srcName] || 0) - Number(row.qty);
            item.locations[dstName] = (item.locations[dstName] || 0) + Number(row.qty);
            item.total = Object.values(item.locations).reduce((sum, q) => sum + q, 0);
            writeJSON(inventoryFile, inv);
            upsertLowStockAlert(item.product.id, Number(row.src_location), item.locations[srcName] || 0);
            // Keep the FEFO lot ledger consistent (mirrors SQLite: an approved
            // transfer consumes at the source and appends one lot at the
            // destination).
            // FEFO: destination lots mirror the consumed source lots (grouped
            // by expiry) — mirrors the SQLite approval applier.
            const approvalManifest = groupManifestByExpiry(
              consumeLots(Number(row.product_id), Number(row.src_location), Number(row.qty)),
            );
            for (const g of approvalManifest) {
              recordLot(Number(row.product_id), Number(row.dst_location), g.qty, now, g.expiry_date);
            }
          }
          const movements = readJSON(movementsFile) || [];
          movements.unshift({
            id: movements.length + 1,
            product_id: Number(row.product_id),
            qty: Number(row.qty),
            type: 'transfer',
            src_location: Number(row.src_location),
            dst_location: Number(row.dst_location),
            notes: `Transfer #${row.id}: ${row.reason || 'approved transfer'}`,
            created_at: now,
            user: actor,
          });
          writeJSON(movementsFile, movements);
          row.status = 'approved';
          row.decided_at = now;
          row.decided_by = actor;
          writeJSON(transfersFile, rows);
          return sendJson(res, 200, { ok: true, message: 'Transfer approved and applied to stock' });
        }

        row.status = 'rejected';
        row.decided_at = now;
        row.decided_by = actor;
        writeJSON(transfersFile, rows);
        const comment = obj && obj.comment;
        if (comment && String(comment).trim()) {
          const created = createCorrectionRequest({
            submission_id: row.id,
            submission_type: 'stock_transfer',
            comment,
            requested_by: actor,
          });
          if (created.correctionRequest) {
            audit('correction_request.created', {
              userId: req.user.id,
              correctionId: created.correctionRequest.id,
              submissionId: created.correctionRequest.submission_id,
              submissionType: 'stock_transfer',
            });
            return sendJson(res, 200, {
              ok: true,
              message: 'Transfer rejected (stock unchanged); correction request sent to the submitter',
            });
          }
        }
        return sendJson(res, 200, { ok: true, message: 'Transfer rejected (stock unchanged)' });
      });
    });
  }

  // Combined pending queue (Approvals page).
  if (req.method === 'GET' && url.split('?')[0] === '/api/approvals') {
    return requireAuth(req, res, true, (req, res) => {
      return sendJson(res, 200, {
        adjustments: loadRows('adjustment', 'pending'),
        transfers: loadRows('transfer', 'pending'),
      });
    });
  }

  // ================= UNIT CONVERSION (admin) =================
  if (req.method === 'POST' && url.split('?')[0] === '/api/unit-conversions') {
    return requireAuth(req, res, true, (req, res) => {
      return parseBody(req, (err, obj) => {
        if (err) return bodyError(res, err);
        const result = upsertUnitConversion({ from_unit: obj.from_unit, to_unit: obj.to_unit, rate: obj.rate, note: obj.note });
        if (result.error) return sendJson(res, 400, { error: result.error });
        audit('unit_conversion.upserted', { userId: req.user.id, conversionId: result.conversion.id });
        return sendJson(res, 200, result.conversion);
      });
    });
  }
  if (req.method === 'GET' && url.split('?')[0] === '/api/unit-conversions') {
    return requireAuth(req, res, true, (req, res) => sendJson(res, 200, listUnitConversions()));
  }
  if (req.method === 'DELETE' && isParamPath(url, 'api/unit-conversions', 3)) {
    return requireAuth(req, res, true, (req, res) => {
      const result = removeUnitConversion(lastParamInt(url));
      if (result.notFound) return sendJson(res, 404, { error: 'Conversion not found' });
      audit('unit_conversion.deleted', { userId: req.user.id, conversionId: result.removed.id });
      return sendJson(res, 200, { ok: true });
    });
  }

  // ================= NOTIFICATION LEDGER (admin) =================
  if (req.method === 'GET' && url.split('?')[0] === '/api/notifications') {
    return requireAuth(req, res, true, (req, res) => {
      const params = new URL(url, 'http://localhost').searchParams;
      const limit = Math.min(200, Math.max(1, Number.parseInt(params.get('limit'), 10) || 200));
      const offset = Math.max(0, Number.parseInt(params.get('offset'), 10) || 0);
      const event = params.get('event') || undefined;
      const channel = params.get('channel') || undefined;
      const status = params.get('status') || undefined;
      return sendJson(res, 200, listNotifications({ limit, offset, event, channel, status }));
    });
  }
  if (req.method === 'GET' && isParamPath(url, 'api/notifications', 3)) {
    return requireAuth(req, res, true, (req, res) => {
      const row = notificationLog.find((r) => Number(r.id) === lastParamInt(url));
      if (!row) return sendJson(res, 404, { error: 'Notification record not found' });
      return sendJson(res, 200, row);
    });
  }

  // ================= BACK ORDERS (admin writes; read = own or admin) ======
  // Authorization mirrors the SQLite backend and the order-inquiry routes: a
  // back order carries the reason a customer's order fell short, so a
  // non-admin may only see their OWN inquiry's (404 unknown, 403 not yours),
  // and recording one is admin-only back-office workflow.
  function backOrderRefusal(inquiryId, user) {
    if (ADMIN_TIER.includes(user.role)) return null;
    const inquiries = readJSON(orderFile) || [];
    const inquiry = inquiries.find(i => Number(i.id) === Number(inquiryId));
    if (!inquiry) return { status: 404, error: 'Order inquiry not found' };
    const owner = users.find(u => Number(u.id) === Number(user.id));
    const mine =
      Number(inquiry.user_id) === Number(user.id) ||
      (owner && String(inquiry.customer_email || '').toLowerCase() === String(owner.email || '').toLowerCase());
    return mine ? null : { status: 403, error: 'Not your inquiry' };
  }

  if (req.method === 'GET' && url.split('?')[0] === '/api/back-orders') {
    return requireAuth(req, res, false, (req, res) => {
      if (ADMIN_TIER.includes(req.user.role)) return sendJson(res, 200, listBackOrders());
      const inquiries = readJSON(orderFile) || [];
      const mine = new Set(
        inquiries
          .filter(
            i =>
              Number(i.user_id) === Number(req.user.id) ||
              (req.user.email && String(i.customer_email || '').toLowerCase() === String(req.user.email).toLowerCase()),
          )
          .map(i => Number(i.id)),
      );
      return sendJson(res, 200, listBackOrders().filter(b => mine.has(Number(b.inquiry_id))));
    });
  }
  if (req.method === 'GET' && isParamPath(url, 'api/back-orders', 3)) {
    return requireAuth(req, res, false, (req, res) => {
      const refusal = backOrderRefusal(lastParamInt(url), req.user);
      if (refusal) return sendJson(res, refusal.status, { error: refusal.error });
      const row = getBackOrderForInquiry(lastParamInt(url));
      if (!row) return sendJson(res, 404, { error: 'Back order not found' });
      return sendJson(res, 200, row);
    });
  }
  if (req.method === 'POST' && url.split('?')[0] === '/api/back-orders') {
    return requireAuth(req, res, true, (req, res) => {
      return parseBody(req, (err, obj) => {
        if (err) return bodyError(res, err);
        const result = upsertBackOrder({ inquiry_id: obj.inquiry_id, reason: obj.reason, requested_by_date: obj.requested_by_date, status: obj.status, note: obj.note });
        if (!result.backOrder) return sendJson(res, 400, { error: 'inquiry_id is required' });
        if (ADMIN_TIER.includes(req.user.role)) {
          audit('back_order.upserted', { userId: req.user.id, inquiryId: result.backOrder.inquiry_id, backOrderId: result.backOrder.id });
        }
        return sendJson(res, 200, result.backOrder);
      });
    });
  }
  if (req.method === 'GET' && /^\/api\/order-inquiries\/\d+\/back-order$/.test(url.split('?')[0])) {
    return requireAuth(req, res, false, (req, res) => {
      const id = Number(url.split('/')[3]);
      const row = getBackOrderForInquiry(id);
      if (!row) return sendJson(res, 404, { error: 'No back order for that inquiry' });
      return sendJson(res, 200, row);
    });
  }

  // ================= CORRECTION REQUESTS (admin) =================
  // These back the approver comments and correction requests feature.
  // POST /api/correction-requests             — record a reject comment / correction request
  // GET  /api/correction-requests             — list correction requests
  // GET  /api/correction-requests/:id         — single correction request
  // POST /api/correction-requests/:id/resolve — mark as addressed
  if (req.method === 'POST' && url.split('?')[0] === '/api/correction-requests') {
    return requireAuth(req, res, true, (req, res) => {
      return parseBody(req, (err, obj) => {
        if (err) return bodyError(res, err);
        const result = createCorrectionRequest({ submission_id: obj.submission_id, submission_type: obj.submission_type, comment: obj.comment, requested_by: req.user.username });
        if (result.error) return sendJson(res, 400, { error: result.error });
        audit('correction_request.created', { userId: req.user.id, correctionId: result.correctionRequest.id, submissionId: result.correctionRequest.submission_id });
        return sendJson(res, 200, result.correctionRequest);
      });
    });
  }
  if (req.method === 'GET' && url.split('?')[0] === '/api/correction-requests') {
    return requireAuth(req, res, true, (req, res) => {
      const params = new URL(url, 'http://localhost').searchParams;
      const submission_id = params.get('submission_id') || undefined;
      const status = params.get('status') || undefined;
      return sendJson(res, 200, listCorrectionRequests({ submission_id, status }));
    });
  }
  if (req.method === 'GET' && isParamPath(url, 'api/correction-requests', 3)) {
    return requireAuth(req, res, true, (req, res) => {
      const row = correctionRequests.find((r) => Number(r.id) === lastParamInt(url));
      if (!row) return sendJson(res, 404, { error: 'Correction request not found' });
      return sendJson(res, 200, row);
    });
  }
  if (req.method === 'POST' && /^\/api\/correction-requests\/\d+\/resolve$/.test(url.split('?')[0])) {
    return requireAuth(req, res, true, (req, res) => {
      const id = Number(url.split('/')[3]);
      const params = new URL(url, 'http://localhost').searchParams;
      const status = params.get('status') || 'closed';
      const result = resolveCorrectionRequest(id, status);
      if (result.notFound) return sendJson(res, 404, { error: 'Correction request not found' });
      audit('correction_request.resolved', { userId: req.user.id, correctionId: id, status });
      return sendJson(res, 200, result.correctionRequest);
    });
  }

  // Printable report data (Report Viewing module).
  // Reports carry revenue, so this is ADMIN TIER only — Inventory Staff is
  // excluded by the role spec (no sales, prices, customers, orders, reports or
  // business analytics). Mirrors the SQLite backend.
  if (req.method === 'GET' && url.split('?')[0] === '/api/reports') {
    return requireAuth(req, res, MANAGEMENT_TIER, (req, res) => {
      const parsed = new URL(url, 'http://localhost');
      const { from, to } = parseDateRange(
        {
          from: parsed.searchParams.get('from'),
          to: parsed.searchParams.get('to'),
          days: parsed.searchParams.get('days'),
        },
        { defaultDays: 14 },
      );
      const days = rangeDays({ from, to });
      const generated_at = new Date().toISOString();
      const cutoff = Date.parse(`${from}T00:00:00Z`);
      const until = Date.parse(`${to}T23:59:59.999Z`);
      const sales = salesTransactions.length ? salesTransactions : readJSON('@sales') || [];

      const dateKey = iso => (iso || '').slice(0, 10);
      const dailyMap = {};
      sales.forEach(s => {
        const at = new Date(s.transaction_date).getTime();
        if (!Number.isFinite(at) || at < cutoff || at > until) return;
        const d = dateKey(s.transaction_date);
        dailyMap[d] = dailyMap[d] || { date: d, transactions: 0, value: 0 };
        dailyMap[d].transactions += 1;
        dailyMap[d].value += Number(s.total_amount) || 0;
      });
      const dailySales = Object.values(dailyMap).sort((a, b) => a.date.localeCompare(b.date));

      const inv = getInventory();
      const stockByLocation = (inv.locations || []).map(name => ({
        location: name,
        total: (inv.items || []).reduce((sum, it) => sum + (it.locations[name] || 0), 0),
      }));

      const orders = readJSON(orderFile) || [];
      const orderStatusSummary = { pending: 0, approved: 0, preparing: 0, rejected: 0, fulfilled: 0, delivered: 0, cancelled: 0 };
      orders.forEach(o => {
        const s = o.status || 'pending';
        if (orderStatusSummary[s] !== undefined) orderStatusSummary[s] += 1;
      });

      const products = readJSON(productsFile) || [];
      const lvlMap = criticalLevels();
      const lowStock = (inv.items || [])
        .filter(it => it.total < criticalLevelFromMap(lvlMap, it.product.id))
        .map(it => ({ id: it.product.id, name: it.product.name, total: it.total }))
        .sort((a, b) => a.total - b.total);

      const qtyByProduct = {};
      const valueByProduct = {};
      sales.forEach(s => {
        const pid = Number(s.product_id);
        qtyByProduct[pid] = (qtyByProduct[pid] || 0) + (Number(s.qty) || 0);
        valueByProduct[pid] = (valueByProduct[pid] || 0) + (Number(s.total_amount) || 0);
      });
      const moverRows = products.map((p, idx) => ({
        name: p['Product Name'] || p.name || '',
        qty_sold: qtyByProduct[idx + 1] || 0,
        value: valueByProduct[idx + 1] || 0,
      }));
      const fastMovers = moverRows
        .filter(r => r.qty_sold > 0)
        .sort((a, b) => b.qty_sold - a.qty_sold)
        .slice(0, 10);
      // SQLite's slow-mover rows carry only name + qty_sold — strip the value
      // key here so the report shapes stay byte-identical across backends.
      const slowMovers = moverRows
        .sort((a, b) => a.qty_sold - b.qty_sold || a.name.localeCompare(b.name))
        .slice(0, 10)
        .map(({ name, qty_sold }) => ({ name, qty_sold }));

      const summary = {
        total_products: products.filter(isProductActive).length,
        total_stock: (inv.items || []).reduce((sum, it) => sum + (it.total || 0), 0),
        total_sales: sales.reduce((sum, s) => sum + (Number(s.total_amount) || 0), 0),
        transactions: sales.length,
        // Real customers only: registered accounts that have placed an order.
        // The seeded sales ledger's customer_name strings (Juan, Maria, Paolo…)
        // are walk-in payers, NOT accounts, so a distinct-name count reported
        // people who don't exist anywhere in the system.
        customers_served: (() => {
          const accountIds = new Set(orders.map(o => Number(o.user_id)).filter(id => Number.isFinite(id) && id > 0));
          const customers = new Set(users.filter(u => u.role === 'customer' && accountIds.has(Number(u.id))));
          return customers.size;
        })(),
        // Customers who actually paid for something — distinct names from the
        // sales ledger, regardless of whether they registered.
        customers_paid: new Set(sales.map(s => s.customer_name).filter(Boolean)).size,
        // The account base: every registered customer account, ordered or
        // not — the "Total registered customers" KPI beside customers_served.
        customers_registered: users.filter(u => u.role === 'customer').length,
        pending_approvals: loadRows('adjustment', 'pending').length + loadRows('transfer', 'pending').length,
      };

      return sendJson(res, 200, {
        generated_at,
        days,
        range: { from, to },
        dailySales,
        stockByLocation,
        orderStatusSummary,
        lowStock,
        fastMovers,
        slowMovers,
        summary,
      });
    });
  }

  // ================= ORDER INQUIRIES =================

  const parseOrderArray = (value) => {
    try { const parsed = typeof value === 'string' ? JSON.parse(value) : value; return Array.isArray(parsed) ? parsed : []; }
    catch { return []; }
  };
  const orderOwner = (req, order) => {
    if (ADMIN_TIER.includes(req.user.role)) return true;
    const owner = users.find((u) => Number(u.id) === Number(req.user.id));
    return Number(order.user_id) === Number(req.user.id) ||
      Boolean(owner && String(order.customer_email || '').toLowerCase() === String(owner.email || '').toLowerCase());
  };
  const privateProofFreeOrder = (order) => ({
    ...order,
    payment_records: JSON.stringify(parseOrderArray(order.payment_records).map(({ proof_data, ...row }) => ({
      ...row,
      proof_available: Boolean(proof_data),
    }))),
    return_requests: JSON.stringify(parseOrderArray(order.return_requests).map(({ proof_data, ...row }) => row)),
  });
  const validOrderProof = (value) => {
    if (typeof value !== 'string') return false;
    const match = value.match(/^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/);
    if (!match || match[2].length > 900000) return false;
    const bytes = Buffer.from(match[2], 'base64');
    if (!bytes.length || bytes.length > 650000) return false;
    if (match[1] === 'png') return bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    if (match[1] === 'jpeg') return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[bytes.length - 2] === 0xff && bytes[bytes.length - 1] === 0xd9;
    return bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP';
  };
  const orderTotalDue = (order) => Math.round((Number(order.estimated_cost || 0) + Number(order.delivery_fee || 0)) * 100) / 100;
  const reserveOrderStock = (order, now) => {
    const inventory = getInventory();
    const stockRows = [];
    for (const item of inventory.items || []) {
      if (!item.product) continue;
      for (const [index, location] of (inventory.locations || []).entries()) {
        stockRows.push({ product_id: Number(item.product.id), location_id: index + 1, quantity: Number(item.locations && item.locations[location]) || 0 });
      }
    }
    const plan = planStockReservation(parseOrderArray(order.products), stockRows);
    if (plan.error) return plan;
    const movements = readJSON(movementsFile) || [];
    const allocations = [];
    for (const allocation of plan.allocations) {
      const item = inventory.items.find((row) => row.product && Number(row.product.id) === allocation.product_id);
      const locationName = inventory.locations[allocation.location_id - 1];
      if (!item || !locationName || (Number(item.locations[locationName]) || 0) < allocation.qty) return { error: 'Stock changed while the order was being confirmed' };
      item.locations[locationName] = (Number(item.locations[locationName]) || 0) - allocation.qty;
      item.total = Object.values(item.locations).reduce((sum, qty) => sum + (Number(qty) || 0), 0);
      const lotManifest = consumeLots(allocation.product_id, allocation.location_id, allocation.qty);
      allocations.push({ ...allocation, lot_manifest: lotManifest });
      movements.push({
        id: movements.reduce((max, row) => Math.max(max, Number(row.id) || 0), 0) + 1,
        product_id: allocation.product_id, qty: allocation.qty, type: 'stock-out',
        src_location: allocation.location_id, dst_location: null,
        notes: `Reserved for customer order inquiry #${order.id}`, created_at: now, user: 'order-reservation',
      });
      upsertLowStockAlert(allocation.product_id, allocation.location_id, item.locations[locationName]);
    }
    writeJSON(inventoryFile, inventory);
    writeJSON(movementsFile, movements);
    cache.invalidate('inventory');
    return { allocations };
  };
  const releaseOrderStock = (order, now) => {
    const inventory = getInventory();
    const movements = readJSON(movementsFile) || [];
    for (const allocation of parseOrderArray(order.reservation_details)) {
      const item = inventory.items.find((row) => row.product && Number(row.product.id) === Number(allocation.product_id));
      const locationName = inventory.locations[Number(allocation.location_id) - 1];
      if (!item || !locationName) continue;
      item.locations[locationName] = (Number(item.locations[locationName]) || 0) + Number(allocation.qty || 0);
      item.total = Object.values(item.locations).reduce((sum, qty) => sum + (Number(qty) || 0), 0);
      const manifest = parseOrderArray(allocation.lot_manifest);
      if (manifest.length) manifest.forEach((lot) => recordLot(Number(allocation.product_id), Number(allocation.location_id), Number(lot.qty), now, lot.expiry_date));
      else recordLot(Number(allocation.product_id), Number(allocation.location_id), Number(allocation.qty), now, null);
      movements.push({
        id: movements.reduce((max, row) => Math.max(max, Number(row.id) || 0), 0) + 1,
        product_id: Number(allocation.product_id), qty: Number(allocation.qty), type: 'stock-in',
        src_location: null, dst_location: Number(allocation.location_id),
        notes: `Released reservation for customer order inquiry #${order.id}`, created_at: now, user: 'order-reservation',
      });
      upsertLowStockAlert(Number(allocation.product_id), Number(allocation.location_id), item.locations[locationName]);
    }
    writeJSON(inventoryFile, inventory);
    writeJSON(movementsFile, movements);
    cache.invalidate('inventory');
  };

  if (req.method === 'GET' && url.split('?')[0] === '/api/order-inquiries/policy') {
    return requireAuth(req, res, false, (req, res) => {
      const active = currentOrderTerms();
      const account = users.find((user) => Number(user.id) === Number(req.user.id));
      const existingCustomer = customers.find((customer) => Number(customer.user_id) === Number(req.user.id)) ||
        (account && customers.find((customer) => customer.user_id == null && String(customer.email || '').toLowerCase() === String(account.email || '').toLowerCase()));
      return sendJson(res, 200, {
        demo_company_rules: SYLVER_POLICY_DEMO,
        credit_eligible: Boolean(SYLVER_POLICY_DEMO && existingCustomer),
        terms_version: active.version,
        terms: active.terms,
        ...(SYLVER_POLICY_DEMO ? availableOrderTerms() : {}),
      });
    });
  }

  // What this customer may still buy of every limited product.
  if (req.method === 'GET' && url.split('?')[0] === '/api/order-inquiries/purchase-limits') {
    return requireAuth(req, res, false, (req, res) => {
      const account = users.find((user) => Number(user.id) === Number(req.user.id));
      const email = account && account.email ? String(account.email) : '';
      const products = readJSON(productsFile) || [];
      const orders = readJSON(orderFile) || [];
      const nowMs = Date.now();
      const limits = [];
      products.forEach((row, index) => {
        const product = { ...row, id: index + 1 };
        if (!isProductActive(row)) return;
        const limit = limitOf(product);
        if (!limit) return;
        const used = usedUnits(orders, product.id, {
          customer: { user_id: req.user.id, email },
          period: limit.period,
          nowMs,
        });
        limits.push({
          product_id: product.id,
          name: product['Product Name'] || product.name,
          max: limit.max,
          scope: limit.scope,
          period: limit.period,
          used,
          remaining: limit.scope === 'per_order' ? limit.max : Math.max(0, limit.max - used),
        });
      });
      return sendJson(res, 200, { limits });
    });
  }

  if (req.method === 'GET' && url.split('?')[0] === '/api/order-inquiries') {
    return requireAuth(req, res, false, (req, res) => {
      const parsed = new URL(url, 'http://localhost');
      const page = parsed.searchParams.get('page');
      const limit = parsed.searchParams.get('limit');
      const status = parsed.searchParams.get('status');
      let orders = (readJSON(orderFile) || []).map(privateProofFreeOrder);
      // Normalize so every row carries customer_phone (null when absent) — the
      // SQLite backend always returns the column, and the contract suites assert
      // identical shapes, so an old row without the key would break parity.
      orders = orders.map(o => ({
        ...o,
        customer_phone: o.customer_phone === undefined || o.customer_phone === '' ? null : o.customer_phone,
        // Firestore stores null as '' — normalize back; payment_method defaults to
        // 'cod' for rows created before checkout existed (SQLite parity).
        delivery_address: o.delivery_address === undefined || o.delivery_address === '' ? null : o.delivery_address,
        delivery_booking_reference: o.delivery_booking_reference === undefined || o.delivery_booking_reference === '' ? null : o.delivery_booking_reference,
        delivery_booking_url: o.delivery_booking_url === undefined || o.delivery_booking_url === '' ? null : o.delivery_booking_url,
        delivery_booked_at: o.delivery_booked_at === undefined || o.delivery_booked_at === '' ? null : o.delivery_booked_at,
        payment_method: o.payment_method === undefined || o.payment_method === '' ? 'cod' : o.payment_method,
        // Payment step (SQLite parity): status defaults to 'unpaid' for rows
        // created before checkout payment existed; reference/url/qr are null.
        payment_status: o.payment_status === undefined || o.payment_status === '' ? 'unpaid' : o.payment_status,
        payment_reference: o.payment_reference === undefined || o.payment_reference === '' ? null : o.payment_reference,
        payment_url: o.payment_url === undefined || o.payment_url === '' ? null : o.payment_url,
        payment_qr: o.payment_qr === undefined || o.payment_qr === '' ? null : o.payment_qr,
        payment_provider: o.payment_provider === undefined || o.payment_provider === '' ? null : o.payment_provider,
        // Ownership + progress timeline (SQLite parity): user_id is an integer
        // (null when the order predates account stamping), status_history is the
        // JSON status-timeline string (null when the row predates tracking).
        user_id: o.user_id === undefined || o.user_id === null || o.user_id === '' ? null : Number(o.user_id),
        // Cancellation detail (SQLite parity): the note and the refund marker
        // read back as null for an order that was never cancelled.
        cancellation_note: o.cancellation_note === undefined || o.cancellation_note === '' ? null : o.cancellation_note,
        refund_status: o.refund_status === undefined || o.refund_status === '' ? null : o.refund_status,
        status_history: o.status_history === undefined || o.status_history === '' ? null : o.status_history,
        // Order lifecycle (SQLite parity): rows created before these fields
        // existed read back as a pickup with no reason, which is the truth for
        // them — the column default is 'pickup' on SQLite.
        fulfillment_method:
          o.fulfillment_method === undefined || o.fulfillment_method === '' ? 'pickup' : o.fulfillment_method,
        fulfillment_location_id:
          o.fulfillment_location_id === undefined || o.fulfillment_location_id === null || o.fulfillment_location_id === ''
            ? null
            : Number(o.fulfillment_location_id),
        inventory_committed_at:
          o.inventory_committed_at === undefined || o.inventory_committed_at === '' ? null : o.inventory_committed_at,
        rejection_reason: o.rejection_reason === undefined || o.rejection_reason === '' ? null : o.rejection_reason,
        cancelled_at: o.cancelled_at === undefined || o.cancelled_at === '' ? null : o.cancelled_at,
        cancellation_reason:
          o.cancellation_reason === undefined || o.cancellation_reason === '' ? null : o.cancellation_reason,
      }));
      // Per-account scoping: admins see every inquiry; customers only their own
      // (user_id match, with a legacy fallback to the account's email so orders
      // placed before ownership was stamped still appear in history).
      if (!ADMIN_TIER.includes(req.user.role)) {
        const owner = users.find(u => u.id === req.user.id);
        const myEmail = ((owner && owner.email) || '').toLowerCase();
        orders = orders.filter(
          o => Number(o.user_id) === req.user.id || (o.customer_email || '').toLowerCase() === myEmail,
        );
      }
      if (status) orders = orders.filter(o => o.status === status);
      // Parse + normalize the stored line items into a `products_detail` array
      // (SQLite parity): every row exposes per-line prices the client can render
      // without re-parsing the products JSON itself.
      orders = orders.map(o => ({
        ...o,
        products_detail: (() => {
          try {
            const parsed = JSON.parse(o.products || '[]');
            return Array.isArray(parsed) ? parsed : [];
          } catch {
            return [];
          }
        })(),
      }));
      if (page !== null || limit !== null) {
        const pageNum = Math.max(1, parseInt(page, 10) || 1);
        const limitNum = Math.min(MAX_PAGE_SIZE, Math.max(1, parseInt(limit, 10) || DEFAULT_PAGE_SIZE));
        const offset = (pageNum - 1) * limitNum;
        return sendJson(res, 200, {
          data: orders.slice(offset, offset + limitNum),
          pagination: {
            page: pageNum,
            limit: limitNum,
            total: orders.length,
            totalPages: Math.ceil(orders.length / limitNum),
          },
        });
      }
      return sendJson(res, 200, orders);
    });
  }

  if (req.method === 'PUT' && isParamPath(url, 'api/order-inquiries', 3)) {
    const id = Number(url.split('?')[0].split('/').pop());
    return requireAuth(req, res, true, (req, res) => {
      return parseBody(req, (err, obj) => {
        if (err) return bodyError(res, err);
        const orders = readJSON(orderFile) || [];
        const order = orders.find(o => o.id === id);
        if (!order) return sendJson(res, 404, { error: 'Order inquiry not found' });
        const updatedStatus = obj.status || order.status;
        // Shared lifecycle rules (catalog-orders/inquiry-lifecycle): which
        // statuses are assignable here, which transitions are legal, and the
        // mandatory rejection reason.
        const refusal = checkStatusChange({ from: order.status, to: updatedStatus, companyDemo: SYLVER_POLICY_DEMO });
        if (refusal) return sendJson(res, refusal.status, { error: refusal.error });
        const orderLines = parseOrderArray(order.products);
        const hasCatalogLineIds = orderLines.length > 0 && orderLines.every((line) => line && typeof line === 'object' && Number.isInteger(Number(line.id)) && Number(line.id) > 0);
        const needsCompanyReservation = !order.inventory_reserved_at && (
          (updatedStatus === 'preparing' && (SYLVER_POLICY_DEMO || hasCatalogLineIds)) ||
          (SYLVER_POLICY_DEMO && updatedStatus === 'approved')
        );
        const mustCommitStock = !SYLVER_POLICY_DEMO && ['fulfilled', 'delivered'].includes(updatedStatus) && !order.inventory_committed_at;
        let fulfillmentPlan = null;
        let fulfillmentLocationId = null;
        let deliveryFee = Number(order.delivery_fee) || 0;
        let deliverySchedule = order.delivery_schedule || null;
        if (SYLVER_POLICY_DEMO && updatedStatus === 'approved' && order.fulfillment_method === 'courier') {
          if (obj.delivery_fee !== undefined) {
            if (!Number.isFinite(Number(obj.delivery_fee)) || Number(obj.delivery_fee) < 0) {
              return sendJson(res, 400, { error: 'Delivery fee must be a non-negative amount' });
            }
            deliveryFee = Math.round(Number(obj.delivery_fee) * 100) / 100;
          }
          if (obj.delivery_schedule !== undefined) {
            if (typeof obj.delivery_schedule !== 'string' || !obj.delivery_schedule.trim() || obj.delivery_schedule.trim().length > 200) {
              return sendJson(res, 400, { error: 'Delivery schedule must contain 1–200 characters' });
            }
            deliverySchedule = obj.delivery_schedule.trim();
          }
        }
        if (['fulfilled', 'delivered'].includes(updatedStatus) && order.fulfillment_method === 'courier' && order.payment_status !== 'paid') {
          return sendJson(res, 409, { error: 'Courier delivery must be paid and verified before dispatch' });
        }
        if (!SYLVER_POLICY_DEMO && updatedStatus === 'preparing' && ['qrph', 'gcash', 'bank_transfer', 'other'].includes(order.payment_method) && order.payment_status !== 'paid') {
          return sendJson(res, 409, { error: 'Verify payment before preparing this order' });
        }
        if (!SYLVER_POLICY_DEMO && updatedStatus === 'rejected' && order.payment_status === 'paid') {
          return sendJson(res, 409, { error: 'This order is paid. Arrange a refund with the store before rejecting it.' });
        }
        const approvedCredit = order.payment_method === 'credit' && parseOrderArray(order.payment_records).some((record) => record.type === 'credit_approval' && record.status === 'approved');
        if (SYLVER_POLICY_DEMO && updatedStatus === 'delivered' && order.payment_status !== 'paid' && !approvedCredit) {
          return sendJson(res, 409, { error: 'Record and verify the full payment before marking the order delivered' });
        }
        if (mustCommitStock) {
          if (['gcash', 'bank_transfer', 'qrph', 'other', 'card'].includes(order.payment_method) && order.payment_status !== 'paid') {
            return sendJson(res, 409, { error: 'Payment must be verified before this inquiry can be fulfilled' });
          }
          if (order.inventory_reserved_at) {
            const allocations = parseOrderArray(order.reservation_details);
            if (!allocations.length) return sendJson(res, 409, { error: 'The reserved stock record is incomplete. Contact an administrator before fulfilling this order.' });
            const locations = [...new Set(allocations.map((allocation) => Number(allocation.location_id)))];
            fulfillmentLocationId = locations.length === 1 ? locations[0] : null;
          } else {
            const inventory = getInventory();
            let lines = [];
            try { lines = JSON.parse(order.products || '[]'); } catch {}
            const catalog = readJSON(productsFile) || [];
            const findProduct = (line) => {
              const byId = Number(line.id);
              if (Number.isInteger(byId) && byId > 0) {
                const p = catalog[byId - 1];
                return p && isProductActive(p) ? { id: byId, name: p['Product Name'] || p.name, price: p.Price || p.price || 0 } : null;
              }
              const name = String(line.name || '').trim().toLowerCase();
              const index = catalog.findIndex((p) => isProductActive(p) && String(p['Product Name'] || p.name || '').trim().toLowerCase() === name);
              const p = index >= 0 ? catalog[index] : null;
              return p ? { id: index + 1, name: p['Product Name'] || p.name, price: p.Price || p.price || 0 } : null;
            };
            const requestedLocationId = obj.location_id;
            if (requestedLocationId !== undefined && requestedLocationId !== null && requestedLocationId !== '') {
              const locationId = Number(requestedLocationId);
              const locationName = inventory.locations[locationId - 1];
              if (!Number.isInteger(locationId) || locationId < 1 || !locationName) {
                return sendJson(res, 400, { error: 'Choose a valid stock location before fulfilling this order' });
              }
              const singleLocationPlan = planOrderFulfillment(lines, locationId, {
                findProduct,
                getAvailable: (productId) => {
                  const item = inventory.items.find((i) => i.product && Number(i.product.id) === Number(productId));
                  return item ? Number(item.locations[locationName]) || 0 : 0;
                },
              });
              if (!singleLocationPlan.error) {
                fulfillmentPlan = {
                  plan: singleLocationPlan.plan.map((line) => ({ ...line, total_amount: line.qty * line.unit_price })),
                  allocations: singleLocationPlan.plan.map((line) => ({ ...line, location_id: locationId })),
                };
                fulfillmentLocationId = locationId;
              } else {
                fulfillmentPlan = singleLocationPlan;
              }
            } else {
              const preferredLocations = (inventory.locations || [])
                .map((name, index) => ({ name, id: index + 1 }))
                .sort((a, b) => Number(b.name.trim().toLowerCase() === 'showroom') - Number(a.name.trim().toLowerCase() === 'showroom') || a.id - b.id);
              fulfillmentPlan = planAutomaticOrderFulfillment(lines, {
                findProduct,
                getStockRows: (ids) => ids.flatMap((productId) => preferredLocations.map((location) => {
                  const item = inventory.items.find((row) => row.product && Number(row.product.id) === Number(productId));
                  return { product_id: productId, location_id: location.id, quantity: item ? Number(item.locations[location.name]) || 0 : 0 };
                })),
              });
              const allocatedLocations = [...new Set((fulfillmentPlan.allocations || []).map((allocation) => Number(allocation.location_id)))];
              fulfillmentLocationId = allocatedLocations.length === 1 ? allocatedLocations[0] : null;
            }
            if (fulfillmentPlan.error) {
              return sendJson(res, fulfillmentPlan.product_id ? 409 : 400, {
                error: fulfillmentPlan.error,
                ...(fulfillmentPlan.product_id ? { available: fulfillmentPlan.available, requested: fulfillmentPlan.requested, product_id: fulfillmentPlan.product_id } : {}),
              });
            }
          }
        }
        let rejectionReason = order.rejection_reason || null;
        if (updatedStatus === 'rejected') {
          const reason = normalizeReason(obj.rejection_reason ?? obj.reason, {
            required: true,
            field: 'rejection_reason',
          });
          if (reason.error) {
            return sendJson(res, 400, { error: 'Validation failed', details: [reason.error] });
          }
          rejectionReason = reason.value;
        }
        // Progress timeline (Shopee-style): append the new status with a
        // timestamp; seed the 'placed' event from created_at when the row
        // predates status tracking so the mobile card never shows a gap.
        const { history } = appendStatusEvent(order.status_history, {
          status: updatedStatus,
          at: new Date().toISOString(),
          by: req.user.id,
          reason: updatedStatus === 'rejected' ? rejectionReason : null,
          created_at: order.created_at,
          current_status: order.status,
        });
        if (needsCompanyReservation) {
          const reserved = reserveOrderStock(order, new Date().toISOString());
          if (reserved.error) return sendJson(res, 409, { error: reserved.error, ...(reserved.product_id ? { product_id: reserved.product_id, requested: reserved.requested, available: reserved.available } : {}) });
          order.inventory_reserved_at = new Date().toISOString();
          order.reservation_details = JSON.stringify(reserved.allocations);
        }
        if (updatedStatus === 'rejected' && order.inventory_reserved_at) {
          const now = new Date().toISOString();
          releaseOrderStock(order, now);
          order.inventory_reserved_at = null;
          order.reservation_details = null;
        }
        if (mustCommitStock) {
          const now = new Date().toISOString();
          if (order.inventory_reserved_at) {
            for (const allocation of parseOrderArray(order.reservation_details)) {
              const qty = Number(allocation.qty) || 0;
              const unitPrice = Number(allocation.unit_price) || 0;
              salesTransactions.push({
                id: nextSaleId++, product_id: Number(allocation.product_id), qty, unit_price: unitPrice,
                total_amount: Number(allocation.net_total) || qty * unitPrice, transaction_date: now,
                customer_name: order.customer_name || 'customer', customer_id: order.customer_id || null,
                order_inquiry_id: order.id,
              });
            }
          } else {
            const inventory = getInventory();
            const movements = readJSON(movementsFile) || [];
            for (const line of fulfillmentPlan.plan) {
              const qty = Number(line.qty);
              const unitPrice = Number(line.unit_price) || 0;
              salesTransactions.push({
                id: nextSaleId++,
                product_id: line.product_id,
                qty,
                unit_price: unitPrice,
                total_amount: line.total_amount ?? qty * unitPrice,
                transaction_date: now,
                customer_name: order.customer_name || 'customer',
                customer_id: order.customer_id || null,
                order_inquiry_id: order.id,
              });
            }
            for (const allocation of fulfillmentPlan.allocations) {
              const item = inventory.items.find((i) => i.product && Number(i.product.id) === Number(allocation.product_id));
              const locationId = Number(allocation.location_id);
              const locationName = inventory.locations[locationId - 1];
              if (item) {
                item.locations[locationName] = (Number(item.locations[locationName]) || 0) - Number(allocation.qty);
                item.total = Object.values(item.locations).reduce((sum, value) => sum + (Number(value) || 0), 0);
                consumeLots(allocation.product_id, locationId, allocation.qty);
                upsertLowStockAlert(allocation.product_id, locationId, item.locations[locationName]);
              }
              movements.push({
                id: movements.reduce((max, row) => Math.max(max, Number(row.id) || 0), 0) + 1,
                product_id: allocation.product_id,
                qty: allocation.qty,
                type: 'stock-out',
                src_location: allocation.location_id,
                dst_location: null,
                notes: `Customer order inquiry #${order.id} fulfilled`,
                created_at: now,
                user: req.user.username || 'admin',
              });
            }
            writeJSON(inventoryFile, inventory);
            writeJSON(movementsFile, movements);
            cache.invalidate('inventory');
          }
          if (useFirestore || useSupabase) writeJSON('@sales', salesTransactions);
          order.fulfillment_location_id = fulfillmentLocationId;
          order.inventory_committed_at = now;
        }
        if (SYLVER_POLICY_DEMO && updatedStatus === 'delivered' && !order.sale_committed_at) {
          for (const allocation of parseOrderArray(order.reservation_details)) {
            const unitPrice = Number(allocation.unit_price) || 0;
            salesTransactions.push({
              id: nextSaleId++, product_id: Number(allocation.product_id), qty: Number(allocation.qty),
              unit_price: unitPrice, total_amount: Number(allocation.net_total) || Math.round(unitPrice * Number(allocation.qty) * 100) / 100,
              transaction_date: new Date().toISOString(), customer_name: order.customer_name || 'customer',
              customer_id: order.customer_id || null, order_inquiry_id: order.id,
            });
          }
          if (useFirestore || useSupabase) writeJSON('@sales', salesTransactions);
          order.sale_committed_at = new Date().toISOString();
        }
        order.status = updatedStatus;
        order.status_history = JSON.stringify(history);
        order.rejection_reason = rejectionReason;
        if (SYLVER_POLICY_DEMO && updatedStatus === 'approved' && order.fulfillment_method === 'courier') {
          order.delivery_fee = deliveryFee;
          order.delivery_schedule = deliverySchedule;
        }
        writeJSON(orderFile, orders);
        cache.invalidate('inventory');
        if (updatedStatus !== 'pending') notifyInquiryStatus(order, updatedStatus);
        return sendJson(res, 200, { ok: true, message: `Inquiry ${updatedStatus}` });
      });
    });
  }

  if (req.method === 'PUT' && /^\/api\/order-inquiries\/\d+\/delivery-booking$/.test(url.split('?')[0])) {
    const id = Number(url.split('?')[0].split('/')[3]);
    return requireAuth(req, res, false, (req, res) => parseBody(req, (err, obj) => {
      if (err) return bodyError(res, err);
      const orders = readJSON(orderFile) || [];
      const order = orders.find((row) => Number(row.id) === id);
      if (!order) return sendJson(res, 404, { error: 'Order inquiry not found' });
      if (!orderOwner(req, order)) return sendJson(res, 403, { error: 'Not your inquiry' });
      if (order.fulfillment_method !== 'courier') return sendJson(res, 409, { error: 'Lalamove booking details are only available for courier orders' });
      if (order.status !== 'fulfilled') return sendJson(res, 409, { error: 'You can add Lalamove booking details after the store marks the order ready for courier pickup' });

      const booking = normalizeDeliveryBooking(obj);
      if (booking.error) return sendJson(res, 400, { error: booking.error });

      const unchanged = order.delivery_booking_reference === booking.reference && (order.delivery_booking_url || null) === booking.url;
      const now = unchanged && order.delivery_booked_at ? order.delivery_booked_at : new Date().toISOString();
      order.delivery_booking_reference = booking.reference;
      order.delivery_booking_url = booking.url;
      order.delivery_booked_at = now;
      writeJSON(orderFile, orders);
      if (!unchanged) audit('inquiry.delivery_booking_submitted', { userId: req.user.id, inquiryId: id });
      return sendJson(res, 200, {
        ok: true,
        delivery_booking: { reference: booking.reference, url: booking.url, booked_at: now },
      });
    }));
  }

  // Customer-initiated cancellation (SQLite parity). Same rules, same order of
  // checks, same response shape: authenticate, authorize (own inquiry or admin
  // tier), then the shared lifecycle guard.
  if (req.method === 'POST' && /^\/api\/order-inquiries\/\d+\/cancel$/.test(url.split('?')[0])) {
    const id = Number(url.split('?')[0].split('/')[3]);
    return requireAuth(req, res, false, (req, res) => {
      return parseBody(req, (err, obj) => {
        if (err) return bodyError(res, err);
        const orders = readJSON(orderFile) || [];
        const order = orders.find(o => o.id === id);
        if (!order) return sendJson(res, 404, { error: 'Order inquiry not found' });
        if (!ADMIN_TIER.includes(req.user.role)) {
          const owner = users.find(u => u.id === req.user.id);
          const mine =
            Number(order.user_id) === Number(req.user.id) ||
            (owner &&
              String(order.customer_email || '').toLowerCase() === String(owner.email || '').toLowerCase());
          if (!mine) return sendJson(res, 403, { error: 'Not your inquiry' });
        }
        const verdict = checkCancellation({ from: order.status, fulfillment_method: order.fulfillment_method, companyDemo: SYLVER_POLICY_DEMO });
        if (verdict && verdict.alreadyCancelled) {
          return sendJson(res, 200, {
            ok: true,
            message: 'Inquiry cancelled',
            cancelled_at: order.cancelled_at || null,
            cancellation_reason: order.cancellation_reason || null,
            cancellation_note: order.cancellation_note || null,
            refund_status: order.refund_status || null,
          });
        }
        if (verdict) return sendJson(res, verdict.status, { error: verdict.error });
        // Reason required, from the shared list; "Other" needs an explanation.
        const cancellation = normalizeCancellation({
          reason: obj.cancellation_reason ?? obj.reason,
          note: obj.cancellation_note ?? obj.note,
        });
        if (cancellation.error) {
          return sendJson(res, 400, { error: 'Validation failed', details: [cancellation.error] });
        }
        const now = new Date().toISOString();
        const { history } = appendStatusEvent(order.status_history, {
          status: 'cancelled',
          at: now,
          by: req.user.id,
          reason: cancellation.value,
          created_at: order.created_at,
          current_status: order.status,
        });
        // Money already collected is marked for refund review, not kept silently
        // and not a reason to refuse the cancellation.
        const paid = order.payment_status === 'paid' || Number(order.amount_paid) > 0;
        order.status = 'cancelled';
        order.status_history = JSON.stringify(history);
        order.cancelled_at = now;
        order.cancellation_reason = cancellation.value;
        order.cancellation_note = cancellation.note;
        if (paid) order.refund_status = 'review';
        if (order.inventory_reserved_at) {
          releaseOrderStock(order, now);
          order.inventory_reserved_at = null;
          order.reservation_details = null;
        }
        writeJSON(orderFile, orders);
        cache.invalidate('inventory');
        notifyInquiryStatus(order, 'cancelled');
        return sendJson(res, 200, {
          ok: true,
          message: 'Inquiry cancelled',
          cancelled_at: now,
          cancellation_reason: cancellation.value,
          cancellation_note: cancellation.note,
          refund_status: order.refund_status || null,
        });
      });
    });
  }

  if (req.method === 'POST' && /^\/api\/order-inquiries\/\d+\/change-request$/.test(url.split('?')[0])) {
    const id = Number(url.split('?')[0].split('/')[3]);
    return requireAuth(req, res, false, (req, res) => parseBody(req, (err, obj) => {
      if (err) return bodyError(res, err);
      if (!SYLVER_POLICY_DEMO) return sendJson(res, 404, { error: 'Not found' });
      const orders = readJSON(orderFile) || [];
      const order = orders.find((row) => Number(row.id) === id);
      if (!order) return sendJson(res, 404, { error: 'Order inquiry not found' });
      if (!orderOwner(req, order)) return sendJson(res, 403, { error: 'Not your inquiry' });
      if (!['pending', 'approved', 'preparing'].includes(order.status)) return sendJson(res, 409, { error: 'Changes can only be requested while the order is under review or preparation' });
      const message = String(obj.message || '').trim();
      if (!message || message.length > 1000) return sendJson(res, 400, { error: 'Enter a change request up to 1000 characters' });
      let current = null;
      try { current = JSON.parse(order.change_request || 'null'); } catch {}
      if (current && current.status === 'pending') return sendJson(res, 409, { error: 'A change request is already awaiting review' });
      const request = { id: crypto.randomUUID(), message: sanitizeObject(message), status: 'pending', requested_at: new Date().toISOString() };
      order.change_request = JSON.stringify(request);
      writeJSON(orderFile, orders);
      return sendJson(res, 201, { ok: true, change_request: request });
    }));
  }

  if (req.method === 'PUT' && /^\/api\/order-inquiries\/\d+\/change-request$/.test(url.split('?')[0])) {
    const id = Number(url.split('?')[0].split('/')[3]);
    return requireAuth(req, res, true, (req, res) => parseBody(req, (err, obj) => {
      if (err) return bodyError(res, err);
      if (!SYLVER_POLICY_DEMO) return sendJson(res, 404, { error: 'Not found' });
      const orders = readJSON(orderFile) || [];
      const order = orders.find((row) => Number(row.id) === id);
      if (!order) return sendJson(res, 404, { error: 'Order inquiry not found' });
      let request = null;
      try { request = JSON.parse(order.change_request || 'null'); } catch {}
      if (!request || request.status !== 'pending') return sendJson(res, 409, { error: 'There is no pending change request to review' });
      if (!['accepted', 'declined'].includes(obj.decision)) return sendJson(res, 400, { error: 'decision must be accepted or declined' });
      request.status = obj.decision;
      request.reviewed_at = new Date().toISOString();
      request.reviewed_by = req.user.id;
      request.response = sanitizeObject(String(obj.response || '').trim()).slice(0, 500);
      order.change_request = JSON.stringify(request);
      writeJSON(orderFile, orders);
      return sendJson(res, 200, { ok: true, change_request: request });
    }));
  }

  if (req.method === 'POST' && /^\/api\/order-inquiries\/\d+\/return-requests$/.test(url.split('?')[0])) {
    const id = Number(url.split('?')[0].split('/')[3]);
    return requireAuth(req, res, false, (req, res) => parseBodyWithLimit(req, 1024 * 1024, (err, obj) => {
      if (err) return bodyError(res, err);
      if (!SYLVER_POLICY_DEMO) return sendJson(res, 404, { error: 'Not found' });
      const orders = readJSON(orderFile) || [];
      const order = orders.find((row) => Number(row.id) === id);
      if (!order) return sendJson(res, 404, { error: 'Order inquiry not found' });
      if (!orderOwner(req, order)) return sendJson(res, 403, { error: 'Not your inquiry' });
      if (order.status !== 'delivered') return sendJson(res, 409, { error: 'Returns can be requested after delivery' });
      const delivered = [...parseOrderArray(order.status_history)].reverse().find((event) => event.status === 'delivered');
      const deliveredAt = Date.parse(delivered && delivered.at || '');
      if (!Number.isFinite(deliveredAt) || Date.now() - deliveredAt > 24 * 60 * 60 * 1000 || deliveredAt > Date.now()) return sendJson(res, 409, { error: 'The 24-hour return-report window has passed' });
      const reasons = ['incorrect', 'damaged', 'defective', 'discrepancy'];
      if (!reasons.includes(obj.reason)) return sendJson(res, 400, { error: `reason must be one of ${reasons.join(', ')}` });
      const message = String(obj.message || '').trim();
      if (message.length > 1000) return sendJson(res, 400, { error: 'message must be at most 1000 characters' });
      if (!validOrderProof(obj.proof_data)) return sendJson(res, 400, { error: 'Attach a PNG, JPEG, or WebP photo up to 650 KB' });
      const requests = parseOrderArray(order.return_requests);
      if (requests.some((row) => row.status === 'pending')) return sendJson(res, 409, { error: 'A return request is already under review' });
      const request = { id: crypto.randomUUID(), reason: obj.reason, message: sanitizeObject(message), proof_data: obj.proof_data, status: 'pending', requested_at: new Date().toISOString() };
      requests.push(request);
      order.return_requests = JSON.stringify(requests);
      writeJSON(orderFile, orders);
      const { proof_data, ...publicRequest } = request;
      return sendJson(res, 201, { ok: true, return_request: publicRequest });
    }));
  }

  if (req.method === 'GET' && /^\/api\/order-inquiries\/\d+\/return-proof$/.test(url.split('?')[0])) {
    const id = Number(url.split('?')[0].split('/')[3]);
    return requireAuth(req, res, false, (req, res) => {
      if (!SYLVER_POLICY_DEMO) return sendJson(res, 404, { error: 'Not found' });
      const order = (readJSON(orderFile) || []).find((row) => Number(row.id) === id);
      if (!order) return sendJson(res, 404, { error: 'Order inquiry not found' });
      if (!orderOwner(req, order)) return sendJson(res, 403, { error: 'Not your inquiry' });
      const query = new URL(url, 'http://localhost').searchParams;
      const request = parseOrderArray(order.return_requests).find((row) => String(row.id) === query.get('request_id'));
      if (!request || !request.proof_data) return sendJson(res, 404, { error: 'No return photo is available' });
      return sendJson(res, 200, { return_request_id: request.id, proof_data: request.proof_data });
    });
  }

  if (req.method === 'PUT' && /^\/api\/order-inquiries\/\d+\/return-requests\/[^/]+$/.test(url.split('?')[0])) {
    const parts = url.split('?')[0].split('/');
    const id = Number(parts[3]);
    const requestId = parts[5];
    return requireAuth(req, res, true, (req, res) => parseBody(req, (err, obj) => {
      if (err) return bodyError(res, err);
      if (!SYLVER_POLICY_DEMO) return sendJson(res, 404, { error: 'Not found' });
      const orders = readJSON(orderFile) || [];
      const order = orders.find((row) => Number(row.id) === id);
      if (!order) return sendJson(res, 404, { error: 'Order inquiry not found' });
      const requests = parseOrderArray(order.return_requests);
      const request = requests.find((row) => String(row.id) === String(requestId));
      if (!request || request.status !== 'pending') return sendJson(res, 409, { error: 'There is no pending return request to review' });
      if (!['approved', 'declined'].includes(obj.decision)) return sendJson(res, 400, { error: 'decision must be approved or declined' });
      if (obj.decision === 'approved') {
        const amount = Number(obj.refund_amount);
        if (!Number.isFinite(amount) || amount < 0 || amount > Number(order.amount_paid || 0)) return sendJson(res, 400, { error: 'refund_amount must be between zero and the amount paid' });
        if (!['bank_transfer', 'original_method'].includes(obj.refund_method)) return sendJson(res, 400, { error: 'refund_method must be bank_transfer or original_method' });
        request.refund_amount = Math.round(amount * 100) / 100;
        request.refund_method = obj.refund_method;
        request.refund_status = 'recorded_demo_only';
      }
      request.status = obj.decision;
      request.reviewed_at = new Date().toISOString();
      request.reviewed_by = req.user.id;
      request.response = sanitizeObject(String(obj.response || '').trim()).slice(0, 500);
      order.return_requests = JSON.stringify(requests);
      writeJSON(orderFile, orders);
      const { proof_data, ...publicRequest } = request;
      return sendJson(res, 200, { ok: true, return_request: publicRequest });
    }));
  }

  if (req.method === 'POST' && url.split('?')[0] === '/api/order-inquiries') {
    return parseBody(req, async(err, obj) => {
      if (err) return bodyError(res, err);
      if (typeof obj.customer_name !== 'string' || typeof obj.customer_email !== 'string' || !obj.customer_name.trim() || !obj.customer_email.trim()) {
        return sendJson(res, 400, {
          error: 'Validation failed',
          details: ['customer_name and customer_email are required text fields'],
        });
      }
      // Sanitize user input to prevent XSS in stored data
      obj.customer_name = sanitizeObject(obj.customer_name).trim();
      obj.customer_email = String(obj.customer_email).trim().toLowerCase();
      if (obj.customer_name.length < 2 || obj.customer_name.length > 100) {
        return sendJson(res, 400, { error: 'Validation failed', details: ['customer_name must be 2–100 characters after trimming'] });
      }
      if (obj.customer_email.length > 100) {
        return sendJson(res, 400, { error: 'Validation failed', details: ['customer_email must be at most 100 characters'] });
      }
      if (!isValidEmail(obj.customer_email)) {
        return sendJson(res, 400, { error: 'Validation failed', details: ['customer_email must be a valid email address'] });
      }
      if (obj.customer_phone != null && typeof obj.customer_phone !== 'string') {
        return sendJson(res, 400, { error: 'Validation failed', details: ['customer_phone must be text'] });
      }
      obj.customer_phone = obj.customer_phone == null ? null : sanitizeObject(obj.customer_phone).trim() || null;
      if (obj.customer_phone && !isValidPhone(obj.customer_phone)) {
        return sendJson(res, 400, { error: 'Validation failed', details: ['customer_phone must be a valid phone number'] });
      }
      if (obj.delivery_address != null && typeof obj.delivery_address !== 'string') {
        return sendJson(res, 400, { error: 'Validation failed', details: ['delivery_address must be text'] });
      }
      if (obj.notes != null && typeof obj.notes !== 'string') {
        return sendJson(res, 400, { error: 'Validation failed', details: ['notes must be text'] });
      }
      obj.delivery_address = obj.delivery_address == null ? null : sanitizeObject(obj.delivery_address).trim() || null;
      obj.notes = obj.notes == null ? '' : sanitizeObject(obj.notes).trim();
      if (obj.notes.length > 1000) {
        return sendJson(res, 400, { error: 'Validation failed', details: ['notes must be at most 1000 characters'] });
      }
      if (obj.estimated_cost != null && (!Number.isFinite(Number(obj.estimated_cost)) || Number(obj.estimated_cost) < 0)) {
        return sendJson(res, 400, { error: 'Validation failed', details: ['estimated_cost must be a finite non-negative amount'] });
      }
      if (!Array.isArray(obj.products) || obj.products.length === 0) {
        return sendJson(res, 400, { error: 'Validation failed', details: ['Add at least one product to the inquiry'] });
      }
      if (obj.terms_accepted !== true) {
        return sendJson(res, 400, { error: 'Validation failed', details: ['You must accept the ordering terms before submitting'] });
      }
      const activeTerms = currentOrderTerms();
      if (obj.terms_version !== activeTerms.version) {
        return sendJson(res, 400, { error: 'Validation failed', details: ['terms_version is missing or out of date; review the current ordering terms'] });
      }
      // Validate quantities in line items (must be positive integers, max 10000)
      if (Array.isArray(obj.products)) {
        for (const item of obj.products) {
          if (typeof item === 'string') {
            const name = item.trim();
            if (!name || name.length > 200) return sendJson(res, 400, { error: 'Validation failed', details: ['product names must be 1–200 characters'] });
            continue; // Legacy line format, normalized below.
          }
          if (!item || typeof item !== 'object' || Array.isArray(item)) {
            return sendJson(res, 400, { error: 'Validation failed', details: ['each product must be a product line'] });
          }
          const lineName = item.name ?? item.product_name;
          if (lineName != null && (typeof lineName !== 'string' || !lineName.trim() || lineName.trim().length > 200)) {
            return sendJson(res, 400, { error: 'Validation failed', details: ['product names must be 1–200 characters'] });
          }
          // Same line-id rule as the SQLite backend: `product_id` is accepted
          // as the alias older checkout clients send, and a line with no id
          // and no name can never match the catalog, so it is refused here
          // rather than stored as an order that cannot be fulfilled.
          const lineId = item.id ?? item.product_id;
          if (lineId == null && (lineName == null || !String(lineName).trim())) {
            return sendJson(res, 400, { error: 'Validation failed', details: ['each product line needs a product id or name'] });
          }
          if (lineId != null && (!Number.isInteger(Number(lineId)) || Number(lineId) < 1)) {
            return sendJson(res, 400, { error: 'Validation failed', details: ['product id must be a positive integer'] });
          }
          for (const field of ['price', 'original_price']) {
            if (item[field] != null && (!Number.isFinite(Number(item[field])) || Number(item[field]) < 0)) {
              return sendJson(res, 400, { error: 'Validation failed', details: [`${field} must be a finite non-negative amount`] });
            }
          }
          const qty = Number(item && (item.quantity ?? item.qty));
          if (!Number.isSafeInteger(qty) || qty < 1)
            return sendJson(res, 400, { error: 'Validation failed', details: ['quantity must be a positive whole number'] });
          if (!SYLVER_POLICY_DEMO && qty > 10000)
            return sendJson(res, 400, { error: 'Validation failed', details: ['quantity must not exceed 10000'] });
        }
      }
      if (Array.isArray(obj.products) && obj.products.length > 500) {
        return sendJson(res, 400, { error: 'Validation failed', details: ['an order may not contain more than 500 product lines'] });
      }
      // Credit is available only to an authenticated account whose email
      // matches a customer record created before this order.
      const auth = authUser(req);
      const userId = (auth && auth.user && auth.user.id) || null;
      const account = userId ? users.find((user) => Number(user.id) === Number(userId)) : null;
      const creditCustomer = SYLVER_POLICY_DEMO && account && String(account.email || '').toLowerCase() === String(obj.customer_email || '').toLowerCase()
        ? (customers.find((customer) => Number(customer.user_id) === Number(userId)) || customers.find((customer) => customer.user_id == null && String(customer.email || '').toLowerCase() === String(account.email || '').toLowerCase()))
        : null;
      // Checkout fields (optional but validated when present) — mirrors the
      // SQLite backend: delivery_address <= 500 chars, payment_method enum.
      // Same rule as the SQLite server: a deployed store takes GCash and bank
      // transfer without a gateway (owner publishes the details in Settings).
      const validPayments = SYLVER_POLICY_DEMO ? [...PAYMENT_METHODS, ...(creditCustomer ? ['credit'] : [])] : ['cod', 'gcash', 'bank_transfer', 'qrph', 'other'];
      if (obj.delivery_address !== undefined && String(obj.delivery_address).length > 500) {
        return sendJson(res, 400, {
          error: 'Validation failed',
          details: ['delivery_address must be at most 500 characters'],
        });
      }
      if (obj.payment_method !== undefined && !validPayments.includes(obj.payment_method)) {
        return sendJson(res, 400, {
          error: 'Validation failed',
          details: [`payment_method must be one of ${validPayments.join(', ')}`],
        });
      }
      // Fulfilment preference (SQLite parity): 'courier' without an address is
      // an order with nowhere to go, so it is refused at the door.
      const fulfillment = normalizeFulfillment({
        fulfillment_method: obj.fulfillment_method,
        delivery_address: obj.delivery_address,
      });
      if (fulfillment.error) {
        return sendJson(res, 400, { error: 'Validation failed', details: [fulfillment.error] });
      }
      const selectedPaymentMethod = obj.payment_method || (SYLVER_POLICY_DEMO ? 'cash' : 'cod');
      if (fulfillment.method === 'courier' && ['cash', 'cod'].includes(selectedPaymentMethod)) {
        return sendJson(res, 400, { error: 'Cash is available for pickup only. Courier orders must be paid and verified before collection.' });
      }
      if (!SYLVER_POLICY_DEMO && obj.payment_method === 'qrph') {
        // SQLite parity: the checkout hides QR Ph without a live key, and this
        // guard stops an order a stale app still sends.
        const reason = qrphUnavailableReason();
        if (reason) return sendJson(res, 503, { error: reason });
      }
      if (SYLVER_POLICY_DEMO && obj.payment_method === 'credit' && fulfillment.method === 'courier') {
        return sendJson(res, 400, { error: 'Credit is available for pickup only; courier orders must be paid and verified before dispatch' });
      }
      if (SYLVER_POLICY_DEMO && obj.payment_method === 'card' && fulfillment.method === 'courier') {
        return sendJson(res, 400, { error: 'The simulated card option is available for pickup orders only' });
      }
      const orders = readJSON(orderFile) || [];
      // Optional auth: the app sends the customer's token at checkout, so the
      // inquiry can be stamped with its owner for per-account history. A
      // missing or invalid token still submits (legacy guest orders) with
      // user_id null (matches the SQLite backend).
      const now = new Date().toISOString();
      const maximumInquiryId = orders.reduce((max, order) => Math.max(max, Number(order.id) || 0), 0);
      nextInquiryId = Math.max(nextInquiryId, maximumInquiryId + 1);
      const id = nextInquiryId++;
      // Line items are normalized to a canonical shape (see product-lines.js):
      // structured entries from the mobile checkout (with the DEAL unit price
      // the customer actually pays + the pre-discount original price) and
      // legacy string entries alike. When any line carries a price, the stored
      // estimated_cost is recomputed from the line subtotals so the record
      // always matches what the customer was charged (SQLite parity).
      const normalized = normalizeLines(obj.products);
      let lines = normalized.lines;
      let discount = { total: normalized.total, discount_amount: 0, eligible_subtotal: 0 };
      const catalog = (readJSON(productsFile) || []).map((product, index) => ({
        ...product, id: index + 1,
        name: product['Product Name'] || product.name,
        price: Number(product.Price ?? product.price) || 0,
        category: product.Category || product.category || product.Type || product.type || '',
        status: product.status || 'active',
      }));
      const productsById = new Map(catalog.map((product) => [Number(product.id), product]));
      const hasCatalogLineIds = lines.some((line) => line.id != null);
      if ((hasCatalogLineIds && lines.some((line) => line.id == null)) || (obj.payment_method === 'qrph' && !hasCatalogLineIds)) {
        return sendJson(res, 400, { error: 'Refresh the catalog before checkout; every item must match a current product' });
      }
      if (SYLVER_POLICY_DEMO && !hasCatalogLineIds) {
        return sendJson(res, 400, { error: 'Refresh the catalog before placing a demo order; every item must match a current product' });
      }
      if (hasCatalogLineIds) {
        const pricing = priceLinesFromCatalog(lines, catalog);
        if (pricing.error) return sendJson(res, 409, { error: pricing.error });
        lines = pricing.lines;
        discount = applyBulkDiscount(lines, (productId) => productsById.get(Number(productId)));
        lines = discount.lines;
      }
      const storedCost = hasCatalogLineIds
        ? Number(discount.total) || 0
        : normalized.total !== null ? normalized.total : obj.estimated_cost || 0;
      if (!SYLVER_POLICY_DEMO && obj.payment_method === 'qrph' && (!Number.isFinite(Number(storedCost)) || Number(storedCost) < 1)) {
        return sendJson(res, 400, { error: 'QR Ph checkout requires an order total of at least PHP 1.00' });
      }
      const requestedByProduct = new Map();
      for (const line of lines) {
        if (line.id == null) continue;
        if (!Number.isInteger(line.id) || line.id < 1) {
          return sendJson(res, 400, { error: 'Validation failed', details: ['product id must be a positive integer'] });
        }
        requestedByProduct.set(line.id, (requestedByProduct.get(line.id) || 0) + line.qty);
        if (!SYLVER_POLICY_DEMO && requestedByProduct.get(line.id) > 10000) {
          return sendJson(res, 400, { error: 'Validation failed', details: ['quantity per product must not exceed 10000 per inquiry'] });
        }
      }
      const rawCatalog = readJSON(productsFile) || [];
      const inventoryForOrder = getInventory();
      for (const [productId, requested] of requestedByProduct) {
        const p = rawCatalog[productId - 1];
        if (!p || !isProductActive(p)) return sendJson(res, 409, { error: `Product ${productId} is unavailable` });
        const item = inventoryForOrder.items.find((i) => i.product && Number(i.product.id) === productId);
        const available = item ? Number(item.total) || 0 : 0;
        if (available < requested) {
          return sendJson(res, 409, { error: `Not enough stock for ${p['Product Name'] || p.name}`, product_id: productId, available, requested });
        }
      }
      // Per-customer purchase limits, checked before the order is stored. Stock
      // is checked first because an out-of-stock product has no quantity to
      // limit; both refusals are honest and the customer sees the specific one.
      if (requestedByProduct.size) {
        const limitRows = rawCatalog.map((row, index) => ({ ...row, id: index + 1 }));
        if (limitRows.some((row) => limitOf(row))) {
          const { errors } = checkPurchaseLimits({
            lines,
            products: limitRows,
            orders,
            customer: { user_id: userId, email: obj.customer_email },
            nowMs: Date.parse(now),
          });
          if (errors.length) {
            return sendJson(res, 409, { error: errors[0].message, code: 'purchase_limit', limits: errors });
          }
        }
      }
      // Resolve the Customer Record BEFORE building the row so the inquiry can
      // carry its customer_id (SQLite parity — see backend/src/customers.js).
      // Guarded: an order must never fail over customer bookkeeping.
      let customerId = null;
      try {
        const { customer, created } = resolveCustomer(customers, {
          name: obj.customer_name,
          email: obj.customer_email,
          contact_number: obj.customer_phone,
          address: obj.delivery_address,
          user_id: userId,
          now,
        });
        if (customer) {
          if (customer.id == null) customer.id = nextCustomerId++;
          customerId = Number(customer.id);
          if (created) audit('customer.created', { customerId, name: obj.customer_name });
          persistCustomers();
        }
      } catch (err) {
        console.error('[customers] resolve failed for order:', err && err.message);
      }
      const newOrder = {
        id,
        customer_name: obj.customer_name,
        customer_email: obj.customer_email,
        customer_phone: obj.customer_phone || null,
        products: JSON.stringify(lines),
        estimated_cost: storedCost,
        notes: obj.notes || '',
        delivery_address: obj.delivery_address || null,
        delivery_booking_reference: null,
        delivery_booking_url: null,
        delivery_booked_at: null,
        fulfillment_method: fulfillment.method,
        payment_method: obj.payment_method || 'cod',
        payment_status: SYLVER_POLICY_DEMO && obj.payment_method === 'credit' ? 'credit_pending' : 'unpaid',
        payment_reference: null,
        payment_customer_reference: null,
        payment_updated_at: null,
        payment_url: null,
        payment_qr: null,
        payment_provider: null,
        inventory_reserved_at: null,
        reservation_details: null,
        sale_committed_at: null,
        bulk_discount_amount: Number(discount.discount_amount) || 0,
        bulk_discount_eligible_subtotal: Number(discount.eligible_subtotal) || 0,
        delivery_fee: 0,
        delivery_schedule: null,
        payment_records: '[]',
        amount_paid: 0,
        return_requests: '[]',
        change_request: null,
        user_id: userId,
        customer_id: customerId,
        status_history: JSON.stringify([{ status: 'pending', at: now }]),
        status: 'pending',
        terms_version: obj.terms_accepted === true ? activeTerms.version : null,
        terms_accepted_at: obj.terms_accepted === true ? now : null,
        created_at: now,
      };
      // Freeze the economics now, while the catalog still reflects what the
      // customer was quoted (SQLite parity — see backend/src/costing.js).
      // Guarded: costing must never be able to reject an order.
      try {
        const catalog = (readJSON(productsFile) || []).map((p, idx) => ({ id: idx + 1, ...p }));
        const snapshot = computeCostingSnapshot({ lines, products: catalog, revenue: storedCost });
        costingRecords.push({ id: costingRecords.length + 1, ...snapshotRow(id, snapshot, now) });
        if (useFirestore || useSupabase) writeJSON('@costingRecords', costingRecords);
      } catch (err) {
        console.error('[costing] snapshot failed for order', id, err && err.message);
      }
      // QR Ph creates a real PayMongo checkout. Production must never replace
      // a failed live checkout with a fake QR or manual paid state.
      let payment = null;
      try {
        payment = await buildPaymentStep({
          id,
          amount: storedCost,
          description: `Sylver's order ${id} — ${obj.customer_name}`,
          email: obj.customer_email,
          paymentMethod: selectedPaymentMethod,
        });
      } catch (err) {
        console.error('[payments] buildPaymentStep failed:', err && err.message);
        if (!SYLVER_POLICY_DEMO && obj.payment_method === 'qrph') {
          orders.unshift(newOrder);
          writeJSON(orderFile, orders);
          void notifyInquiryStatus(newOrder, 'pending');
          return sendJson(res, 502, {
            error: 'Order #' + id + ' was recorded, but PayMongo could not create its QR Ph checkout. Do not submit the order again; contact the store to arrange payment.',
            order_id: id,
          });
        }
      }
      if (payment) {
        if (payment.payment_provider === 'paymongo') {
          newOrder.payment_records = JSON.stringify([{
            type: 'paymongo_checkout', provider: 'paymongo',
            provider_reference: payment.payment_provider_reference,
            reference: payment.payment_reference,
            amount: storedCost, status: 'pending', created_at: now,
          }]);
        }
        Object.assign(newOrder, {
          payment_method: payment.payment_method,
          payment_status: payment.payment_status,
          payment_reference: payment.payment_reference,
          payment_url: payment.payment_url,
          payment_qr: payment.payment_qr,
          payment_provider: payment.payment_provider,
          payment_updated_at: now,
        });
      }
      orders.unshift(newOrder);
      writeJSON(orderFile, orders);
      void notifyInquiryStatus(newOrder, 'pending');
      return sendJson(res, 201, {
        ok: true,
        message: 'Inquiry submitted',
        id,
        estimated_cost: storedCost,
        bulk_discount_amount: Number(discount.discount_amount) || 0,
        ...(payment
          ? {
            payment: {
              payment_method: payment.payment_method,
              payment_status: payment.payment_status,
              payment_reference: payment.payment_reference,
              payment_url: payment.payment_url,
              payment_qr: payment.payment_qr,
              payment_provider: payment.payment_provider,
              amount_due: storedCost,
            },
          }
          : {}),
      });
    });
  }

  // The immutable costing snapshot taken when the inquiry was submitted.
  // Scoped exactly like the inquiry itself (admins see any, a customer sees
  // only their own) — mirrors the SQLite backend's /:id/costing route.
  if (req.method === 'GET' && /^\/api\/order-inquiries\/\d+\/costing$/.test(url.split('?')[0])) {
    const id = Number(url.split('?')[0].split('/')[3]);
    return requireAuth(req, res, false, (req, res) => {
      const orders = readJSON(orderFile) || [];
      const order = orders.find(o => o.id === id);
      if (!order) return sendJson(res, 404, { error: 'Order inquiry not found' });
      if (!ADMIN_TIER.includes(req.user.role)) {
        const owner = users.find(u => u.id === req.user.id);
        const myEmail = ((owner && owner.email) || '').toLowerCase();
        const mine =
          Number(order.user_id) === Number(req.user.id) || (order.customer_email || '').toLowerCase() === myEmail;
        if (!mine) return sendJson(res, 403, { error: 'Not your inquiry' });
      }
      const row = costingRecords.find(c => Number(c.inquiry_id) === id);
      if (!row) return sendJson(res, 404, { error: 'No costing record for this inquiry' });
      return sendJson(res, 200, toPublic(row));
    });
  }

  // Payment proof is submitted by the customer; only admins verify GCash.
  // The card path is an explicit demo transaction and never collects card data.
  if (req.method === 'GET' && /^\/api\/order-inquiries\/\d+\/payment-proof$/.test(url.split('?')[0])) {
    const id = Number(url.split('?')[0].split('/')[3]);
    return requireAuth(req, res, false, (req, res) => {
      const order = (readJSON(orderFile) || []).find((row) => Number(row.id) === id);
      if (!order) return sendJson(res, 404, { error: 'Order inquiry not found' });
      if (!orderOwner(req, order)) return sendJson(res, 403, { error: 'Not your inquiry' });
      const query = new URL(url, 'http://localhost').searchParams;
      const records = parseOrderArray(order.payment_records);
      const proof = query.get('record_id')
        ? records.find((row) => String(row.id) === query.get('record_id'))
        : [...records].reverse().find((row) => row.proof_data);
      if (!proof || !proof.proof_data) return sendJson(res, 404, { error: 'No receipt image is available' });
      return sendJson(res, 200, { payment_record_id: proof.id, proof_data: proof.proof_data });
    });
  }

  if (req.method === 'PUT' && /^\/api\/order-inquiries\/\d+\/payment$/.test(url.split('?')[0])) {
    const id = Number(url.split('?')[0].split('/')[3]);
    return requireAuth(req, res, false, (req, res) => {
      return parseBodyWithLimit(req, 1024 * 1024, (err, obj) => {
        if (err) return bodyError(res, err);
        const orders = readJSON(orderFile) || [];
        const order = orders.find(o => o.id === id);
        if (!order) return sendJson(res, 404, { error: 'Order inquiry not found' });
        const isAdmin = ADMIN_TIER.includes(req.user.role);
        const now = new Date().toISOString();
        if (!SYLVER_POLICY_DEMO && order.payment_method === 'qrph') {
          return sendJson(res, 409, { error: 'PayMongo QR Ph payments are verified automatically; manual payment status changes are disabled for this order' });
        }
        if (SYLVER_POLICY_DEMO) {
          const records = parseOrderArray(order.payment_records);
          const due = orderTotalDue(order);
          if (isAdmin) {
            if (obj.allow_partial === true) {
              if (!['approved', 'preparing'].includes(order.status)) return sendJson(res, 409, { error: 'Confirm the order before authorizing a deposit or split payment' });
              if (!records.some((record) => record.type === 'partial_payment_approval' && record.status === 'approved')) {
                records.push({ id: crypto.randomUUID(), type: 'partial_payment_approval', status: 'approved', approved_by: req.user.id, approved_at: now });
                order.payment_records = JSON.stringify(records);
                order.payment_updated_at = now;
                writeJSON(orderFile, orders);
              }
              return sendJson(res, 200, { ok: true, partial_payment_allowed: true, payment_updated_at: order.payment_updated_at || now });
            }
            if (obj.payment_status === 'credit_approved' && order.payment_method === 'credit' && order.customer_id) {
              if (!['approved', 'preparing'].includes(order.status)) return sendJson(res, 409, { error: 'Confirm the order before approving an existing credit arrangement' });
              if (order.fulfillment_method === 'courier') return sendJson(res, 409, { error: 'Courier orders must be paid and verified before dispatch' });
              if (!records.some((record) => record.type === 'credit_approval' && record.status === 'approved')) {
                records.push({ id: crypto.randomUUID(), type: 'credit_approval', status: 'approved', approved_by: req.user.id, approved_at: now });
              }
              order.payment_records = JSON.stringify(records);
              order.payment_status = 'credit_approved';
              order.payment_updated_at = now;
              writeJSON(orderFile, orders);
              audit('inquiry.credit_approved', { userId: req.user.id, inquiryId: id });
              notifyInquiryStatus(order, 'credit_approved');
              return sendJson(res, 200, { ok: true, payment_status: 'credit_approved', payment_updated_at: now });
            }
            if (obj.payment_status === 'paid' && order.payment_method === 'cash' && obj.payment_record_id == null) {
              if (order.fulfillment_method !== 'pickup') return sendJson(res, 409, { error: 'Cash is only collected at pickup' });
              const outstanding = Math.max(0, due - Number(order.amount_paid || 0));
              const amount = Number(obj.amount === undefined ? outstanding : obj.amount);
              if (!Number.isFinite(amount) || amount <= 0 || amount > outstanding + 0.01) return sendJson(res, 400, { error: 'Enter a valid cash amount up to the outstanding balance' });
              if (amount < outstanding - 0.01 && !records.some((record) => record.type === 'partial_payment_approval' && record.status === 'approved')) return sendJson(res, 409, { error: 'Deposits and split payments require staff approval first' });
              records.push({ id: crypto.randomUUID(), method: 'cash', amount: Math.round(amount * 100) / 100, paid_on: now.slice(0, 10), status: 'verified', verified_by: req.user.id, verified_at: now });
              order.amount_paid = Math.round((Number(order.amount_paid || 0) + amount) * 100) / 100;
              order.payment_status = order.amount_paid + 0.01 >= due ? 'paid' : 'partial';
              order.payment_records = JSON.stringify(records);
              order.payment_updated_at = now;
              writeJSON(orderFile, orders);
              notifyInquiryStatus(order, 'payment_verified');
              return sendJson(res, 200, { ok: true, payment_status: order.payment_status, amount_paid: order.amount_paid, amount_due: due, payment_updated_at: now });
            }
            if (!['paid', 'failed'].includes(obj.payment_status)) return sendJson(res, 400, { error: 'payment_status must be paid or failed; review a submitted payment record' });
            const record = obj.payment_record_id
              ? records.find((item) => String(item.id) === String(obj.payment_record_id))
              : [...records].reverse().find((item) => item.status === 'pending_verification');
            if (!record) return sendJson(res, 409, { error: 'There is no submitted payment proof to review' });
            if (record.status !== 'pending_verification') return sendJson(res, 409, { error: 'This payment proof has already been reviewed' });
            record.status = obj.payment_status === 'paid' ? 'verified' : 'failed';
            record.verified_by = req.user.id;
            record.verified_at = now;
            if (obj.payment_status === 'paid') order.amount_paid = Math.round((Number(order.amount_paid || 0) + Number(record.amount || 0)) * 100) / 100;
            order.payment_status = order.amount_paid + 0.01 >= due ? 'paid' : obj.payment_status === 'paid' ? 'partial' : 'failed';
            order.payment_records = JSON.stringify(records);
            order.payment_updated_at = now;
            writeJSON(orderFile, orders);
            audit('inquiry.payment_verified', { userId: req.user.id, inquiryId: id, payment_status: order.payment_status, amount: record.amount });
            notifyInquiryStatus(order, obj.payment_status === 'paid' ? 'payment_verified' : 'payment_failed');
            return sendJson(res, 200, { ok: true, payment_status: order.payment_status, amount_paid: order.amount_paid, amount_due: due, payment_updated_at: now });
          }
          if (!orderOwner(req, order)) return sendJson(res, 403, { error: 'Not your inquiry' });
          const creditSettlement = order.payment_method === 'credit' && records.some((record) => record.type === 'credit_approval' && record.status === 'approved');
          if (!['approved', 'preparing'].includes(order.status) && !creditSettlement) return sendJson(res, 409, { error: 'Wait for Sylver to confirm the order before paying' });
          if (order.payment_method === 'card' && order.payment_provider === 'demo_card' && order.fulfillment_method === 'pickup' && obj.demo_card_confirmed === true) {
            if (order.payment_status !== 'paid') {
              const amount = Math.round(due * 100) / 100;
              records.push({ id: crypto.randomUUID(), type: 'demo_card', method: 'card', amount, reference: order.payment_reference, status: 'recorded_demo_only', submitted_at: now });
              order.payment_records = JSON.stringify(records);
              order.amount_paid = amount;
              order.payment_status = 'paid';
              order.payment_customer_reference = order.payment_reference;
              order.payment_updated_at = now;
              writeJSON(orderFile, orders);
              audit('inquiry.payment_demo_completed', { userId: req.user.id, inquiryId: id, amount, payment_reference: order.payment_reference });
              notifyInquiryStatus(order, 'payment_verified');
            }
            return sendJson(res, 200, { ok: true, payment_status: 'paid', amount_paid: order.amount_paid, amount_due: order.amount_paid, payment_reference: order.payment_reference, payment_updated_at: order.payment_updated_at || now });
          }
          if (order.fulfillment_method === 'courier' && (!order.delivery_schedule || order.delivery_fee == null)) return sendJson(res, 409, { error: 'Wait for Sylver to confirm the courier fee and schedule before paying' });
          const receiptMethod = order.payment_method === 'credit' ? obj.receipt_method : order.payment_method;
          if (!['gcash', 'bank_transfer'].includes(receiptMethod)) return sendJson(res, 400, { error: 'Only GCash or bank-transfer receipts can be submitted for verification' });
          if (order.payment_method === 'credit' && !creditSettlement) return sendJson(res, 409, { error: 'Wait for staff to approve the existing customer credit arrangement before paying against it' });
          const reference = String(obj.customer_reference || '').trim();
          const amount = Number(obj.amount);
          const paymentDate = String(obj.payment_date || '').trim();
          if (reference.length < 5 || reference.length > 100 || !/^[A-Za-z0-9 -]+$/.test(reference)) return sendJson(res, 400, { error: 'Enter a valid payment reference (5–100 letters, numbers, spaces, or dashes)' });
          if (!Number.isFinite(amount) || amount <= 0 || amount > due - Number(order.amount_paid || 0) + 0.01) return sendJson(res, 400, { error: 'Payment amount must be greater than zero and no more than the outstanding balance' });
          const outstanding = due - Number(order.amount_paid || 0);
          if (amount < outstanding - 0.01 && !records.some((record) => record.type === 'partial_payment_approval' && record.status === 'approved')) return sendJson(res, 409, { error: 'Deposits and split payments require staff approval first' });
          if (!/^\d{4}-\d{2}-\d{2}$/.test(paymentDate) || !Number.isFinite(Date.parse(`${paymentDate}T00:00:00Z`)) || paymentDate > now.slice(0, 10)) return sendJson(res, 400, { error: 'Enter a valid payment date that is not in the future' });
          if (!validOrderProof(obj.proof_data)) return sendJson(res, 400, { error: 'Attach a PNG, JPEG, or WebP receipt image up to 650 KB' });
          if (records.some((item) => item.status === 'pending_verification')) return sendJson(res, 409, { error: 'A payment is already waiting for staff verification' });
          const record = { id: crypto.randomUUID(), method: receiptMethod, amount: Math.round(amount * 100) / 100, paid_on: paymentDate, reference: sanitizeObject(reference), proof_data: obj.proof_data, status: 'pending_verification', submitted_at: now };
          records.push(record);
          order.payment_records = JSON.stringify(records);
          order.payment_status = 'pending_verification';
          order.payment_customer_reference = record.reference;
          order.payment_updated_at = now;
          writeJSON(orderFile, orders);
          audit('inquiry.payment_submitted', { userId: req.user.id, inquiryId: id, method: order.payment_method, amount: record.amount });
          notifyInquiryStatus(order, 'payment_pending');
          return sendJson(res, 200, { ok: true, payment_status: order.payment_status, payment_record_id: record.id, payment_updated_at: now });
        }
        if (isAdmin) {
          if (!['paid', 'unpaid', 'failed'].includes(obj.payment_status)) {
            return sendJson(res, 400, { error: 'payment_status must be one of paid, unpaid, failed' });
          }
          order.payment_status = obj.payment_status;
          order.payment_updated_at = now;
          writeJSON(orderFile, orders);
          audit('inquiry.payment_verified', { userId: req.user.id, inquiryId: id, payment_status: obj.payment_status });
          return sendJson(res, 200, { ok: true, payment_status: obj.payment_status, payment_updated_at: now });
        }
        {
          const owner = users.find(u => u.id === req.user.id);
          const myEmail = ((owner && owner.email) || '').toLowerCase();
          const mine =
            Number(order.user_id) === Number(req.user.id) || (order.customer_email || '').toLowerCase() === myEmail;
          if (!mine) return sendJson(res, 403, { error: 'Not your inquiry' });
        }

        if (!['gcash', 'bank_transfer'].includes(order.payment_method)) {
          return sendJson(res, 400, { error: 'Only GCash or bank-transfer receipt references can be submitted for verification' });
        }
        const customerReference = String(obj.customer_reference || '').trim();
        if (customerReference.length < 5 || customerReference.length > 100 || !/^[A-Za-z0-9\- ]+$/.test(customerReference)) {
          return sendJson(res, 400, { error: 'Enter a valid receipt reference (5–100 letters, numbers, spaces, or dashes)' });
        }
        if (!['unpaid', 'pending_verification'].includes(order.payment_status)) {
          return sendJson(res, 409, { error: `This payment is already ${order.payment_status}` });
        }
        order.payment_status = 'pending_verification';
        order.payment_customer_reference = sanitizeObject(customerReference);
        order.payment_updated_at = now;
        writeJSON(orderFile, orders);
        audit('inquiry.payment_submitted', { userId: req.user.id, inquiryId: id });
        return sendJson(res, 200, { ok: true, payment_status: 'pending_verification', payment_updated_at: now });
      });
    });
  }

  // Record a QR/barcode scan into the audit trail (who scanned what, where and
  // when). Mirrors the SQLite backend exactly — nothing here mutates stock.
  if (req.method === 'POST' && url.split('?')[0] === '/api/scan-events') {
    return requireAuth(req, res, STAFF_TIER, (req, res) => {
      return parseBody(req, (err, obj) => {
        if (err) return bodyError(res, err);
        const payload = obj.payload;
        if (typeof payload !== 'string' || payload.trim() === '') {
          return sendJson(res, 400, { error: 'Validation failed', details: ['payload is required'] });
        }
        if (payload.length > 300) {
          return sendJson(res, 400, {
            error: 'Validation failed',
            details: ['payload must be at most 300 characters'],
          });
        }
        const scanKinds = ['location', 'product', 'barcode', 'unknown'];
        const event = {
          at: new Date().toISOString(),
          actor: req.user.username,
          actorRole: req.user.role,
          kind: scanKinds.includes(obj.kind) ? obj.kind : 'unknown',
          target_id:
            obj.target_id === undefined || obj.target_id === null || !Number.isFinite(Number(obj.target_id))
              ? null
              : Number(obj.target_id),
          location:
            typeof obj.location === 'string' && obj.location.trim() !== '' ? obj.location.trim().slice(0, 100) : null,
          payload: payload.trim(),
        };
        audit('scan.qr', event);
        return sendJson(res, 201, { ok: true, event });
      });
    });
  }

  // ================= OPTIMIZATION =================

  if (req.method === 'GET' && url.startsWith('/api/optimization')) {
    let authorized = false;
    const refusal = requireAuth(req, res, MANAGEMENT_TIER, () => { authorized = true; });
    if (!authorized) return refusal;

    const parts = url.split('?')[0].split('/').filter(Boolean);
    // Valid shapes are /api/optimization (bulk), /api/optimization/abc, and
    // /api/optimization/{productId}. Deeper paths must 404 like Express does.
    if (parts.length !== 2 && parts.length !== 3) {
      return sendJson(res, 404, { error: 'Not found' });
    }
    const pid = parts[2];
    const products = readJSON(productsFile) || [];

    if (pid === 'abc') {
      const catalog = products.map((p, idx) => formatProduct(p, idx)).filter(isProductActive);
      return sendJson(res, 200, classifyAbc(catalog, salesTransactions, settings.getInventoryAlgorithmSettings()));
    }

    if (pid === 'fsn') {
      // Same shared classifier as the SQLite backend (fsn.js), fed from the
      // in-memory sales ledger (identical deterministic seed draw) — this is
      // the dual-backend parity the contract tests assert.
      // Explicit query param wins; otherwise the live System Settings
      // window (Governance → System Settings) drives every analytics surface.
      const windowDays = parseFsnWindow(new URL(url, 'http://localhost').searchParams.get('window'), {
        defaultWindow: settings.getFsnWindowDays(),
      });
      const now = new Date();
      const catalog = products.map((p, idx) => ({
        id: idx + 1,
        name: p['Product Name'] || p.name,
        price: p['Price'] || p.price || 0,
      }));
      const sales = (salesTransactions.length ? salesTransactions : readJSON('@sales') || []).filter(
        s => new Date(s.transaction_date).getTime() >= now.getTime() - windowDays * 86400000,
      );
      const result = classifyFsnCatalog(catalog, sales, { windowDays, now });
      return sendJson(res, 200, result);
    }

    if (!pid) {
      // Bulk optimization metrics for all products
      const inventory = getInventory();
      const algorithmSettings = settings.getInventoryAlgorithmSettings();
      const salesByProduct = new Map();
      const allSales = salesTransactions.length ? salesTransactions : readJSON('@sales') || [];
      for (const sale of allSales) {
        const key = Number(sale.product_id);
        const rows = salesByProduct.get(key) || [];
        rows.push(sale);
        salesByProduct.set(key, rows);
      }
      const stockByProduct = new Map(inventory.items.map(item => [Number(item.product.id), Number(item.total) || 0]));
      const results = products.map((p, idx) => {
        const product = formatProduct(p, idx);
        if (!isProductActive(p)) return null;
        const metrics = calculateReplenishment({
          product,
          sales: salesByProduct.get(idx + 1) || [],
          stock: stockByProduct.get(idx + 1) || 0,
          settings: algorithmSettings,
        });
        return {
          productId: idx + 1,
          productName: product.name,
          eoq: metrics.EOQ,
          ROP: metrics.ROP,
          safetyStock: metrics.safetyStock,
          annualDemand: metrics.annualDemand,
          turnoverRatio: metrics.turnoverRatio,
        };
      }).filter(Boolean);
      return sendJson(res, 200, results);
    }

    const product = products[pid - 1];
    if (!product || !isProductActive(product)) return sendJson(res, 404, { error: 'Product not found' });
    const inv = getInventory();
    const item = inv.items.find(i => i.product.id === Number(pid));
    const metrics = calculateReplenishment({
      product: formatProduct(product, Number(pid) - 1),
      sales: salesTransactions.filter(s => Number(s.product_id) === Number(pid)),
      stock: item?.total || 0,
      settings: settings.getInventoryAlgorithmSettings(),
    });
    return sendJson(res, 200, metrics);
  }

  // ================= ANALYTICS =================

  if (req.method === 'GET' && url.startsWith('/api/analytics')) {
    const parts = url.split('?')[0].split('/').filter(Boolean);
    // Valid shapes are /api/analytics/summary and /api/analytics/export/{type}.
    const validAnalyticsPath =
      (parts.length === 3 && parts[2] === 'summary') || (parts.length === 4 && parts[2] === 'export');
    if (!validAnalyticsPath) {
      return sendJson(res, 404, { error: 'Not found' });
    }

    if (parts[2] === 'summary') {
      // Revenue-bearing aggregate: ADMIN TIER only (see roles.js). Mirrors the
      // SQLite backend — Inventory Staff must not read sales/revenue.
      return requireAuth(req, res, true, (req, res) => {
        const products = readJSON(productsFile) || [];
        const inv = getInventory();
        const movements = readJSON(movementsFile) || [];
        const orders = readJSON(orderFile) || [];
        const totalProducts = products.filter(isProductActive).length;
        const totalStock = inv.items.reduce((sum, i) => sum + i.total, 0);
        // Per-PRODUCT total below the movement-aware critical level (see
        // critical-level.js) — matches the SQLite backend so the contract
        // test passes.
        //
        // The `Object.keys(...).length > 0` guard is the in-memory equivalent of
        // SQLite's `FROM stock s JOIN products p` (an INNER JOIN): a product
        // that has never had a stock row at all is invisible here too. Without
        // it a brand-new product — created with an empty `locations` object —
        // counted as a low-stock item while SQLite did not, and the two
        // backends reported different numbers on the dashboard.
        const levelMap = criticalLevels();
        const lowStockItems = inv.items.filter(
          i => i.product && Object.keys(i.locations || {}).length > 0 && i.total < criticalLevelFromMap(levelMap, i.product.id),
        ).length;
        const totalLocations = inv.locations.length;
        const pendingInquiries = orders.filter(o => o.status === 'pending').length;
        const totalSales = salesTransactions.reduce((sum, s) => sum + s.total_amount, 0);
        const totalMovements = movements.length;
        const activeAlerts = computeAlerts().length;

        const topProducts = inv.items
          .map(i => ({ id: i.product.id, name: i.product.name, stock_value: i.total * (i.product.price || 0) }))
          .sort((a, b) => b.stock_value - a.stock_value)
          .slice(0, 5);

        // Match the SQLite shape: one row per (month, type) with { month, type, count }.
        const monthTypeMap = {};
        movements.forEach(m => {
          const month = (m.created_at || '').substring(0, 7);
          if (!month) return;
          const key = `${month}|${m.type}`;
          if (!monthTypeMap[key]) monthTypeMap[key] = { month, type: m.type, count: 0 };
          monthTypeMap[key].count += 1;
        });
        const monthlyMovements = Object.values(monthTypeMap)
          .sort((a, b) => (b.month + b.type).localeCompare(a.month + a.type))
          .slice(0, 12);

        // ---- Reviewer-required dashboard data (mirrors the SQLite backend
        // exactly so contract parity holds) ----

        // 1. Low-stock items: name + total, sorted ascending.
        const lvlMap2 = criticalLevels();
        const lowStockList = inv.items
          .map(i => ({ id: i.product.id, name: i.product.name, total: i.total }))
          .filter(i => i.total < criticalLevelFromMap(lvlMap2, i.id))
          .sort((a, b) => a.total - b.total)
          .slice(0, 20);

        // 2. Available stocks per location.
        const stockByLocation = inv.locations
          .map(loc => ({
            location: loc,
            total: inv.items.reduce((sum, i) => sum + (i.locations[loc] || 0), 0),
          }))
          .sort((a, b) => b.total - a.total);

        // 3. Fast-moving products: top by quantity sold.
        const qtySold = {};
        const valueSold = {};
        salesTransactions.forEach(t => {
          qtySold[t.product_id] = (qtySold[t.product_id] || 0) + t.qty;
          valueSold[t.product_id] = (valueSold[t.product_id] || 0) + t.total_amount;
        });
        const activeProducts = (readJSON(productsFile) || []).filter(isProductActive);
        // Positional ids (idx + 1) — the JSON file has no id column, and the
        // SQLite backend numbers products the same way, so parity holds.
        const fastMovingProducts = activeProducts
          .map((p, idx) => ({
            id: idx + 1,
            name: p['Product Name'] || p.name,
            qty_sold: qtySold[idx + 1] || 0,
            value: valueSold[idx + 1] || 0,
          }))
          .sort((a, b) => b.qty_sold - a.qty_sold)
          .slice(0, 5);

        // 4. Slow-moving products: bottom by quantity sold.
        const slowMovingProducts = activeProducts
          .map((p, idx) => ({ id: idx + 1, name: p['Product Name'] || p.name, qty_sold: qtySold[idx + 1] || 0 }))
          .sort((a, b) => a.qty_sold - b.qty_sold || (a.name || '').localeCompare(b.name || ''))
          .slice(0, 5);

        // 5. Daily sales value, last 7 days (dedup per date, matches SQLite GROUP BY).
        const dayMap = {};
        const sevenDaysAgo = Date.now() - 7 * 86400000;
        salesTransactions
          .filter(t => new Date(t.transaction_date).getTime() >= sevenDaysAgo)
          .forEach(t => {
            const date = (t.transaction_date || '').substring(0, 10);
            if (!date) return;
            if (!dayMap[date]) dayMap[date] = { date, value: 0 };
            dayMap[date].value += t.total_amount;
          });
        const dailySalesValue = Object.values(dayMap).sort((a, b) => a.date.localeCompare(b.date));

        // 6. Number of transactions + customers served.
        const transactionCount = salesTransactions.length;
        // Real customers: accounts that placed an order (mirrors the SQLite
        // backend). Distinct payers stay available for the Reports page.
        const customerAccountIds = new Set(
          orders.map(o => Number(o.user_id)).filter(id => Number.isFinite(id) && id > 0),
        );
        const customersServed = new Set(
          users.filter(u => u.role === 'customer' && customerAccountIds.has(Number(u.id))),
        ).size;
        const customersPaid = new Set(salesTransactions.map(t => t.customer_name).filter(Boolean)).size;
        // The account base: every registered customer account (see /api/reports).
        const customersRegistered = users.filter(u => u.role === 'customer').length;

        // 7. Order status summary (incl. the new 'delivered' state).
        const orderStatusSummary = { pending: 0, approved: 0, preparing: 0, rejected: 0, fulfilled: 0, delivered: 0, cancelled: 0 };
        orders.forEach(o => {
          if (orderStatusSummary[o.status] !== undefined) orderStatusSummary[o.status] += 1;
        });

        // 8. This-month aggregates so the dashboard KPI cards render without
        // needing the raw /api/sales (which is admin-only).
        const now = new Date();
        const thisMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
        const monthlySales = salesTransactions.filter(t => {
          const d = t.transaction_date || t.created_at || '';
          return d.startsWith(thisMonth);
        });
        const monthlySalesValue = monthlySales.reduce((sum, t) => sum + (t.total_amount || 0), 0);
        const monthlyTransactions = monthlySales.length;

        // 9. Alias orderStatusCounts so the dashboard can read either key.
        const orderStatusCounts = { ...orderStatusSummary };

        return sendJson(res, 200, {
          totalProducts,
          totalStock,
          lowStockItems,
          totalLocations,
          pendingInquiries,
          totalSales,
          totalMovements,
          activeAlerts,
          topProducts,
          monthlyMovements,
          lowStockList,
          stockByLocation,
          fastMovingProducts,
          slowMovingProducts,
          dailySalesValue,
          transactionCount,
          customersServed,
          customersPaid,
          customersRegistered,
          orderStatusSummary,
          monthlySalesValue,
          monthlyTransactions,
          orderStatusCounts,
        });
      });
    }

    if (parts[2] === 'export') {
      // Exports include product values / revenue → admin tier only.
      return requireAuth(req, res, true, (req, res) => {
        const type = parts[3];
        const format = new URL(url, 'http://localhost').searchParams.get('format') || 'json';
        let data = [];
        if (type === 'products') data = (readJSON(productsFile) || []).filter(isProductActive).map(formatProduct);
        else if (type === 'inventory') {
          const inv = getInventory();
          inv.items.forEach(item =>
            inv.locations.forEach(loc => {
              data.push({ product: item.product.name, location: loc, quantity: item.locations[loc] || 0 });
            }),
          );
        } else if (type === 'movements') data = readJSON(movementsFile) || [];
        else return sendJson(res, 404, { error: 'Export type not found. Use: products, inventory, movements' });

        if (format === 'csv') {
          const headers = Object.keys(data[0] || {}).join(',');
          const rows = data
            .map(row =>
              Object.values(row)
                .map(v => `"${v}"`)
                .join(','),
            )
            .join('\n');
          res.writeHead(200, {
            'Content-Type': 'text/csv',
            'Content-Disposition': `attachment; filename=${type}-${Date.now()}.csv`,
          });
          return res.end(`${headers}\n${rows}`);
        }
        return sendJson(res, 200, data);
      });
    }

    return sendJson(res, 404, { error: 'Not found' });
  }

  // ================= SALES =================

  // Sales ledger + low-stock alerts are ADMIN-ONLY reads: they expose other
  // customers' names and operational stock alerts, which no customer screen
  // consumes (the mobile client exports listSales/listAlerts but never calls
  // them). Mirrors the SQLite backend's adminOnly middleware.
  if (req.method === 'GET' && url.split('?')[0] === '/api/sales') {
    return requireAuth(req, res, true, (req, res) => {
      const parsed = new URL(url, 'http://localhost');
      const page = parsed.searchParams.get('page');
      const limit = parsed.searchParams.get('limit');
      const products = readJSON(productsFile) || [];
      const enriched = salesTransactions.map(s => {
        const { idempotency_key, idempotency_fingerprint, idempotency_response, ...publicSale } = s;
        void idempotency_key;
        void idempotency_fingerprint;
        void idempotency_response;
        return {
          ...publicSale,
          order_inquiry_id: s.order_inquiry_id ?? null,
          product_name:
            (products[s.product_id - 1] &&
              (products[s.product_id - 1]['Product Name'] || products[s.product_id - 1].name)) ||
            '',
        };
      });
      if (page !== null || limit !== null) {
        const pageNum = Math.max(1, parseInt(page, 10) || 1);
        const limitNum = Math.min(MAX_PAGE_SIZE, Math.max(1, parseInt(limit, 10) || DEFAULT_PAGE_SIZE));
        const offset = (pageNum - 1) * limitNum;
        return sendJson(res, 200, {
          data: enriched.slice(offset, offset + limitNum),
          pagination: {
            page: pageNum,
            limit: limitNum,
            total: enriched.length,
            totalPages: Math.ceil(enriched.length / limitNum),
          },
        });
      }
      return sendJson(res, 200, enriched);
    });
  }

  if (req.method === 'POST' && url === '/api/sales') {
    return requireAuth(req, res, true, (req, res) => {
      return parseBody(req, (err, obj) => {
        if (err) return bodyError(res, err);
        const idempotencyKey = String(obj.idempotency_key || '').trim();
        if (idempotencyKey.length < 8 || idempotencyKey.length > 128) {
          return sendJson(res, 400, { error: 'Validation failed', details: ['idempotency_key must be 8-128 characters'] });
        }
        // Mirror the SQLite validate() schema: qty must be a positive number
        // and product_id a positive integer (a NaN/negative qty would corrupt
        // the recorded total, and inactive products must not be sold).
        const enteredSaleQty = Number(obj.qty);
        const salePid = Number(obj.product_id);
        const saleLoc = Number(obj.location_id);
        if (!Number.isFinite(enteredSaleQty) || enteredSaleQty <= 0) {
          return sendJson(res, 400, { error: 'Validation failed', details: ['qty must be a positive number'] });
        }
        // Mirror the SQLite validate(): reject non-numeric ids with 400, but
        // let fractional ids fall through to the product lookup (which 404s,
        // exactly like SQLite's `WHERE id = ?` with no matching row).
        if (Number.isNaN(salePid) || salePid < 1) {
          return sendJson(res, 400, { error: 'Validation failed', details: ['product_id must be a positive number'] });
        }
        // location_id is REQUIRED (mirrors the SQLite validate() schema). A
        // counter sale has to say which shelf the goods left — that decides
        // which FEFO lot is consumed and which low-stock alert fires, so
        // defaulting it would hide the question instead of answering it.
        if (!Number.isFinite(saleLoc) || saleLoc < 1) {
          return sendJson(res, 400, { error: 'Validation failed', details: ['location_id must be a positive number'] });
        }
        const fingerprint = JSON.stringify({
          product_id: salePid,
          qty: enteredSaleQty,
          qty_unit: normalizeUnit(obj.qty_unit),
          location_id: saleLoc,
          customer_name: String(obj.customer_name || (req.user && req.user.username) || 'anonymous').trim(),
        });
        const previousSale = salesTransactions.find(s => s.idempotency_key === idempotencyKey);
        if (previousSale) {
          if (previousSale.idempotency_fingerprint !== fingerprint) {
            return sendJson(res, 409, { error: 'idempotency_key was already used for a different sale' });
          }
          return sendJson(res, 200, { ...(previousSale.idempotency_response || {}), idempotent_replay: true });
        }
        const products = readJSON(productsFile) || [];
        const p = products[salePid - 1];
        if (!p || !isProductActive(p)) return sendJson(res, 404, { error: 'Product not found or inactive' });
        const productUnit = normalizeUnit(formatProduct(p, salePid - 1).unit) || 'pcs';
        const enteredUnit = normalizeUnit(obj.qty_unit) || productUnit;
        const saleQty = convertUnit(enteredUnit, productUnit, enteredSaleQty);
        if (saleQty === null) {
          return sendJson(res, 400, { error: `No unit conversion is configured from ${enteredUnit} to ${productUnit}` });
        }
        const inv = getInventory();
        const locName = inv.locations[saleLoc - 1];
        if (!locName) return sendJson(res, 404, { error: 'Location not found' });
        const invItem = inv.items.find(i => i.product && Number(i.product.id) === salePid);
        const saleAvailable = invItem ? invItem.locations[locName] || 0 : 0;
        // Refuse to oversell rather than drive stock negative: a negative
        // quantity silently corrupts critical level, turnover and every
        // figure derived from them.
        if (saleAvailable < saleQty) {
          return sendJson(res, 409, {
            error: 'Insufficient stock at this location',
            available: saleAvailable,
            requested: saleQty,
            location: locName,
          });
        }
        const unitPrice = Number(p['Price'] || p.price || 0);
        const total = Math.round(saleQty * unitPrice * 100) / 100;
        // Link the sale to a Customer Record (a counter sale carries only a
        // name, so resolve-or-create on name). Guarded, like the SQLite backend.
        let saleCustomerId = null;
        try {
          const { customer, created } = resolveCustomer(customers, {
            name: obj.customer_name || 'anonymous',
            now: new Date().toISOString(),
          });
          if (customer) {
            if (customer.id == null) customer.id = nextCustomerId++;
            saleCustomerId = Number(customer.id);
            if (created) persistCustomers();
          }
        } catch (err) {
          console.error('[customers] resolve failed for sale:', err && err.message);
        }
        const saleRow = {
          id: nextSaleId++,
          product_id: salePid,
          qty: saleQty,
          unit_price: unitPrice,
          total_amount: total,
          transaction_date: new Date().toISOString(),
          customer_name: obj.customer_name || 'anonymous',
          customer_id: saleCustomerId,
          idempotency_key: idempotencyKey,
          idempotency_fingerprint: fingerprint,
        };
        salesTransactions.push(saleRow);

        // Move the stock through the SAME primitives a staff stock-out uses
        // (consumeLots + upsertLowStockAlert), so FEFO and the alert refresh
        // cannot drift between the counter and the back-room. Before this, a
        // counter sale wrote revenue but never touched inventory — verified by
        // running it: 3 units sold left stock at 309 before and 309 after.
        // The manifest comes straight back: it is HOW the till shows the
        // customer which batch left.
        let saleManifest = [];
        let saleAlert = null;
        if (invItem) {
          invItem.locations[locName] = (invItem.locations[locName] || 0) - saleQty;
          invItem.total = Object.values(invItem.locations).reduce((sum, q) => sum + q, 0);
          writeJSON(inventoryFile, inv);
          saleManifest = consumeLots(salePid, saleLoc, saleQty);
          saleAlert = upsertLowStockAlert(salePid, saleLoc, invItem.locations[locName] || 0);
          cache.invalidate('inventory');
        }

        // A sale is the one write where money changes hands — audited on both
        // backends, same reasoning as bulk-prices and bulk-costs.
        audit('sale.recorded', {
          actor: (req.user && req.user.username) || 'unknown',
          actorRole: (req.user && req.user.role) || null,
          sale_id: saleRow.id,
          product_id: salePid,
          product: p['Product Name'] || p.name || null,
          qty: saleQty,
          unit_price: saleRow.unit_price,
          total,
          location_id: saleLoc,
          location: locName,
          customer: saleRow.customer_name,
          customer_id: saleCustomerId,
        });

        const response = {
          ok: true,
          total,
          quantity: saleQty,
          unit: productUnit,
          entered_quantity: enteredSaleQty,
          entered_unit: enteredUnit,
          sale_id: saleRow.id,
          location_id: saleLoc,
          location: locName,
          stock_remaining: invItem ? invItem.locations[locName] || 0 : 0,
          // Which batches actually left the shelf, expiring-first (mirrors the
          // SQLite backend). lot_id: null means stock with no covering lot.
          lots_consumed: saleManifest,
          low_stock_alert: saleAlert,
        };
        saleRow.idempotency_response = response;
        if (useFirestore || useSupabase) writeJSON('@sales', salesTransactions);
        return sendJson(res, 201, response);
      });
    });
  }

  // ================= USERS & ALERTS =================

  if (req.method === 'GET' && url.split('?')[0] === '/api/users') {
    return requireAuth(req, res, true, (req, res) => {
      return sendJson(
        res,
        200,
        users.map(u => ({
          id: u.id,
          username: u.username,
          role: u.role,
          email: u.email,
          email_verified: u.email_verified !== false,
          google_sub: u.google_sub || null,
          created_at: u.created_at,
        })),
      );
    });
  }

  // Promote a customer to admin (admin-only). The public register endpoint
  // hardcodes role 'customer', so a customer can never self-promote.
  if (req.method === 'POST' && url.split('?')[0] === '/api/admin/promote') {
    return requireAuth(req, res, true, (req, res) => {
      return parseBody(req, (err, obj) => {
        if (err) return bodyError(res, err);
        if (!obj.username) return sendJson(res, 400, { error: 'Validation failed', details: ['username is required'] });
        if (String(obj.username).length > 50)
          return sendJson(res, 400, {
            error: 'Validation failed',
            details: ['username must be at most 50 characters'],
          });
        const user = users.find(u => u.username === obj.username);

        // No `role` in the body → legacy behaviour: customer → admin. An
        // explicit `role` is the role-management path: the admin tier may
        // grant staff/admin, only owner/super_admin may grant the privileged
        // roles. Mirrors the SQLite backend exactly.
        if (obj.role === undefined) {
          if (!user || user.role !== 'customer')
            return sendJson(res, 404, { error: 'Customer not found or already an admin' });
          user.role = 'admin';
          if (useFirestore || useSupabase) writeJSON('@users', users);
          audit('auth.role_change', {
            actor: req.user.username,
            actorRole: req.user.role,
            target: user.username,
            role: 'admin',
          });
          return sendJson(res, 200, {
            ok: true,
            user: { id: user.id, username: user.username, role: user.role, email: user.email },
          });
        }

        const target = String(obj.role);
        if (!isKnownRole(target)) return sendJson(res, 400, { error: `Unknown role: ${target}` });
        const allowed = MANAGEMENT_TIER.includes(req.user.role) ? ASSIGNABLE_BY_MANAGEMENT : ASSIGNABLE_BY_ADMIN;
        if (!allowed.includes(target)) {
          return sendJson(res, 403, { error: `Only an Owner or Super Admin can assign the ${target} role` });
        }
        if (!user) return sendJson(res, 404, { error: 'User not found' });
        user.role = target;
        if (useFirestore || useSupabase) writeJSON('@users', users);
        audit('auth.role_change', {
          actor: req.user.username,
          actorRole: req.user.role,
          target: user.username,
          role: target,
        });
        return sendJson(res, 200, {
          ok: true,
          user: { id: user.id, username: user.username, role: user.role, email: user.email },
        });
      });
    });
  }

  // ================= DATABASE BACKUP / RECOVERY (management) =================
  // The same two endpoints the SQLite backend serves, with the same envelope,
  // the same validation and the same response shape; only the dataset set and
  // the driver name differ. Owner / Super Admin: a snapshot is the whole database.
  if (req.method === 'GET' && url.split('?')[0] === '/api/admin/backup') {
    return requireAuth(req, res, MANAGEMENT_TIER, (req, res) => {
      const snapshot = buildEnvelope({
        driver: backupDriverName(),
        tables: backupDatasets(),
        generatedBy: req.user.username,
      });
      audit('backup.exported', {
        userId: req.user.id,
        username: req.user.username,
        tables: Object.keys(snapshot.tables).length,
      });
      return sendJson(res, 200, snapshot);
    });
  }
  // Take a snapshot NOW and put it in the durable store — the manual half of
  // the schedule, so a freshly configured deployment can be verified on the
  // spot instead of waiting an hour for the first timer tick. Additive: a push
  // is a new row, never an overwrite of the copy an admin relies on.
  if (req.method === 'POST' && url.split('?')[0] === '/api/admin/backup') {
    return requireAuth(req, res, MANAGEMENT_TIER, async(req, res) => {
      try {
        const result = await backupRemote.pushSnapshot(
          buildEnvelope({ driver: backupDriverName(), tables: backupDatasets(), generatedBy: req.user.username }),
          { trigger: 'manual' },
        );
        if (!result.ok) {
          // Mirrors the Express backend: 503 because the request was fine, this
          // server just has no durable store that can take the snapshot.
          return sendJson(res, 503, { ok: false, error: result.reason });
        }
        audit('backup.pushed_manual', {
          userId: req.user.id,
          username: req.user.username,
          id: result.id,
          bytes: result.bytes,
          rows: result.rows,
        });
        return sendJson(res, 200, {
          ok: true,
          source: 'durable-store',
          ...result,
          message: `Snapshot stored (${result.bytes} bytes, ${result.rows} rows)`,
        });
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: err.message });
      }
    });
  }

  // What the durable store holds right now (mirrors the Express backend).
  // Reports state — “schedule off” and “store unreachable” are things an operator
  // needs to read, not errors a status page should swallow.
  if (req.method === 'GET' && url.split('?')[0] === '/api/admin/backups') {
    return requireAuth(req, res, MANAGEMENT_TIER, async(req, res) => {
      try {
        const listed = await backupRemote.listSnapshots(20);
        return sendJson(res, 200, {
          ok: listed.ok,
          error: listed.ok ? null : listed.reason,
          scheduler: backupRemote.status(),
          // Mirrors the Express route: the newest snapshot in the store, with
          // its age and whether that age is a problem (see
          // governance/backup-remote.js summarizeLastBackup).
          last_backup: backupRemote.summarizeLastBackup(listed),
          snapshots: listed.snapshots || [],
        });
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: err.message, snapshots: [] });
      }
    });
  }

  if (req.method === 'POST' && url.split('?')[0] === '/api/admin/restore') {
    return requireAuth(req, res, MANAGEMENT_TIER, (req, res) => {
      // A snapshot is far bigger than the normal body cap, so this one route
      // gets the backup limit (mirrors the Express body-parser mount).
      return parseBodyWithLimit(req, BACKUP_MAX_BODY_BYTES, async(err, obj) => {
        if (err) return bodyError(res, err);
        const body = obj || {};
        if (body.confirm !== true) {
          return sendJson(res, 400, { error: 'confirm: true is required to restore a backup' });
        }

        // Two sources, one code path: an uploaded snapshot, or one already in
        // the durable store (which is the only source left after the container
        // — and with it the downloaded file — is gone). Both go through the
        // same envelopeError() guard, so a foreign-driver snapshot is refused
        // however it arrives.
        let payload = body.snapshot;
        let source = 'upload';
        let snapshotId = null;
        if (!payload && body.snapshot_id !== undefined && body.snapshot_id !== null) {
          const fetched = await backupRemote.fetchSnapshot(body.snapshot_id);
          if (!fetched.ok) return sendJson(res, 400, { error: fetched.reason });
          payload = fetched.envelope;
          source = 'durable-store';
          snapshotId = fetched.id;
        }
        if (!payload) {
          return sendJson(res, 400, {
            error:
              'body must carry `snapshot` (an uploaded snapshot) or `snapshot_id` ("latest" or a snapshot id from GET /api/admin/backups)',
          });
        }

        const reason = envelopeError(payload, backupDriverName());
        if (reason) return sendJson(res, 400, { error: reason });
        const result = restoreBackupDatasets(payload.tables);
        if (result.error) return sendJson(res, 400, { error: result.error });
        audit('backup.restored', {
          userId: req.user.id,
          username: req.user.username,
          tables: Object.keys(result.restored).length,
          rows: Object.values(result.restored).reduce((sum, n) => sum + n, 0),
          snapshotAt: payload.created_at || null,
          source,
          snapshotId,
        });
        return sendJson(res, 200, {
          ...restoreResult({ driver: backupDriverName(), restored: result.restored }),
          source,
          snapshot_id: snapshotId,
        });
      });
    });
  }

  // GET /api/stocktake — the recount board. Admin-tier, and computed on read for
  // the same reason as the SQLite route: a timer that sleeps with the free tier
  // is not a schedule. The same pass refreshes the stale_count flags, so this
  // board and the Alerts page can never disagree. Arithmetic in src/stocktake.js.
  if (req.method === 'GET' && url.split('?')[0] === '/api/stocktake') {
    return requireAuth(req, res, true, (req, res) => {
      const cycleDays = settings.getStocktakeCycleDays();
      const inv = getInventory();
      const locations = (inv.locations || []).map((name, index) => ({ id: index + 1, name }));

      const stock = [];
      for (const item of inv.items || []) {
        if (!item || !item.product) continue;
        for (let i = 0; i < (inv.locations || []).length; i++) {
          const name = inv.locations[i];
          if (item.locations[name] === undefined) continue; // no row -> no stock record
          stock.push({ product_id: Number(item.product.id), location_id: i + 1, quantity: Number(item.locations[name]) || 0 });
        }
      }
      const counts = (inventoryCounts.length ? inventoryCounts : readJSON('@counts') || []).map(c => ({
        product_id: Number(c.product_id),
        location_id: Number(c.location_id),
        counted_at: c.counted_at,
      }));

      const board = schedule({ locations, stock, counts, cycleDays });
      refreshStocktakeAlerts(Date.parse(board.summary.computed_at));

      return sendJson(res, 200, { ...board, cycle_days: cycleDays });
    });
  }

  if (req.method === 'GET' && url.split('?')[0] === '/api/alerts') {
    return requireAuth(req, res, true, (req, res) => {
      const status = new URL(url, 'http://localhost').searchParams.get('status') || 'active';
      // Derived alerts (movement-aware low stock + shelf life) are reconciled
      // before reading so the feed can never go stale between movements.
      refreshAlerts();
      // resolved_at is null for open alerts (SQLite returns null); Firestore
      // maps null → '' in storage, so normalize both back to null for parity.
      // expiry_date is present on every SQLite row (null for low_stock).
      const list = alerts
        .filter(a => a.status === status)
        .map(a => ({
          ...a,
          resolved_at: a.resolved_at === undefined || a.resolved_at === '' ? null : a.resolved_at,
          expiry_date: a.expiry_date === undefined || a.expiry_date === '' ? null : a.expiry_date,
        }));
      return sendJson(res, 200, list);
    });
  }

  if (
    req.method === 'PUT' &&
    url.startsWith('/api/alerts/') &&
    url.split('?')[0].endsWith('/resolve') &&
    url.split('?')[0].split('/').length === 5
  ) {
    return requireAuth(req, res, true, (req, res) => {
      const id = Number(url.split('?')[0].split('/')[3]);
      const alert = computeAlerts().find(a => a.id === id);
      if (!alert) return sendJson(res, 404, { error: 'Alert not found or already resolved' });
      alert.status = 'resolved';
      alert.resolved_at = new Date().toISOString();
      if (useFirestore || useSupabase) writeJSON('@alerts', alerts);
      return sendJson(res, 200, { ok: true, message: 'Alert resolved' });
    });
  }

  // Product photos: /images/<file> serves the image library committed under
  // backend/images (the product `image` field holds '/images/...'). Not an
  // /api path, so the route<->spec audit ignores it; traversal is blocked by
  // resolving within the images directory. MUST run before the default 404
  // writeHead below — writing the 404 first then a 200 here would throw
  // ERR_HTTP_HEADERS_SENT and crash the whole server on every image request.
  if (req.method === 'GET' && url.split('?')[0].startsWith('/images/')) {
    const imagesDir = path.join(__dirname, '..', 'images');
    const file = url.split('?')[0].slice('/images/'.length);
    const safe = path.normalize(path.join(imagesDir, file));
    if (!safe.startsWith(imagesDir + path.sep) && safe !== imagesDir) {
      return sendJson(res, 403, { error: 'Forbidden' });
    }
    if (!fs.existsSync(safe) || !fs.statSync(safe).isFile()) {
      return sendJson(res, 404, { error: 'Not found' });
    }
    res.writeHead(200, {
      'Content-Type': 'image/' + (path.extname(safe).slice(1) === 'jpg' ? 'jpeg' : path.extname(safe).slice(1)),
    });
    return fs.createReadStream(safe).pipe(res);
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not found' }));
});

function createServer(port = process.env.PORT || 4001) {
  // In Firestore mode the cloud cache must be loaded (and seeded) before any
  // request can be served — that happens inside start(), so guard against
  // calling createServer() directly and serving an empty cache.
  if (useFirestore && !store.isReady()) {
    throw new Error(
      'Firestore store is not initialized — use start() (which awaits store.init()) instead of createServer().',
    );
  }
  return server.listen(port);
}

// Firestore mode needs an async init (load the cloud cache) before any
// request can be served; JSON mode is fully synchronous as before. In JSON
// mode bootstrap() already ran at module load, so calling start() there is a
// harmless no-op re-seed (every step is guarded).
async function start(port) {
  if (useFirestore || useSupabase) await store.init();
  if (useFirestore || useSupabase) {
    if (store.isDatasetAvailable && store.isDatasetAvailable('@systemSettings')) {
      settings.configurePersistence({
        name: useSupabase ? 'supabase' : 'firestore',
        read() {
          const rows = store.read('@systemSettings');
          return Array.isArray(rows) && rows[0] && rows[0].value && typeof rows[0].value === 'object'
            ? rows[0].value
            : null;
        },
        write(value) {
          store.write('@systemSettings', [{ id: 1, value }]);
        },
      });
      if (store.flush) await store.flush();
    } else if (useSupabase) {
      console.warn(
        '[settings] Durable Supabase settings are unavailable; apply backend/supabase-settings-migration.sql. Settings will use the local file until the table exists.',
      );
    }
  }
  bootstrap();
  // Build identity for GET /api/meta (first-boot time of this container).
  process.env.INVENTRAK_STARTED_AT = process.env.INVENTRAK_STARTED_AT || new Date().toISOString();
  // Durable audit trail: pull the remote snapshot back into the local file
  // before serving (best-effort; a no-op unless AUDIT_REMOTE_* is configured).
  try {
    const { reSeedFromRemote } = require('./audit');
    await reSeedFromRemote();
  } catch {
    /* the audit trail must never block boot */
  }
  // Scheduled snapshots into the durable store (see governance/backup-remote.js).
  // Started here, in the entrypoint, and not by createServer(): a test that
  // boots the app must not leave a timer behind. The first snapshot lands ~a
  // minute after boot rather than one full interval later, so a free instance
  // that sleeps long before the hour is up has still stored one. A boot that
  // just seeded the packaged demo data is skipped entirely: there is nothing
  // real in it, and a seed must not become the newest snapshot management
  // restores.
  backupRemote.startScheduler(
    () => buildEnvelope({ driver: backupDriverName(), tables: backupDatasets(), generatedBy: 'schedule' }),
    { seededDemo: bootSeededDemoData },
  );
  // The timer is unref'd, so it never delays a shutdown; stopping it anyway
  // keeps a clean exit clean.
  process.on('SIGTERM', () => backupRemote.stopScheduler());
  process.on('SIGINT', () => backupRemote.stopScheduler());
  return createServer(port);
}

if (require.main === module) {
  start()
    .then(() => console.log(`[${DB_DRIVER}] npm-free backend running on ${process.env.PORT || 4001} (v2)`))
    .catch(err => {
      console.error(`[firestore] failed to start: ${err.message}`);
      console.error('Check your Firebase env vars (see README "Firebase (Firestore)" section).');
      // If Firestore init fails, keep the process alive with a minimal
      // health-check server so Render doesn't kill the instance.  The
      // keep-alive workflow can still ping it, and a redeploy (with
      // corrected credentials) will fix things.
      if (useFirestore || useSupabase) {
        console.error('[firestore] Starting fallback health server — fix credentials and redeploy.');
        const http = require('http');
        const body = JSON.stringify({
          status: 'error',
          message: 'Firestore init failed — redeploy with correct FIREBASE_SERVICE_ACCOUNT_JSON',
          detail: err.message,
        });
        http
          .createServer((req, res) => {
            if (req.url === '/api/openapi.json') {
              try {
                const spec = JSON.parse(
                  require('fs').readFileSync(require('path').join(__dirname, '..', 'openapi.json'), 'utf8'),
                );
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify(spec));
              } catch (_) {
                /* fall through */
              }
            }
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(body);
          })
          .listen(process.env.PORT || 4001, () => console.log('[fallback] Health server on', process.env.PORT || 4001));
      } else {
        process.exit(1);
      }
    });
}

module.exports = { createServer, start, resolveDriver, firestoreConfigured, recordNotification };
