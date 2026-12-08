// Seeded demo credentials (admin/admin123, customer/customer123, staff/staff123,
// owner/owner123, superadmin/super123) exist so a fresh deployment is
// immediately demoable. The OWASP checklist forbids leaving default accounts
// active in production, so these logins can be refused while the rows stay put:
// blocking is reversible and never breaks the audit/order rows that point at
// the account, unlike deleting the users.
//
// The gate reads the env var at call time so tests can flip it per-run and
// so both backends share one source of truth.
//
// WHERE it is turned on, so nobody has to rediscover this:
//   • render.yaml (inventrak-api, production)  — DISABLE_DEMO_ACCOUNTS=true
//   • render.staging.yaml                      — DISABLE_DEMO_ACCOUNTS=true
//   • render.demo.yaml                         — false, on purpose: the seeded
//     logins are the demo.
//   • Live switch, no deploy needed: Governance → System Settings
//     (demo_accounts_disabled, src/governance/settings.js). Either one blocks.
//
// Turning it on locks those five usernames out, so a deployment must already
// have a real account (a non-seeded username) promoted to owner — registering
// one and promoting it in the admin Accounts page is the only supported way.
const DEMO_USERNAMES = Object.freeze(['admin', 'customer', 'staff', 'owner', 'superadmin']);

function demoAccountsDisabled() {
  return process.env.DISABLE_DEMO_ACCOUNTS === 'true';
}

// True when this username is a seeded demo account AND demo accounts are
// disabled by the operator. Regular accounts are never affected.
function isDemoAccountBlocked(username) {
  return demoAccountsDisabled() && DEMO_USERNAMES.includes(String(username).toLowerCase());
}

module.exports = { DEMO_USERNAMES, demoAccountsDisabled, isDemoAccountBlocked };
