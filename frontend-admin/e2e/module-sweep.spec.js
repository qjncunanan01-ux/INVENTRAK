// Module sweep: open every routed screen and report what breaks.
//
// This is the manual QA pass made repeatable. It is deliberately NOT in CI: it
// signs in twice, visits every page (including the pages the sidebar hides) and
// writes a screenshot per screen, which is slower than the three specs CI runs
// and reads nothing a unit test cannot already lock. Run it when you want to
// walk the whole console:
//
//   npx vite preview --port 4173 &
//   npx playwright test e2e/module-sweep.spec.js --reporter=list
//
// It needs the local API on http://localhost:4001 (the same one the CI specs
// drive). A page counts as broken if it throws, logs a console error, or never
// renders its heading.
import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

const SHOTS = path.resolve(__dirname, '..', '..', 'tmp', 'qa');
fs.mkdirSync(SHOTS, { recursive: true });

// Every route in App.jsx, with the heading that page must render. Owner covers
// the management tier; admin covers the seven rows it now owns.
const OWNER_ROUTES = [
  ['/', 'Admin Dashboard'],
  ['/orders', 'Orders'],
  ['/products', 'Product Management'],
  ['/payments', 'Payments'],
  ['/till', 'Till'],
  ['/approvals', 'Approvals'],
  ['/security', 'Security'],
  ['/reports', 'Reports'],
  ['/audit-trail', 'Audit Trail'],
  ['/backup', 'Backup & Restore'],
  ['/settings', 'System Settings'],
  ['/accounts', 'Accounts'],
  ['/locations', 'Location Management'],
  ['/inventory', 'Inventory Management'],
  ['/reconciliation', 'Shelf vs System'],
  ['/stock-movement', 'Stock Movement'],
  ['/stock-adjustments', 'Stock Adjustments'],
  ['/stock-transfers', 'Stock Transfers'],
  ['/scan-stock', 'Scan & Stock'],
];

const ADMIN_ROUTES = OWNER_ROUTES.filter(([route]) =>
  ['/', '/orders', '/products', '/payments', '/till', '/approvals', '/security'].includes(route));

// Noise the app cannot fix in a test: the CSP meta warnings, and 403s from
// endpoints a role is not allowed to read (the pages handle them).
const IGNORED = [/X-Frame-Options/i, /frame-ancestors/i, /Failed to load resource.*403/i, /Failed to load resource.*404/i];

async function login(page, username) {
  await page.goto('/');
  await page.evaluate(() => sessionStorage.clear());
  await page.goto('/');
  await page.getByRole('button', { name: new RegExp(`Fill ${username === 'owner' ? 'Owner' : 'Admin'} demo account`, 'i') }).click();
  await page.getByRole('button', { name: /^login$/i }).click();
  await page.waitForURL('**/', { timeout: 15000 });
  await expect(page.getByRole('heading', { name: 'Admin Dashboard' })).toBeVisible({ timeout: 15000 });
}

function watch(page) {
  const problems = [];
  page.on('pageerror', (err) => problems.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    if (IGNORED.some((re) => re.test(text))) return;
    problems.push(`console: ${text.slice(0, 200)}`);
  });
  return problems;
}

async function sweep(page, role, routes) {
  await login(page, role);
  const failures = [];
  for (const [route, heading] of routes) {
    const problems = watch(page);
    await page.goto(route);
    try {
      await page.getByRole('heading', { name: new RegExp(heading, 'i') }).first().waitFor({ timeout: 12000 });
    } catch {
      failures.push(`${role} ${route}: heading "${heading}" never rendered`);
    }
    await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
    if (problems.length) failures.push(`${role} ${route}: ${problems.join(' | ')}`);
    const name = `${role}-${route.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '') || 'dashboard'}.png`;
    await page.screenshot({ path: path.join(SHOTS, name), fullPage: false });
    page.removeAllListeners('pageerror');
    page.removeAllListeners('console');
  }
  return failures;
}

test.describe('module sweep', () => {
  test('owner: every routed screen renders cleanly', async ({ page }) => {
    const failures = await sweep(page, 'owner', OWNER_ROUTES);
    expect(failures, `broken screens:\n${failures.join('\n')}`).toEqual([]);
  });

  test('admin: its seven screens render cleanly', async ({ page }) => {
    const failures = await sweep(page, 'admin', ADMIN_ROUTES);
    expect(failures, `broken screens:\n${failures.join('\n')}`).toEqual([]);
  });
});
