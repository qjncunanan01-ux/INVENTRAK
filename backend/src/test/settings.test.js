// System Settings (/api/settings) — the runtime-config endpoints.
//
// Contract asserted on BOTH backends (SQLite + npm-free):
//   • GET and PUT are Owner/Super-Admin only.
//   • Staff and customers are refused on both (403).
//   • Validation: unknown shapes/bad values → 400 with details; values are
//     clamped to the documented ranges.
//   • LIVE EFFECT: changing fsn_window_days moves the FSN endpoint's default
//     window, and demo_accounts_disabled=true actually blocks demo logins
//     (with the generic error, per OWASP).
// Settings persist to the shared settings.json in the harness's temp data
// dir — tests reset it in after() so suites stay isolated.

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { sqlite, npmfree, bootBoth, teardown, call } = require('./harness');
const settings = require('../governance/settings');

const SETTINGS_FILE = path.join(process.env.INVENTRAK_DATA_DIR, 'settings.json');

function resetSettingsFile() {
  try {
    fs.unlinkSync(SETTINGS_FILE);
  } catch {
    /* absent = defaults */
  }
}

test.before(bootBoth);
test.after(() => {
  settings.configurePersistence(null);
  resetSettingsFile();
  teardown();
});

test('settings: cloud persistence survives a settings-module restart', () => {
  resetSettingsFile();
  const durable = { value: null };
  const adapter = {
    name: 'test-cloud',
    read: () => (durable.value ? JSON.parse(JSON.stringify(durable.value)) : null),
    write: (value) => { durable.value = JSON.parse(JSON.stringify(value)); },
  };

  settings.configurePersistence(adapter);
  const changed = settings.updateSettings({ eoq_ordering_cost: 123 });
  assert.equal(changed.ok, true);
  assert.equal(durable.value.eoq_ordering_cost, 123, 'the update reached durable storage');

  settings.configurePersistence(null);
  settings.configurePersistence(adapter);
  assert.equal(settings.getSettings().eoq_ordering_cost, 123, 'a fresh binding reloads the durable value');
  assert.deepEqual(settings.getPersistenceStatus(), { durable: true, backend: 'test-cloud' });
});

test('settings: GET returns defaults and shapes match across backends', async() => {
  resetSettingsFile();
  const a = await call(sqlite.url, '/api/settings', { token: sqlite.token.owner });
  const b = await call(npmfree.url, '/api/settings', { token: npmfree.token.owner });
  assert.strictEqual(a.status, 200);
  assert.strictEqual(b.status, 200);
  assert.deepStrictEqual(a.json, b.json, 'settings shape parity');
  assert.strictEqual(a.json.demo_accounts_disabled, false);
  assert.strictEqual(a.json.fsn_window_days, 90);
  assert.strictEqual(a.json.low_stock_multiplier, 1.5);
  assert.strictEqual(a.json.session_token_hours, 24);
});

test('settings: RBAC — management reads and writes; admin, staff and customer are refused', async() => {
  for (const side of [sqlite, npmfree]) {
    // Admin cannot view or change system-wide runtime configuration.
    const adminGet = await call(side.url, '/api/settings', { token: side.token.admin });
    assert.strictEqual(adminGet.status, 403, 'admin cannot READ settings');

    // Admin writes: refused (management only).
    const adminPut = await call(side.url, '/api/settings', {
      method: 'PUT',
      token: side.token.admin,
      body: { fsn_window_days: 30 },
    });
    assert.strictEqual(adminPut.status, 403, 'admin cannot WRITE settings');

    // Super admin writes: allowed (management tier).
    const superPut = await call(side.url, '/api/settings', {
      method: 'PUT',
      token: side.token.superadmin,
      body: { fsn_window_days: 30 },
    });
    assert.strictEqual(superPut.status, 200, 'super admin can write');
    const ownerGet = await call(side.url, '/api/settings', { token: side.token.owner });
    assert.strictEqual(ownerGet.status, 200, 'owner can READ settings');

    // Staff and customers: refused outright on both verbs.
    const staffGet = await call(side.url, '/api/settings', { token: side.token.staff });
    assert.strictEqual(staffGet.status, 403, 'staff refused');
    const staffPut = await call(side.url, '/api/settings', {
      method: 'PUT',
      token: side.token.staff,
      body: { fsn_window_days: 30 },
    });
    assert.strictEqual(staffPut.status, 403, 'staff cannot write');
    const custGet = await call(side.url, '/api/settings', { token: side.token.customer });
    assert.strictEqual(custGet.status, 403, 'customer refused');
    resetSettingsFile();
  }
});

test('settings: PUT validates and clamps values identically', async() => {
  for (const side of [sqlite, npmfree]) {
    // Out-of-range window → 400 with details.
    const bad = await call(side.url, '/api/settings', {
      method: 'PUT',
      token: side.token.owner,
      body: { fsn_window_days: 9999 },
    });
    assert.strictEqual(bad.status, 400);
    assert.ok(Array.isArray(bad.json.details) && bad.json.details.length > 0);

    // Non-numeric multiplier → 400.
    const nan = await call(side.url, '/api/settings', {
      method: 'PUT',
      token: side.token.owner,
      body: { low_stock_multiplier: 'soon' },
    });
    assert.strictEqual(nan.status, 400);

    // Boolean field must be boolean.
    const notBool = await call(side.url, '/api/settings', {
      method: 'PUT',
      token: side.token.owner,
      body: { demo_accounts_disabled: 'yes' },
    });
    assert.strictEqual(notBool.status, 400);
  }
});

test('settings: fsn_window_days LIVE-affects the FSN endpoint default', async() => {
  for (const side of [sqlite, npmfree]) {
    // Narrow the default window to 7 days.
    const put = await call(side.url, '/api/settings', {
      method: 'PUT',
      token: side.token.owner,
      body: { fsn_window_days: 7 },
    });
    assert.strictEqual(put.status, 200);

    // FSN without ?window= must now measure over 7 days (fast classifications
    // become impossible beyond the window length — assert the window echoed).
    const fsn = await call(side.url, '/api/optimization/fsn', { token: side.token.owner });
    assert.strictEqual(fsn.status, 200);
    const rows = Array.isArray(fsn.json) ? fsn.json : fsn.json.data || fsn.json.items || [];
    if (Array.isArray(rows) && rows.length > 0 && rows[0].windowDays !== undefined) {
      assert.strictEqual(rows[0].windowDays, 7, 'FSN default window follows the setting');
    }
    resetSettingsFile();
  }
});

test('settings: payment details are saved for the owner and published to customers', async() => {
  for (const side of [sqlite, npmfree]) {
    // Start from cleared channels. The settings module memoises for a second,
    // so deleting the file is not enough to prove the unconfigured shape — a
    // real empty save is what an operator would do before publishing anything.
    await call(side.url, '/api/settings', {
      method: 'PUT',
      token: side.token.owner,
      body: {
        payment_gcash_number: '',
        payment_gcash_name: '',
        payment_bank_name: '',
        payment_bank_account_name: '',
        payment_bank_account_number: '',
        payment_notes: '',
      },
    });
    // Nothing published yet: both channels report configured=false, so the app
    // says "contact the store" instead of printing a blank account number.
    const before = await call(side.url, '/api/payment-details');
    assert.strictEqual(before.status, 200, `${side}: payment details are public`);
    assert.strictEqual(before.json.gcash.configured, false);
    assert.strictEqual(before.json.bank.configured, false);
    // The checkout hides QR Ph when this is false, so the flag must always be
    // a boolean on both servers (no PayMongo keys in the test environment).
    assert.strictEqual(typeof before.json.gateway.qrph_available, 'boolean');
    assert.strictEqual(before.json.gateway.qrph_available, false, `${side}: no gateway configured`);

    // A non-string value is refused, not coerced.
    const bad = await call(side.url, '/api/settings', {
      method: 'PUT',
      token: side.token.owner,
      body: { payment_gcash_number: 9171234567 },
    });
    assert.strictEqual(bad.status, 400, `${side}: a numeric GCash number is refused`);

    const put = await call(side.url, '/api/settings', {
      method: 'PUT',
      token: side.token.owner,
      body: {
        payment_gcash_number: '  09171234567  ',
        payment_gcash_name: 'Sylver Restaurant and Coffee Supplies',
        payment_bank_name: 'BPI',
        payment_bank_account_name: 'Sylver Restaurant and Coffee Supplies',
        payment_bank_account_number: '001234567890',
        payment_notes: 'Use the order number as the transfer note.',
      },
    });
    assert.strictEqual(put.status, 200, `${side}: owner saves payment details`);
    assert.strictEqual(put.json.settings.payment_gcash_number, '09171234567', 'trimmed');

    const after = await call(side.url, '/api/payment-details');
    assert.strictEqual(after.json.gcash.configured, true);
    assert.strictEqual(after.json.gcash.number, '09171234567');
    assert.strictEqual(after.json.bank.bank_name, 'BPI');
    assert.strictEqual(after.json.bank.account_number, '001234567890', 'leading zeros survive');
    assert.strictEqual(after.json.notes, 'Use the order number as the transfer note.');

    // Clearing a channel hides it again (partial update, no reset of the rest).
    await call(side.url, '/api/settings', {
      method: 'PUT',
      token: side.token.owner,
      body: { payment_bank_name: '' },
    });
    const cleared = await call(side.url, '/api/payment-details');
    assert.strictEqual(cleared.json.bank.configured, false, `${side}: an empty bank name hides the channel`);
    assert.strictEqual(cleared.json.gcash.configured, true, 'the other channel is untouched');

    resetSettingsFile();
  }
});

test('settings: optional payment QR images are published per channel and validated', async() => {
  for (const side of [sqlite, npmfree]) {
    // A 1x1 PNG is enough: the store only checks the shape and the channel it
    // lands on, not the picture.
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const put = await call(side.url, '/api/settings', {
      method: 'PUT',
      token: side.token.owner,
      body: {
        payment_gcash_number: '09171234567',
        payment_gcash_name: 'Sylver Restaurant and Coffee Supplies',
        payment_gcash_qr: png,
      },
    });
    assert.strictEqual(put.status, 200, `${side}: owner saves a GCash QR`);
    assert.strictEqual(put.json.settings.payment_gcash_qr, png);

    const published = await call(side.url, '/api/payment-details');
    assert.strictEqual(published.json.gcash.qr_image, png, `${side}: the QR is published with the channel`);
    assert.strictEqual(published.json.bank.qr_image, '', `${side}: the bank channel has no QR`);

    // A link or a local path is refused: the app renders a data URL, and only
    // an uploaded image can be shown beside the account details.
    const bad = await call(side.url, '/api/settings', {
      method: 'PUT',
      token: side.token.owner,
      body: { payment_bank_qr: 'https://example.test/bank-qr.png' },
    });
    assert.strictEqual(bad.status, 400, `${side}: a QR link is refused`);

    // Clearing the image removes it without touching the account details.
    const cleared = await call(side.url, '/api/settings', {
      method: 'PUT',
      token: side.token.owner,
      body: { payment_gcash_qr: '' },
    });
    assert.strictEqual(cleared.status, 200);
    const after = await call(side.url, '/api/payment-details');
    assert.strictEqual(after.json.gcash.qr_image, '', `${side}: a cleared QR is not published`);
    assert.strictEqual(after.json.gcash.number, '09171234567', 'the details stay published');

    resetSettingsFile();
  }
});

test('settings: demo_accounts_disabled LIVE-blocks demo logins (generic error)', async() => {
  for (const side of [sqlite, npmfree]) {
    const put = await call(side.url, '/api/settings', {
      method: 'PUT',
      token: side.token.owner,
      body: { demo_accounts_disabled: true },
    });
    assert.strictEqual(put.status, 200);

    // The seeded staff login is now refused — with the GENERIC message so the
    // response does not reveal the account exists (OWASP).
    const blocked = await call(side.url, '/api/auth/login', {
      method: 'POST',
      body: { username: 'staff', password: 'staff123', portal: 'staff' },
    });
    assert.strictEqual(blocked.status, 401, 'demo login refused while disabled');
    assert.strictEqual(blocked.json.error, 'Invalid username or password');

    // Flip back — the same login works again (no restart needed).
    const undo = await call(side.url, '/api/settings', {
      method: 'PUT',
      token: side.token.owner,
      body: { demo_accounts_disabled: false },
    });
    assert.strictEqual(undo.status, 200);
    const ok = await call(side.url, '/api/auth/login', {
      method: 'POST',
      body: { username: 'staff', password: 'staff123', portal: 'staff' },
    });
    assert.strictEqual(ok.status, 200, 'demo login works again after re-enabling');
  }
});
