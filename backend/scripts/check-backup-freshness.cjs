// Is the scheduled backup still alive? One request, one exit code.
//
// Why this exists: a running scheduler and a scheduler that stopped three days
// ago look identical from outside — `/api/health` is green either way, because a
// backup failing does not make reads fail. `/api/meta` already carries the last
// push outcome, so the check is a read of that plus an age comparison.
//
// What it catches, in the order it is likely:
//   • backup.enabled false   — the durable store is not configured at all
//   • backup.last_error set  — pushes are being REFUSED (missing table, bad key)
//   • no snapshot yet        — the store is configured but nothing ever landed
//   • snapshot too old       — pushes stopped silently
//
// Usage:
//   node scripts/check-backup-freshness.cjs                  # production
//   node scripts/check-backup-freshness.cjs <base-url>
//   node scripts/check-backup-freshness.cjs --max-age-hours 8
//
// The default age limit is 36 hours, not 2 × the 60-minute interval. The free
// Render instance sleeps when idle and keeps its state only while warm, so a
// quiet night legitimately produces no push; 36 hours proves the scheduler runs
// while still surviving that. Exit code 0 = healthy, 1 = needs a human.
//
// Note on exit: this sets process.exitCode and falls out of main() instead of
// calling process.exit(). Calling exit while fetch's socket is still closing
// trips a libuv assertion on Windows, so the CI-visible code turned into 127
// instead of 1 — still a failure, but an unreadable one.
const DEFAULT_BASE = process.env.SMOKE_BASE_URL || 'https://inventrak-api.onrender.com';
const DEFAULT_MAX_AGE_HOURS = 36;

const args = process.argv.slice(2);
const base = (args.find((a) => !a.startsWith('--') && !/^\d+$/.test(a)) || DEFAULT_BASE).replace(/\/+$/, '');
const ageFlagIndex = args.indexOf('--max-age-hours');
const maxAgeHours = ageFlagIndex === -1 ? DEFAULT_MAX_AGE_HOURS : Number(args[ageFlagIndex + 1]);
const maxAgeMs = (Number.isFinite(maxAgeHours) ? maxAgeHours : DEFAULT_MAX_AGE_HOURS) * 3600 * 1000;

function fail(message) {
  console.log(`FAIL  ${message}`);
  process.exitCode = 1;
}

async function main() {
  console.log(`backup freshness: ${base} (max age ${maxAgeMs / 3600000}h)\n`);

  let meta;
  try {
    const res = await fetch(`${base}/api/meta`, { signal: AbortSignal.timeout(45000) });
    if (res.status !== 200) return fail(`GET /api/meta answered HTTP ${res.status}`);
    meta = await res.json();
  } catch (err) {
    return fail(`GET /api/meta did not answer — ${err.message}`);
  }

  const backup = meta.backup;
  if (!backup) return fail('the response carries no backup block — is this an INVENTRAK backend?');

  console.log(`      enabled=${backup.enabled} pushed=${backup.pushed} table=${backup.table} interval=${backup.interval_minutes}m`);
  console.log(`      last_pushed_at=${backup.last_pushed_at} last_error=${backup.last_error}`);

  if (!backup.enabled) {
    return fail('the durable backup store is not configured on the server (BACKUP_REMOTE_* / SUPABASE_* missing)');
  }
  if (backup.last_error) {
    return fail(`the last backup push was refused: ${backup.last_error}`);
  }
  if (!backup.last_pushed_at) {
    return fail('no snapshot has ever been pushed — check the [backup] log line at boot');
  }

  const ageMs = Date.now() - Date.parse(backup.last_pushed_at);
  if (!Number.isFinite(ageMs)) return fail(`last_pushed_at is not a date: ${backup.last_pushed_at}`);
  const ageHours = ageMs / 3600000;
  if (ageMs > maxAgeMs) {
    return fail(`the newest snapshot is ${ageHours.toFixed(1)}h old (limit ${maxAgeMs / 3600000}h) — the scheduler has stopped pushing`);
  }

  console.log(`\nPASS  newest snapshot is ${ageHours.toFixed(1)}h old`);
}

main().catch((err) => fail(`crashed — ${err.message}`));
