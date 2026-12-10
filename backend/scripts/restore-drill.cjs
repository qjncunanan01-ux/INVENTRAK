// Restore drill: prove that a snapshot can actually be put back.
//
// A backup nobody has restored is a belief, not a fact. This script takes a
// snapshot from the running API, restores it over the live database through the
// real POST /api/admin/restore route, and then re-reads the data to check that
// every row count came back the way the snapshot said it would.
//
// It is DESTRUCTIVE by design — a restore deletes and re-inserts every row — so
// it does nothing until you pass --confirm. Without it you get a dry run: the
// snapshot is downloaded and counted, and the current counts are printed.
//
// Usage (owner or super admin credentials are required):
//   node scripts/restore-drill.cjs --username owner --password '…'
//   node scripts/restore-drill.cjs --username owner --password '…' --confirm
//   node scripts/restore-drill.cjs --base-url http://127.0.0.1:4002 \
//     --username owner --password owner123 --confirm
//
// Exit code 0 = the drill passed, 1 = something failed.
const args = process.argv.slice(2);

function arg(name, fallback) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}

const base = (arg('base-url', process.env.RESTORE_DRILL_BASE_URL || 'http://127.0.0.1:4001')).replace(/\/+$/, '');
const username = arg('username', process.env.RESTORE_DRILL_USER || '');
const password = arg('password', process.env.RESTORE_DRILL_PASSWORD || '');
const confirm = args.includes('--confirm');

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

async function call(method, path, { token, body } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(60000),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, body: json, text };
}

// The four ledgers a person can compare by eye after a restore. Each reader
// returns a number that must match the snapshot's own row count for that table.
const READERS = [
  { table: 'products', label: 'products', read: async (t) => countArray(await call('GET', '/api/products', { token: t })) },
  { table: 'stock', label: 'stock rows', read: async (t) => countStock(await call('GET', '/api/inventory', { token: t })) },
  { table: 'order_inquiries', label: 'order inquiries', read: async (t) => countArray(await call('GET', '/api/order-inquiries', { token: t })) },
  { table: 'sales_transactions', label: 'sales', read: async (t) => countArray(await call('GET', '/api/sales', { token: t })) },
];

function countArray(res) {
  if (res.status !== 200 || !Array.isArray(res.body)) return null;
  return res.body.length;
}

// /api/inventory returns one row per product with its per-location quantities,
// not one row per stock record, so add up the cells instead.
function countStock(res) {
  if (res.status !== 200 || !res.body || !Array.isArray(res.body.items)) return null;
  return res.body.items.reduce((sum, item) => sum + Object.keys(item.locations || {}).length, 0);
}

async function main() {
  if (!username || !password) {
    console.error('restore-drill: --username and --password are required (owner or super admin).');
    process.exit(1);
  }

  console.log(`restore drill: ${base}`);
  console.log(confirm ? 'mode: RESTORE (destructive)' : 'mode: dry run (add --confirm to restore)\n');

  const login = await call('POST', '/api/auth/login', { body: { username, password, portal: 'admin' } });
  const token = login.body && login.body.token;
  const role = login.body && login.body.user ? login.body.user.role : null;
  const management = role === 'owner' || role === 'super_admin';
  record('sign in as an owner or super admin', login.status === 200 && Boolean(token) && management, `HTTP ${login.status} role=${role || 'none'}`);
  if (!token || !management) {
    console.log('\nCannot continue without management credentials.');
    process.exit(1);
  }

  // 1. Download a snapshot of the database as it is right now, through the same
  //    endpoint an operator would use.
  const snap = await call('GET', '/api/admin/backup', { token });
  const tables = snap.body && snap.body.tables;
  record('GET /api/admin/backup returns a snapshot', snap.status === 200 && Boolean(tables), `HTTP ${snap.status} tables=${tables ? Object.keys(tables).length : 0}`);
  if (!tables) process.exit(1);

  const expected = {};
  for (const reader of READERS) {
    expected[reader.table] = Array.isArray(tables[reader.table]) ? tables[reader.table].length : null;
  }
  console.log(`      snapshot ${snap.body.created_at || '(no timestamp)'} — ` + Object.entries(expected).map(([k, v]) => `${k}=${v === null ? 'n/a' : v}`).join(', '));

  // 2. What the API serves before the restore, for comparison.
  const before = {};
  for (const reader of READERS) {
    before[reader.table] = await reader.read(token);
  }

  if (!confirm) {
    console.log('      current: ' + READERS.map((r) => `${r.table}=${before[r.table]}`).join(', '));
    console.log('\nDry run only. Re-run with --confirm to restore this snapshot over the database.');
    process.exit(0);
  }

  // 3. Restore the snapshot through the real route, with the real flag.
  const restored = await call('POST', '/api/admin/restore', {
    token,
    body: { confirm: true, snapshot: { ...snap.body, tables } },
  });
  record('POST /api/admin/restore accepts the snapshot', restored.status === 200 && Boolean(restored.body && restored.body.restored), `HTTP ${restored.status}`);
  if (restored.status !== 200) {
    console.log(`      ${restored.text.slice(0, 300)}`);
    process.exit(1);
  }

  // 4. The restore reports its own per-table counts. They must equal the
  //    snapshot's, not the pre-restore state.
  const restoredTables = restored.body.restored || {};
  for (const [table, want] of Object.entries(expected)) {
    if (want === null) continue;
    const got = restoredTables[table];
    record(`restore wrote ${table}`, Number(got) === want, `restored=${got} snapshot=${want}`);
  }

  // 5. Read the data back over HTTP. This is the step that catches a restore
  //    that wrote rows the API cannot then serve.
  for (const reader of READERS) {
    const want = expected[reader.table];
    if (want === null) continue;
    const after = await reader.read(token);
    record(`${reader.label} served after the restore`, after === want, `after=${after} snapshot=${want} before=${before[reader.table]}`);
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('restore-drill: crashed —', err.message);
  process.exit(1);
});
