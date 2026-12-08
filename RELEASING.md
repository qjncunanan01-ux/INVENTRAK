# Releasing INVENTRAK

The ritual for shipping the two phone apps, plus what to check before you call a
build released. Written after the 1.3.3 / 1.5.2 release, where every step had to
be reconstructed from memory and the "Latest" badge landed on the wrong release.

## 1. Decide the version

Two places, always bumped together, or an installed app cannot tell it is old:

| App | File | Fields |
|---|---|---|
| Customer | `mobile-client/app.json` | `expo.version`, `expo.android.versionCode` |
| Staff | `staff-client/app.json` | `expo.version`, `expo.android.versionCode` |

- `version` is what users see (semver, e.g. `1.3.3`).
- `versionCode` must be **strictly greater** than the published one or Android
  refuses the update. Customer was 4 at 1.3.3, staff 3 at 1.5.2.
- No file needs a matching number: `/api/meta` reads both `app.json`s at runtime
  (`backend/src/app-versions.js`), and the apps compare that against
  `Constants.expoConfig.version` and show an "Update available" alert. Bump
  the file; the notice follows automatically.

## 2. Build

- Customer: `cd mobile-client && bash scripts/local-release-build.sh`
- Staff: `cd staff-client && bash scripts/local-release-build.sh`

Both sign with the **local** keystore, not the EAS key. EAS cloud builds are
quota-blocked for this account; the local path is in
[`mobile-client/LOCAL-BUILD.md`](mobile-client/LOCAL-BUILD.md).

**Signing identity must never change.** Both `.keystore/` folders are
git-ignored, so an encrypted copy lives off-machine at
`OneDrive/INVENTRAK-release-keys/`; losing it means every installed app must be
uninstalled before the next build. The escrow passphrase is in the owner's
password manager only, never in that folder.

Sizing, shrink flags and their caveats: [`mobile-client/LOCAL-BUILD.md`](mobile-client/LOCAL-BUILD.md).

## 3. Verify the artifact

```bash
BT="$LOCALAPPDATA/Android/Sdk/build-tools/36.1.0"
"$BT/aapt.exe" dump badging mobile-client/INVENTRAK-production.apk | head -1
"$BT/apksigner.bat" verify --print-certs mobile-client/INVENTRAK-production.apk | head -2
sha256sum mobile-client/INVENTRAK-production.apk
```

Expect the package id (`com.inventrak.mobile` / `com.inventrak.staff`), the
versionName and versionCode from step 1, and the certificate DN from the
keystore. Never publish an APK whose signer you did not check.

## 4. Publish

```bash
GH="/c/Program Files/GitHub CLI/gh.exe"
TOKEN=$(printf 'protocol=https\nhost=github.com\n\n' | git credential fill | sed -n 's/^password=//p')
export GH_TOKEN="$TOKEN"

"$GH" release create apk-v<version>-<yyyyMMdd> <apk> \
  --repo qjncunanan01-ux/INVENTRAK \
  --title "Sylver's Customer APK v<version> (local build)" \
  --notes "… commit sha … checksum … uninstall the EAS build once …"
```

Rules that were learned the hard way:

- **Put the SHA-256 in the notes.** Users sideload 90–115 MB files; the digest
  is the only way for them to check what they got.
- **Name the commit** the APK was built from in the notes.
- **Tag convention:** `apk-v<version>-<date>` for customer,
  `apk-staff-v<version>-<date>` for staff. Releases are the delivery channel;
  local git tags are not created.
- **`--latest` is per release, not per tag.** Creating the staff release after
  the customer one moves the badge to staff. Ship staff first, or re-point it
  afterwards with `gh release edit <tag> --latest`.
- Say plainly that the build is locally signed, so a user with the EAS build
  uninstalls once.

## 5. What CI runs (and what it does not)

`.github/workflows/ci.yml` runs backend `verify`, the admin Vitest suite and a
Vite build, then Playwright against `admin-login`, `order-flow` and
`admin-ledgers`. The ledger spec is the one that catches role-tier wiring (its
backup tests sign in as owner because `/backup` is management-tier).

`e2e/visual-regression.spec.js` is **deliberately excluded**. Its baselines are
git-ignored (per-machine rendering), so in CI there is nothing to compare
against; run it locally with `npx playwright test visual-regression
--update-snapshots` when changing the admin layout.

## 6. Before a demo — check the deployed API, not just the APK

```bash
curl -s https://inventrak-api.onrender.com/api/meta
```

Read three things:

- `driver` — should be `supabase`. A `sqlite` driver on Render means state is
  lost on the next deploy.
- `audit.enabled` — should be `true`, otherwise there is no durable trail.
- `backup.enabled` + `last_pushed_at` — the scheduler is configured and has
  actually pushed a snapshot. `last_pushed_at: null` after the instance has been
  up longer than `interval_minutes` means snapshots are not landing.

Two known gaps, verified 2026-12-08 and **still open** (they need the Render
dashboard, not a code change):

1. **Demo logins are live in production.** `POST /api/auth/login` with
   `owner/owner123` returns a valid owner session. That is intentional for the
   capstone demo, but it means the owner account has a published password. If
   this should stop, remove/rotate the demo accounts in the deployed store and
   flip whatever the deploy uses to disable demo seeding — decide before the
   submission, not after.
2. **Token secret — verified set.** The server runs `server_npmfree.js`, whose
   HMAC secret is `NPMFREE_TOKEN_SECRET` (the SQLite `JWT_SECRET` is irrelevant
   on this deploy). A read-only probe on 2026-12-08 signed a demo token with the
   repo's public fallback secret and called `GET /api/admin/backup`: the server
   answered `Invalid or expired token` (403), while a genuine login token works.
   So the deployed secret is not the public one. Re-run that probe if the deploy
   target changes.
