// Post-deploy smoke test: one command that answers "did the deploy actually
// work, and is it safe to leave running?".
//
// Why this exists: the deploy that this repo pushes is a Render service whose
// reads are served from an in-memory cache. A 200 from most routes proves only
// that the process is listening, and a refused demo login is the only way to
// see the DISABLE_DEMO_ACCOUNTS gate from outside. Both facts are checked here,
// so nobody has to remember four curl commands after a release.
//
// Usage:
//   node scripts/smoke-deploy.cjs                      # production
//   node scripts/smoke-deploy.cjs http://127.0.0.1:4099
//   node scripts/smoke-deploy.cjs --skip-logins        # do not touch auth
//
// Exit code 0 = every check passed, 1 = at least one failed.
// The login checks add one failed-auth entry per demo username to the audit
// log and to the login lockout counter. That is intentional: the gate is the
// point.
const DEMO_USERNAMES = ['admin', 'customer', 'staff', 'owner', 'superadmin'];
const DEFAULT_BASE = process.env.SMOKE_BASE_URL || 'https://inventrak-api.onrender.com';

const args = process.argv.slice(2);
const skipLogins = args.includes('--skip-logins');
const base = (args.find((a) => !a.startsWith('--')) || DEFAULT_BASE).replace(/\/+$/, '');

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

async function getJson(path, timeoutMs = 45000) {
  const res = await fetch(base + path, { signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  return { status: res.status, body, text };
}

async function main() {
  console.log(`smoke: ${base}\n`);

  // 1. Readiness, not liveness. A 503 here means the instance is up but the
  //    store is not, which is exactly the state a green liveness check hides.
  try {
    const health = await getJson('/api/health', 90000);
    const ok = health.status === 200 && health.body && health.body.database === 'ok';
    record(
      'GET /api/health reports the database reachable',
      ok,
      `HTTP ${health.status} database=${health.body ? health.body.database : 'missing'}`
    );
  } catch (err) {
    record('GET /api/health reports the database reachable', false, err.message);
  }

  // 2. The public contract the clients are generated from.
  try {
    const spec = await getJson('/api/openapi.json');
    const paths = spec.body && spec.body.paths ? Object.keys(spec.body.paths).length : 0;
    record('GET /api/openapi.json serves the contract', spec.status === 200 && paths > 0, `${paths} paths`);
  } catch (err) {
    record('GET /api/openapi.json serves the contract', false, err.message);
  }

  // 3. What is actually deployed, and whether backups are armed.
  try {
    const meta = await getJson('/api/meta');
    const m = meta.body || {};
    record(
      'GET /api/meta identifies the deployment',
      meta.status === 200 && Boolean(m.commit),
      `commit ${String(m.commit).slice(0, 7)} driver=${m.driver} backup=${m.backup ? m.backup.enabled : 'missing'}`
    );
    if (m.backup && m.backup.enabled) {
      console.log(`      backup: pushed=${m.backup.pushed} last_pushed_at=${m.backup.last_pushed_at}`);
    }
  } catch (err) {
    record('GET /api/meta identifies the deployment', false, err.message);
  }

  // 4. The seeded demo logins must be refused everywhere except the demo
  //    service. The refusal is indistinguishable from a wrong password on
  //    purpose, so a 200 is the only reading that can be trusted here.
  if (skipLogins) {
    console.log('SKIP  demo logins (--skip-logins)');
  } else {
    for (const username of DEMO_USERNAMES) {
      try {
        const res = await fetch(base + '/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username, password: `${username}123`, portal: 'admin' }),
          signal: AbortSignal.timeout(45000),
        });
        const ok = res.status === 401 || res.status === 403;
        record(`demo login "${username}" is refused`, ok, `HTTP ${res.status}`);
      } catch (err) {
        record(`demo login "${username}" is refused`, false, err.message);
      }
    }
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('smoke: crashed —', err.message);
  process.exit(1);
});
