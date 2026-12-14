const express = require('express');
const router = express.Router();
const { remoteStatus } = require('../../audit');
const { status: backupStatus } = require('../../governance/backup-remote');
const { targetMarginPercent } = require('../../insights/costing');
const appVersions = require('../../app-versions');
const { getPaymentDetails } = require('../../governance/settings');
const { qrphUnavailableReason } = require('../../payments');

// GET /api/meta — public build/driver identity (no auth: nothing sensitive).
//
// Why it exists: during the QR rollout a stale APK and a stale browser tab
// both masqueraded as "the system is broken". Every client surface can now
// display what it is running against, so "which build am I on?" is a glance,
// not an investigation. The git commit comes from Render's automatic
// RENDER_GIT_COMMIT (falls back to GIT_COMMIT, then null for local runs).
//
// This endpoint intentionally mirrors the npm-free server's /api/meta handler
// (same shape) — the contract test asserts both stay identical.

// Accepts the bare sha, "sha:<sha>" (GitHub Actions), or "refs/heads/main"
// (commit-ish) and returns just the short-ish sha, or null.
function normalizeCommit(raw) {
  const value = String(raw || '').trim();
  if (!value) return null;
  if (/^[0-9a-f]{7,40}$/i.test(value)) return value.toLowerCase();
  if (/^sha:[0-9a-f]{7,40}$/i.test(value)) return value.slice(4).toLowerCase();
  return null;
}

// This endpoint is public, so it stops at the table name and the last push. The
// sink/storage URL names the Supabase project, and no client reads it (the admin
// console shows the table and the interval, not the URL).
//
// Masked to null rather than deleted: the key stays, so the documented shape and
// the sqlite/npm-free contract test are unchanged, and an operator reading it
// sees "withheld", not "missing". GET /api/admin/backups carries the real value.
function redactUrl(block) {
  return { ...block, url: null };
}

// GET /api/payment-details — public. Where a customer sends a manual payment.
//
// The store takes GCash and bank transfer without a gateway, so the customer
// app has to show the real account details before the customer transfers. This
// is public because the customer has not signed in yet at checkout, and it
// exposes only what the store chooses to publish in Settings — never a token,
// a key, or the settings document. An empty channel is reported as not
// configured, so the app can say "contact the store" instead of showing blanks.
router.get('/payment-details', (req, res) => {
  res.json({
    ok: true,
    ...getPaymentDetails(),
    // Is the QR Ph gateway taking real money on THIS deployment? A store that
    // never connected PayMongo, or that only holds a test key, answers false,
    // and the checkout then stops offering QR Ph instead of sending the buyer
    // to a test page. The manual channels need no such flag: their `configured`
    // bit says it all.
    gateway: { qrph_available: !qrphUnavailableReason() },
  });
});

router.get('/meta', (req, res) => {
  res.json({
    ok: true,
    name: 'inventrak-backend',
    version: require('../../../package.json').version || null,
    commit: normalizeCommit(process.env.RENDER_GIT_COMMIT || process.env.GIT_COMMIT),
    driver: 'sqlite',
    startedAt: process.env.INVENTRAK_STARTED_AT || null,
    // Is the audit trail durable? Derived from the same Supabase config the
    // driver uses, so this reads true on any Supabase-backed deploy. Exposes
    // the table, never the key or the project URL.
    audit: redactUrl(remoteStatus()),
    // Is there a scheduled backup, and where does it go? Same derivation rule
    // as the audit sink above — the durable store is this deployment's own
    // Supabase project unless BACKUP_REMOTE_* points elsewhere. Exposes the
    // shape and the last push, never the key.
    backup: redactUrl(backupStatus()),
    // The margin policy the admin console's margin panel grades against. It
    // lives in an env var (COSTING_TARGET_MARGIN), so hardcoding 30 in the
    // client would quietly disagree with the server the moment someone changes
    // it — the panel would flag healthy products using a different target.
    costing: {
      target_margin_percent: targetMarginPercent(),
    },
    // Latest shipped app versions (from each app.json), so an installed app
    // can say "an update exists" without anyone messaging testers.
    apps: appVersions,
    time: new Date().toISOString(),
  });
});

module.exports = router;
