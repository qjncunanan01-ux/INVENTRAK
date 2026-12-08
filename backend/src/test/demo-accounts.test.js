// OWASP: no default/test accounts in production. The seeded demo credentials
// (admin/admin123, customer/customer123) are rejected with the generic error
// whenever DISABLE_DEMO_ACCOUNTS=true — verified end-to-end on both backends
// by flipping the env var at runtime (the gate reads it per request).
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { sqlite, npmfree, bootBoth, teardown, call } = require('./harness');
const { isDemoAccountBlocked } = require('../auth/demo-accounts');

before(async() => {
  await bootBoth();
});
after(() => {
  teardown();
});

test('isDemoAccountBlocked unit behavior', () => {
  const prev = process.env.DISABLE_DEMO_ACCOUNTS;
  try {
    delete process.env.DISABLE_DEMO_ACCOUNTS;
    assert.strictEqual(isDemoAccountBlocked('admin'), false);
    assert.strictEqual(isDemoAccountBlocked('customer'), false);
    process.env.DISABLE_DEMO_ACCOUNTS = 'true';
    assert.strictEqual(isDemoAccountBlocked('admin'), true);
    assert.strictEqual(isDemoAccountBlocked('ADMIN'), true, 'case-insensitive');
    assert.strictEqual(isDemoAccountBlocked('customer'), true);
    assert.strictEqual(isDemoAccountBlocked('realuser'), false, 'real accounts never blocked');
    process.env.DISABLE_DEMO_ACCOUNTS = 'false';
    assert.strictEqual(isDemoAccountBlocked('admin'), false);
  } finally {
    if (prev === undefined) delete process.env.DISABLE_DEMO_ACCOUNTS;
    else process.env.DISABLE_DEMO_ACCOUNTS = prev;
  }
});

test('DISABLE_DEMO_ACCOUNTS=true blocks seeded logins on both backends', async() => {
  const prev = process.env.DISABLE_DEMO_ACCOUNTS;
  try {
    process.env.DISABLE_DEMO_ACCOUNTS = 'true';
    for (const side of [sqlite, npmfree]) {
      // EVERY seeded account, not just admin: owner/owner123 is the one the
      // production API still accepted, and it carries the widest powers, so a
      // gate that covered only admin/customer would have looked green here
      // while the real hole stayed open.
      for (const [username, password, portal] of [
        ['admin', 'admin123', 'admin'],
        ['customer', 'customer123', 'customer'],
        ['staff', 'staff123', 'staff'],
        ['owner', 'owner123', 'admin'],
        ['superadmin', 'super123', 'admin'],
      ]) {
        // Correct credentials but a disabled demo account -> generic 401.
        const blocked = await call(side.url, '/api/auth/login', {
          method: 'POST',
          body: { username, password, portal },
        });
        assert.strictEqual(blocked.status, 401, `${username} demo login blocked`);
        assert.strictEqual(blocked.json.error, 'Invalid username or password', 'generic message, no account hint');
      }

      // A real account still works.
      const reg = await call(side.url, '/api/auth/register', {
        method: 'POST',
        body: {
          username: 'realperson',
          password: 'Str0ng!Pass',
          email: 'realperson@example.com',
          phone: '09171234567',
        },
      });
      assert.strictEqual(reg.status, 200, 'register works while demo accounts are disabled');
      const login = await call(side.url, '/api/auth/login', {
        method: 'POST',
        body: { username: 'realperson', password: 'Str0ng!Pass' },
      });
      assert.strictEqual(login.status, 200, 'real account login works');
    }
  } finally {
    if (prev === undefined) delete process.env.DISABLE_DEMO_ACCOUNTS;
    else process.env.DISABLE_DEMO_ACCOUNTS = prev;
  }
});

// The tests above prove the flag WORKS; this one proves the deployment we ship
// actually sets it. Without it a future edit to render.yaml could reopen the
// live API and every test would still pass — which is exactly how owner123
// stayed reachable while the code was already able to block it.
test('the production blueprint turns the seeded logins off', () => {
  const blueprint = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'render.yaml'), 'utf8');
  const api = blueprint
    .split(/\r?\n  - type: web\r?\n/)
    .find((block) => block.includes('name: inventrak-api'));
  assert.ok(api, 'render.yaml still declares the inventrak-api service');
  assert.match(
    api,
    /key: DISABLE_DEMO_ACCOUNTS\r?\n\s+value: "true"/,
    'inventrak-api must set DISABLE_DEMO_ACCOUNTS=true',
  );
});
