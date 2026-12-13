// Frontend mirror of backend/src/roles.js. The surface is tiny and stable, but
// it MUST stay in lockstep with the backend — if a role or tier changes there,
// change it here too (the role/RBAC test suite guards the backend side).
//
//   customer    end customer / café owner (mobile only)
//   staff       Inventory Staff — counts, QR scanning, requests (NO money)
//   admin       Admin — daily products, inventory, orders, approvals and sales
//   super_admin Optional IT deputy — the SAME power as owner (both tiers list
//               it identically; no route separates them). Kept for deployments
//               that want a second management login, so one lost password
//               never locks the store out of settings or accounts.
//   owner       Business Owner — the management login the store actually uses
export const ADMIN_TIER = ['admin', 'super_admin', 'owner'];
export const MANAGEMENT_TIER = ['super_admin', 'owner'];
export const STAFF_TIER = ['staff', ...ADMIN_TIER];
// Nav-only tier: the counting, scanning and stock-request screens. Staff run
// them daily; the admin tiers reach the same records through the dashboard,
// orders, products, till and approvals, so those links are not repeated in the
// admin sidebar. This mirrors STAFF_TIER's meaning in the backend, which still
// lets an admin call these routes — it only trims the menu.
export const STAFF_ONLY = ['staff'];

import { brand } from './theme';

// Label + chip colour per role, used by the top-bar badge, the login quick-fill
// buttons and the demo credential hints so all three can never drift apart.
export const ROLE_META = {
  // Sylver palette: the owner chip takes the brand green (dark shade — white
  // text sits on it), keeping role chips on-brand instead of ad-hoc hexes.
  owner: { label: 'OWNER', color: brand.greenDark, blurb: 'full oversight + access decisions' },
  super_admin: { label: 'SUPER ADMIN', color: '#1565c0', blurb: 'same power as Owner — optional second login' },
  admin: { label: 'ADMIN', color: '#2e7d32', blurb: 'products, stock, orders & approvals' },
  staff: { label: 'STAFF', color: '#e66a0d', blurb: 'counts, scanning & requests' },
};

export function roleMeta(role) {
  return ROLE_META[role] || { label: String(role || '').toUpperCase(), color: '#666', blurb: '' };
}

export function isAdminTier(role) {
  return ADMIN_TIER.includes(role);
}

export function isManagement(role) {
  return MANAGEMENT_TIER.includes(role);
}

export function isStaffTier(role) {
  return STAFF_TIER.includes(role);
}

/** Money, pricing and revenue visibility — Owner, Super Admin and Admin only. */
export function canSeeMoney(role) {
  return ADMIN_TIER.includes(role);
}
