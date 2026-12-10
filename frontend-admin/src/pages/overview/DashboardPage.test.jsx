import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { ThemeProvider } from '@mui/material/styles';
import DashboardPage from './DashboardPage';
import { createAppTheme } from '../../theme';
import { apiGet } from '../../api';

// The dashboard's stat cards and charts must never depend on a wrong endpoint
// again. Regression for the 404 bug where DashboardPage called the
// nonexistent /api/inquiries and the Orders to Process card
// silently showed 0.
let mockRole = 'admin';
vi.mock('../../api', () => ({
  apiGet: vi.fn(),
  getMeta: vi.fn(() => Promise.reject(new Error('offline'))),
  // AdminLayout reads the signed-in role to filter the sidebar; the dashboard
  // test renders as an admin so the full nav is expected. Tests can flip this
  // to 'staff' to exercise the role-gated fallbacks.
  getCurrentUser: () => ({ role: mockRole }),
}));

// jsdom has no matchMedia (MUI useMediaQuery) and no ResizeObserver
// (recharts' ResponsiveContainer). Provide inert stubs so the page mounts.
function polyfillDom() {
  window.matchMedia = (query) => ({
    matches: query.includes('min-width'),
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  });
  if (!window.ResizeObserver) {
    window.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
}

const pendingInquiry = { id: 1, status: 'pending', customer_name: 'Jerico', total: 1200 };
const approvedInquiry = { id: 2, status: 'approved', customer_name: 'Rome', total: 800 };

function mockResponses() {
  apiGet.mockImplementation((url) => {
    const byUrl = {
      '/api/analytics/summary': {},
      '/api/inventory': { items: [], locations: [] },
      '/api/products': [],
      '/api/locations': [],
      '/api/order-inquiries': [pendingInquiry, approvedInquiry],
      '/api/sales': [],
      '/api/stock-movements': [],
      '/api/alerts': [],
    };
    return Promise.resolve(byUrl[url] !== undefined ? byUrl[url] : []);
  });
}

function CurrentRoute() {
  const location = useLocation();
  return <output data-testid="current-route">{location.pathname}</output>;
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/']}>
      <CurrentRoute />
      <ThemeProvider theme={createAppTheme()}>
        <DashboardPage user={{ username: 'admin', role: 'admin' }} onLogout={() => {}} />
      </ThemeProvider>
    </MemoryRouter>,
  );
}

describe('DashboardPage data wiring', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    polyfillDom();
  });

  test('fetches the real order-inquiries endpoint, never the stale /api/inquiries', async() => {
    mockResponses();
    renderPage();

    await waitFor(() => {
      expect(apiGet).toHaveBeenCalledWith('/api/order-inquiries');
    });
    // The exact 404 that zeroed the cards must never come back.
    expect(apiGet).not.toHaveBeenCalledWith('/api/inquiries');
    // The Active Alerts card's modal is wired to the real alert list (never
    // stock movements masquerading as alerts).
    expect(apiGet).toHaveBeenCalledWith('/api/alerts');
  });

  test('renders non-zero pending counts derived from the inquiries payload', async() => {
    mockResponses();
    renderPage();

    // The seller's first dashboard row is the count of pending orders.
    await waitFor(() => {
      expect(screen.getByText('Orders to Process')).toBeInTheDocument();
      expect(screen.getByText('1')).toBeInTheDocument();
    });
    expect(screen.getByText('Needs Attention')).toBeInTheDocument();
    expect(screen.queryByText('Order Status')).not.toBeInTheDocument();
  });

  test('the order queue card opens the seller-facing orders page', async() => {
    mockResponses();
    renderPage();
    await screen.findByRole('button', { name: /Orders to Process/ });

    fireEvent.click(screen.getByRole('button', { name: /Orders to Process/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Go to full page' }));

    expect(screen.getByTestId('current-route')).toHaveTextContent('/orders');
  });

  test('the alert card opens inventory where stock issues are handled', async() => {
    mockResponses();
    renderPage();
    await screen.findByRole('button', { name: /Active Alerts/ });

    fireEvent.click(screen.getByRole('button', { name: /Active Alerts/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Go to full page' }));

    expect(screen.getByTestId('current-route')).toHaveTextContent('/inventory');
  });

  test('Total Registered Customers card renders the account base from the summary', async() => {
    // Owner — the account base is part of the dashboard for every role that
    // can open it, so render
    // as owner to see the raw count. The card shows it verbatim (0 stays 0 —
    // never a payer-name fallback).
    mockRole = 'owner';
    apiGet.mockImplementation((url) => {
      const byUrl = {
        '/api/analytics/summary': { customersRegistered: 12, customersServed: 5 },
        '/api/inventory': { items: [], locations: [] },
        '/api/products': [],
        '/api/locations': [],
        '/api/order-inquiries': [],
        '/api/sales': [],
        '/api/stock-movements': [],
        '/api/alerts': [],
      };
      return Promise.resolve(byUrl[url] !== undefined ? byUrl[url] : []);
    });
    renderPage();

    await waitFor(() => {
      expect(screen.getByText('Total Registered Customers')).toBeInTheDocument();
    });
    // The counter settles to the exact value once the spring completes.
    await waitFor(() => {
      expect(screen.getByText('12')).toBeInTheDocument();
    }, { timeout: 2000 });
  });

  test('Total Registered Customers is visible to an Admin — the API serves it to them', async() => {
    // This card used to be masked for Admin by an isManagement() check that the
    // backend does not share. /api/analytics/summary returns the count to every
    // role that can open the page, so masking it hid nothing.
    mockRole = 'admin';
    apiGet.mockImplementation((url) => {
      const byUrl = {
        '/api/analytics/summary': { customersRegistered: 12, customersServed: 5 },
        '/api/inventory': { items: [], locations: [] },
        '/api/products': [],
        '/api/locations': [],
        '/api/order-inquiries': [],
        '/api/sales': [],
        '/api/stock-movements': [],
        '/api/alerts': [],
      };
      return Promise.resolve(byUrl[url] !== undefined ? byUrl[url] : []);
    });
    renderPage();

    await waitFor(() => {
      expect(screen.getByText('Total Registered Customers')).toBeInTheDocument();
    });
    await waitFor(() => {
      expect(screen.getByText('12')).toBeInTheDocument();
    }, { timeout: 2000 });
    expect(screen.queryByText(/Admins Only/)).not.toBeInTheDocument();
  });

  // The regression this file used to lock the other way round: an Admin was
  // shown a masked total here while /api/products/costs handed the same role
  // every unit cost. The backend is the one rule (canSeeMoney === ADMIN_TIER),
  // so the dashboard shows the amount to an Admin and masks only below it.
  test('an Admin sees the peso totals, because the backend calls Admin a money role', async() => {
    mockRole = 'admin';
    apiGet.mockImplementation((url) => {
      const byUrl = {
        '/api/analytics/summary': {
          totalSales: 999999,
          monthlySalesValue: 5000,
          monthlyTransactions: 3,
          customersServed: 5,
          customersRegistered: 12,
        },
        '/api/inventory': { items: [], locations: [] },
        '/api/products': [],
        '/api/locations': [],
        '/api/order-inquiries': [],
        '/api/sales': [],
        '/api/stock-movements': [],
        '/api/alerts': [],
        '/api/reports?days=90': { dailySales: [] },
      };
      return Promise.resolve(byUrl[url] !== undefined ? byUrl[url] : []);
    });
    renderPage();

    await waitFor(() => {
      expect(screen.getByText('P999,999')).toBeInTheDocument();
    }, { timeout: 4000 });
    expect(screen.queryByText(/Admins Only/)).not.toBeInTheDocument();
    mockRole = 'admin';
  });

  // Money is role-gated (see src/roles.js): a role WITHOUT revenue visibility
  // sees the masked placeholder on every peso surface instead of the amount,
  // and the two money charts collapse to "Hidden for your role". Inventory
  // Staff cannot reach this page in the app, so this is the last line of
  // defense — and the regression test for the masking itself.
  test('money surfaces are masked for a role without revenue visibility', async() => {
    mockRole = 'staff';
    const thisMonth = new Date().toISOString().slice(0, 7);
    const prevMonth = new Date(Date.now() - 32 * 86400000).toISOString().slice(0, 7);
    apiGet.mockImplementation((url) => {
      const byUrl = {
        '/api/analytics/summary': {
          pendingInquiries: 3,
          totalSales: 999999,
          customersServed: 3,
          activeAlerts: 7,
          fastMovingProducts: [{ name: 'Caramel Syrup', qty_sold: 40 }],
          slowMovingProducts: [{ name: 'Old Stock', qty_sold: 1 }],
        },
        '/api/inventory': { items: [], locations: [] },
        '/api/products': [],
        '/api/locations': [],
        '/api/order-inquiries': [],
        '/api/sales': null, // 403 for staff — rejected path
        '/api/stock-movements': [],
        '/api/alerts': [],
        '/api/reports?days=90': {
          dailySales: [
            { date: `${thisMonth}-02`, transactions: 5, value: 12340 },
            { date: `${prevMonth}-15`, transactions: 2, value: 8000 },
          ],
        },
      };
      if (byUrl[url] === null) return Promise.reject(new Error('403 Forbidden'));
      return Promise.resolve(byUrl[url] !== undefined ? byUrl[url] : []);
    });
    renderPage();

    await waitFor(() => {
      expect(apiGet).toHaveBeenCalledWith('/api/reports?days=90');
    });
    // SALES THIS MONTH card derives 12,340 from this month's daily rows
    // (labels are CSS-uppercased, so query the title-case DOM text).
    // Generous timeout: under parallel vitest runs the async fetch chain
    // sometimes exceeds the 1s default, flaking the suite.
    await waitFor(() => {
      expect(screen.getByText('Sales This Month')).toBeInTheDocument();
      // Both peso KPI cards show the mask, never the amount.
      expect(screen.getAllByText(/Admins Only/i).length).toBeGreaterThanOrEqual(2);
    }, { timeout: 4000 });
    expect(screen.queryByText('P12,340')).not.toBeInTheDocument();
    // The revenue-bearing charts are replaced by an explicit placeholder.
    expect(screen.getAllByText(/Admins Only/i).length).toBeGreaterThanOrEqual(3);
    // Fast/slow movers fall back to the public summary's ranked lists (the
    // raw ledger is role-blocked for staff). recharts labels don't render in
    // jsdom's 0x0 ResponsiveContainer, so assert the empty-state placeholder
    // is gone instead — before the fix, staff saw "No sales data yet".
    await waitFor(() => {
      expect(screen.queryByText('No sales data yet')).not.toBeInTheDocument();
    });
    // Active Alerts falls back to the public summary count too (the alert
    // list endpoint is admin-only) — before the fix, staff saw 0.
    await waitFor(() => {
      expect(screen.getByText('Active Alerts')).toBeInTheDocument();
      expect(screen.getByText('7')).toBeInTheDocument();
    });
    mockRole = 'admin';
  });
});
