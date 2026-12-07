import { describe, expect, test, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import AccountsPage, { ASSIGNABLE_BY_ADMIN, ASSIGNABLE_BY_MANAGEMENT } from './AccountsPage';
import { ADMIN_TIER, MANAGEMENT_TIER, STAFF_TIER } from '../../roles';
import { apiGet, promoteUser, getCurrentUser } from '../../api';

// The page reads the signed-in role to decide which grants to offer, so the
// mocked account is swapped per test. Everything else in the page is the real
// code under test.
const { apiGetMock, promoteMock, currentUserMock } = vi.hoisted(() => ({
  apiGetMock: vi.fn(),
  promoteMock: vi.fn(),
  currentUserMock: vi.fn(),
}));

vi.mock('../../api', () => ({
  apiGet: apiGetMock,
  promoteUser: promoteMock,
  getCurrentUser: currentUserMock,
  // The page imports nothing else from api, but a partial mock must still not
  // break the module graph for other imports.
}));

vi.mock('../layout/AdminLayout', () => ({
  default: ({ children }) => <div>{children}</div>,
}));

vi.mock('../../hooks/usePageTitle', () => ({ default: () => {} }));

const USERS = [
  { id: 1, username: 'admin', role: 'admin', email: 'admin@inventrak.com', email_verified: true },
  { id: 2, username: 'staff', role: 'staff', email: 'staff@inventrak.com', email_verified: true },
  { id: 3, username: 'owner', role: 'owner', email: 'owner@inventrak.com', email_verified: true },
];

beforeEach(() => {
  cleanup();
  apiGetMock.mockReset();
  promoteMock.mockReset();
  currentUserMock.mockReset();
  apiGetMock.mockResolvedValue(USERS);
  currentUserMock.mockReturnValue({ id: 1, username: 'admin', role: 'admin' });
});

async function renderPage() {
  render(<AccountsPage onLogout={() => {}} />);
  // Wait for the list, not just the heading — the fetch is async.
  await waitFor(() => expect(apiGetMock).toHaveBeenCalledWith('/api/users'));
}

function openRoleMenu(username) {
  const select = screen.getByRole('combobox', { name: `Role for ${username}` });
  fireEvent.mouseDown(select);
  return select;
}

describe('accounts & permission management', () => {
  test('lists every account with its role and marks the signed-in one', async() => {
    await renderPage();

    expect(await screen.findByText('owner')).toBeInTheDocument();
    expect(screen.getByText('staff')).toBeInTheDocument();
    // Role chips appear in the account rows AND in the capability matrix, so
    // this asserts presence rather than a unique match.
    expect(screen.getAllByText('OWNER').length).toBeGreaterThan(0);
    expect(screen.getAllByText('STAFF').length).toBeGreaterThan(0);
    // The signed-in account is marked and its own role cannot be changed.
    expect(screen.getByText('You')).toBeInTheDocument();
    // MUI's Select renders a div with aria-disabled, not a native disabled
    // attribute — assert the attribute the control actually exposes.
    expect(screen.getByRole('combobox', { name: 'Role for admin' })).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByText(/cannot change your own role/i)).toBeInTheDocument();
  });

  test('a plain Admin is offered only the roles an Admin may grant', async() => {
    await renderPage();

    // Check the read-only row BEFORE opening a menu: an open MUI menu makes
    // the rest of the page inaccessible, so the assertion order matters.
    expect(screen.getByRole('combobox', { name: 'Role for owner' })).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByText(/only an owner or super admin may change a owner account/i)).toBeInTheDocument();

    openRoleMenu('staff');

    // staff → admin is allowed for an Admin.
    expect(await screen.findByRole('option', { name: 'ADMIN' })).toBeInTheDocument();
    // The privileged roles are not options at all.
    expect(screen.queryByRole('option', { name: 'OWNER' })).not.toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'SUPER ADMIN' })).not.toBeInTheDocument();
  });

  test('changing a role posts the account + role and reports the new role', async() => {
    promoteMock.mockResolvedValue({ ok: true, user: { id: 2, username: 'staff', role: 'admin' } });
    await renderPage();

    openRoleMenu('staff');
    fireEvent.click(await screen.findByRole('option', { name: 'ADMIN' }));

    await waitFor(() => expect(promoteMock).toHaveBeenCalledWith({ username: 'staff', role: 'admin' }));
    expect(await screen.findByText(/staff is now ADMIN/i)).toBeInTheDocument();
    // The row updates in place, without a second fetch.
    expect(screen.getAllByText('ADMIN').length).toBeGreaterThan(1);
    expect(apiGetMock).toHaveBeenCalledTimes(1);
  });

  test('the backend refusal is shown and the row keeps its role', async() => {
    promoteMock.mockRejectedValue(new Error('Owner or Super Admin access required'));
    await renderPage();

    openRoleMenu('staff');
    fireEvent.click(await screen.findByRole('option', { name: 'ADMIN' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/owner or super admin access required/i);
    // Nothing was optimistically applied.
    const select = screen.getByRole('combobox', { name: 'Role for staff' });
    expect(select).toHaveTextContent('STAFF');
  });

  test('a Super Admin may grant a privileged role', async() => {
    // An id that belongs to no listed account: a management account that is
    // not one of the seeded rows, so no row is treated as "you".
    currentUserMock.mockReturnValue({ id: 99, username: 'root', role: 'super_admin' });
    promoteMock.mockResolvedValue({ ok: true, user: { id: 2, username: 'staff', role: 'super_admin' } });
    await renderPage();

    openRoleMenu('staff');
    expect(await screen.findByRole('option', { name: 'SUPER ADMIN' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('option', { name: 'SUPER ADMIN' }));

    await waitFor(() => expect(promoteMock).toHaveBeenCalledWith({ username: 'staff', role: 'super_admin' }));
  });

  test('the role lists mirror backend/src/roles.js', () => {
    // The dropdown is only an offer; the server still decides. These assertions
    // keep the offer from silently drifting from the backend tiers.
    expect(ASSIGNABLE_BY_ADMIN).toEqual(['staff', 'admin']);
    expect(ASSIGNABLE_BY_MANAGEMENT).toEqual(
      expect.arrayContaining(['super_admin', 'owner', 'admin', 'staff', 'customer']),
    );
    // Every grantable role is a real role, and no grant crosses into a role the
    // actor's tier does not own.
    for (const role of ASSIGNABLE_BY_ADMIN) expect(STAFF_TIER).toContain(role);
    expect(MANAGEMENT_TIER).toContain('owner');
    expect(ADMIN_TIER).not.toContain('staff');
  });
});
