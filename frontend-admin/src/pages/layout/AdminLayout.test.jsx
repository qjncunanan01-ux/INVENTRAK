import { vi } from 'vitest';
import { render, screen, fireEvent, act, within, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ThemeProvider } from '@mui/material/styles';
import AdminLayout from './AdminLayout';
import { createAppTheme } from '../../theme';

// AdminLayout reads the signed-in role from api.getCurrentUser() to filter
// the sidebar. Default to admin (full nav) for the existing tests; the staff
// describe block swaps it to prove the role-based split.
let mockUser = { role: 'admin' };
vi.mock('../../api', () => ({
  getCurrentUser: () => mockUser,
  // The sidebar footer asks the live backend for its build once; tests run
  // with it offline so the chip falls back to 'offline' without network.
  getMeta: vi.fn(() => Promise.reject(new Error('offline'))),
}));

// jsdom has no matchMedia; MUI's useMediaQuery needs it. We emulate the
// desktop viewport (md breakpoint = 900px) by returning matches:true for
// min-width queries.
function setViewport(desktop) {
  window.matchMedia = (query) => ({
    matches: desktop && query.includes('min-width'),
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  });
}

function renderLayout() {
  return render(
    <MemoryRouter initialEntries={['/']}>
      <ThemeProvider theme={createAppTheme()}>
        <AdminLayout title="Test Dashboard">
          <div>page content</div>
        </AdminLayout>
      </ThemeProvider>
    </MemoryRouter>,
  );
}

describe('AdminLayout responsive sidebar', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  test('desktop: renders the fixed sidebar with full-width nav', () => {
    setViewport(true);
    const { container } = renderLayout();
    const aside = container.querySelector('aside');
    expect(aside).toBeInTheDocument();
    // Full labels visible
    expect(screen.getByText('Products')).toBeInTheDocument();
    expect(screen.getByText('Orders')).toBeInTheDocument();
    // The hamburger reads "Collapse sidebar" on desktop
    expect(screen.getByLabelText('Collapse sidebar')).toBeInTheDocument();
  });

  test('desktop: toggling collapses to an icon rail and persists the choice', () => {
    setViewport(true);
    const { container } = renderLayout();

    fireEvent.click(screen.getByLabelText('Collapse sidebar'));

    // Visible labels hidden, aria-labels on icon buttons.
    expect(screen.queryByText('Products')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Products')).toBeInTheDocument();
    // The rail shows the official Sylver symbol instead of the old "INV" text;
    // it is announced with the visible product name.
    expect(screen.getByLabelText('Sylver\'s')).toHaveAttribute('role', 'img');
    expect(screen.getByLabelText('Sylver\'s').querySelector('img')).not.toBeNull();
    expect(screen.getByLabelText('Expand sidebar')).toBeInTheDocument();
    expect(localStorage.getItem('inventrak.sidebar.collapsed')).toBe('1');

    const aside = container.querySelector('aside');
    // The rail is much narrower than the expanded 280px (MUI applies the
    // width via an emotion class, so read it through getComputedStyle).
    expect(Number.parseFloat(getComputedStyle(aside).width)).toBeLessThan(280);
    expect(Number.parseFloat(getComputedStyle(aside).width)).toBe(76);

    // Expanding restores full nav
    fireEvent.click(screen.getByLabelText('Expand sidebar'));
    expect(screen.getByText('Products')).toBeInTheDocument();
    expect(Number.parseFloat(getComputedStyle(aside).width)).toBe(280);
    expect(localStorage.getItem('inventrak.sidebar.collapsed')).toBe('0');
  });

  test('desktop: collapsed choice is restored from localStorage on mount', () => {
    setViewport(true);
    localStorage.setItem('inventrak.sidebar.collapsed', '1');
    const { container } = renderLayout();
    expect(screen.queryByText('Products')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Expand sidebar')).toBeInTheDocument();
    expect(Number.parseFloat(getComputedStyle(container.querySelector('aside')).width)).toBe(76);
  });

  test('mobile: no fixed sidebar; hamburger opens a temporary drawer with the full nav', async() => {
    setViewport(false);
    const { container } = renderLayout();

    // The desktop toggle is absent; the hamburger opens the drawer instead.
    expect(screen.getByLabelText('Open navigation menu')).toBeInTheDocument();
    expect(screen.queryByLabelText('Collapse sidebar')).not.toBeInTheDocument();

    // The temporary drawer is unmounted while closed (no keepMounted).
    // MUI portals the Drawer to document.body, so query there.
    expect(document.querySelector('.MuiDrawer-root')).not.toBeInTheDocument();

    // Opening the drawer reveals the nav; clicking a link closes it.
    // Scope inside the drawer because the desktop aside (display:none at this
    // width) is still in the DOM and contains the same labels.
    fireEvent.click(screen.getByLabelText('Open navigation menu'));
    const drawer = document.querySelector('.MuiDrawer-root');
    expect(drawer).toBeInTheDocument();
    expect(within(drawer).getByText('Products')).toBeInTheDocument();

    act(() => {
      fireEvent.click(within(drawer).getByText('Products'));
    });
    // MUI keeps the drawer mounted during the 195ms exit transition; wait for
    // it to fully unmount (no keepMounted) after the transition finishes.
    await waitFor(() => expect(document.querySelector('.MuiDrawer-root')).not.toBeInTheDocument());
    expect(container.querySelector('main')).toBeInTheDocument();
  });

  test('mobile: the open drawer exposes the navigation landmark', () => {
    setViewport(false);
    renderLayout();
    fireEvent.click(screen.getByLabelText('Open navigation menu'));
    const drawer = document.querySelector('.MuiDrawer-root');
    expect(within(drawer).getByRole('navigation')).toBeInTheDocument();
  });
});

describe('AdminLayout role-based nav (staff vs admin)', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  test('admin sees exactly its seven daily modules', () => {
    mockUser = { role: 'admin' };
    setViewport(true);
    const { container } = renderLayout();
    // The admin menu used to be 15 rows across six sections. It is now the seven
    // modules an Admin actually works in, and nothing starts folded — role
    // queries read the accessibility tree, so this is what is on screen.
    const aside = container.querySelector('aside');
    expect(within(aside).getAllByRole('link').map((a) => a.textContent))
      .toEqual(['Dashboard', 'Orders', 'Products', 'Payments', 'Till', 'Approvals', 'Security']);
    for (const label of ['Scan & Stock', 'Stock Levels', 'Shelf vs System', 'Stock Movement', 'Stock Adjustments', 'Stock Transfers', 'Branch Locations', 'Accounts & Permissions', 'Reports', 'Audit Trail', 'Backup & Restore', 'System Settings', 'Optimization', 'Notifications']) {
      expect(screen.queryByText(label)).not.toBeInTheDocument();
    }
  });


  test('staff sees only the daily inventory modules, never money or analytics', () => {
    mockUser = { role: 'staff' };
    setViewport(true);
    renderLayout();
    // Every allowed module remains reachable in the grouped navigation.
    for (const label of ['Stock Levels', 'Stock Movement', 'Stock Adjustments', 'Scan & Stock']) {
      expect(screen.getByText(label)).toBeInTheDocument();
    }
    // Four links, in section order. Shelf vs System and Stock Transfers became
    // buttons on the Stock Levels page, so they are no longer nav rows.
    expect(within(document.querySelector('aside')).getAllByRole('link').map((a) => a.textContent))
      .toEqual(['Scan & Stock', 'Stock Levels', 'Stock Movement', 'Stock Adjustments']);
    expect(screen.queryByText('Shelf vs System')).not.toBeInTheDocument();
    expect(screen.queryByText('Stock Transfers')).not.toBeInTheDocument();
    // The role spec forbids Inventory Staff from sales, prices, customers,
    // orders, reports or business analytics — so the dashboard (money KPIs),
    // Optimization, Reports and every admin module stay hidden.
    for (const label of ['Dashboard', 'Products', 'Approvals', 'Orders', 'Branch Locations', 'Optimization', 'Reports', 'Security', 'Payments']) {
      expect(screen.queryByText(label)).not.toBeInTheDocument();
    }
  });

  test('the management tier sees seven rows with Governance and Account folded', () => {
    for (const role of ['super_admin', 'owner']) {
      mockUser = { role };
      setViewport(true);
      const { container, unmount } = renderLayout();
      // Visible rows: the daily set plus Reports and Branch Locations. Approvals,
      // audit, backup, settings and accounts sit in the two folded sections.
      expect(within(container.querySelector('aside')).getAllByRole('link').map((a) => a.textContent))
        .toEqual(['Dashboard', 'Orders', 'Products', 'Payments', 'Branch Locations', 'Till', 'Reports']);
      expect(screen.getByRole('button', { name: 'Governance' })).toHaveAttribute('aria-expanded', 'false');
      expect(screen.getByRole('button', { name: 'Account' })).toHaveAttribute('aria-expanded', 'false');
      // The folded tools are still in the menu, one click away.
      for (const label of ['Approvals', 'Audit Trail', 'Backup & Restore', 'System Settings', 'Accounts & Permissions', 'Security']) {
        expect(screen.getByText(label)).toBeInTheDocument();
      }
      expect(screen.getByText('Audit Trail')).not.toBeVisible();
      expect(screen.getByText('Approvals')).not.toBeVisible();
      // Opening Governance brings the queue back.
      fireEvent.click(screen.getByRole('button', { name: 'Governance' }));
      expect(screen.getByText('Approvals')).toBeVisible();
      for (const label of ['Stocktake Schedule', 'Back Orders', 'Unit Conversions', 'Optimization', 'Notifications']) {
        expect(screen.queryByText(label)).not.toBeInTheDocument();
      }
      unmount();
    }
  });

  test('the Till is hidden from staff — it takes money, which staff do not', () => {
    // Regression lock. The Till was first added to the nav with STAFF_TIER,
    // but POST /api/sales is adminOnly on BOTH backends and the role policy
    // says staff handle counts, scanning and requests but "NO money". Staff
    // were therefore given a link that always answered 403. The nav tier has
    // to match the endpoint tier, and this test is what keeps them matching.
    mockUser = { role: 'staff' };
    setViewport(true);
    const { unmount } = renderLayout();
    expect(screen.queryByText('Till')).not.toBeInTheDocument();
    unmount();

    // Admin's menu is not folded any more, so the Till is on screen already.
    mockUser = { role: 'admin' };
    const next = renderLayout();
    expect(screen.getByText('Till')).toBeInTheDocument();
    next.unmount();
  });

  test('header shows a role badge matching the signed-in account', () => {
    const cases = [
      ['admin', 'ADMIN'],
      ['super_admin', 'SUPER ADMIN'],
      ['owner', 'OWNER'],
      ['staff', 'STAFF'],
    ];
    for (const [role, label] of cases) {
      mockUser = { role };
      setViewport(true);
      const { unmount } = renderLayout();
      expect(screen.getByLabelText(`Signed in as ${label}`)).toHaveTextContent(label);
      unmount();
    }
  });
});
