import CameraAltOutlined from '@mui/icons-material/CameraAltOutlined';
import DownloadOutlined from '@mui/icons-material/DownloadOutlined';
import { Box, Button, Chip, FormControl, InputLabel, MenuItem, Paper, Select, Table, TableBody, TableCell, TableContainer, TableHead, TableRow, TextField, Tooltip, Typography } from '@mui/material';
import { Link as RouterLink, useSearchParams } from 'react-router-dom';
import { useEffect, useMemo, useState } from 'react';
import { apiGet } from '../../api';
import usePageTitle from '../../hooks/usePageTitle';
import { colors } from '../../theme';
import AdminLayout from '../layout/AdminLayout';
import FormulaBanner from '../../components/FormulaBanner';
import { buildReorderCsv } from './reorder-csv';

// Status badge per inventory row. The backend stamps each item with its
// movement-aware critical_level (critical-level.js) + a stock_status badge;
// older payloads without those fields fall back to the legacy flat 80 bar.
const STATUS_META = {
  out_of_stock: { label: 'Out of Stock', color: 'error' },
  critical: { label: 'Critical', color: 'error' },
  low_stock: { label: 'Low Stock', color: 'warning' },
  in_stock: { label: 'In Stock', color: 'success' },
};

function statusFor(item) {
  const total = Number(item.total) || 0;
  const level = Number(item.critical_level);
  if (Number.isFinite(level) && level > 0) {
    if (total <= 0) return 'out_of_stock';
    if (total <= level) return 'critical';
    if (total <= Math.ceil(level * 1.5)) return 'low_stock';
    return 'in_stock';
  }
  return total < 80 ? 'low_stock' : 'in_stock';
}

// ---- Best-before (expiry) helpers ----
// Dated lots come from /api/stock-lots (FEFO ledger; staff counts stamp
// expiry_date on approval). The page aggregates the earliest open expiry per
// product so dated stock is visible right beside the stock levels.

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// Whole days from today until a YYYY-MM-DD date (negative = already past).
function daysUntil(dateStr) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const d = new Date(`${dateStr}T00:00:00`);
  if (Number.isNaN(d.getTime())) return null;
  return Math.round((d.getTime() - today.getTime()) / 86400000);
}

function fmtDate(dateStr) {
  const d = new Date(`${dateStr}T00:00:00`);
  if (Number.isNaN(d.getTime())) return dateStr;
  return `${MONTHS[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;
}

// Urgency bucket for the nearest expiry: drives the chip color + label.
function expiryMeta(dateStr) {
  const days = daysUntil(dateStr);
  if (days === null) return null;
  if (days < 0) return { label: `Expired ${-days}d ago`, color: 'error', variant: 'filled', days };
  if (days === 0) return { label: 'Expires today', color: 'error', variant: 'filled', days };
  if (days <= 7) return { label: `${days}d left`, color: 'error', variant: 'outlined', days };
  if (days <= 30) return { label: `${days}d left`, color: 'warning', variant: 'outlined', days };
  return { label: `${days}d left`, color: 'success', variant: 'outlined', days };
}

// The filter values offered in the "Best before" dropdown.
const EXPIRY_FILTERS = [
  { value: 'expired', label: 'Expired only', test: (days) => days < 0 },
  { value: 'd7', label: 'Expiring ≤ 7 days', test: (days) => days >= 0 && days <= 7 },
  { value: 'd30', label: 'Expiring ≤ 30 days', test: (days) => days >= 0 && days <= 30 },
  { value: 'd90', label: 'Expiring ≤ 90 days', test: (days) => days >= 0 && days <= 90 },
  { value: 'dated', label: 'Dated only (any best-before)', test: () => true },
  { value: 'undated', label: 'No date recorded', test: null },
];

export default function InventoryPage({ onLogout }) {
  usePageTitle('/inventory');
  const [inventory, setInventory] = useState({ locations: [], items: [] });
  const [loading, setLoading] = useState(true);
  const [lowStockOnly, setLowStockOnly] = useState(false);
  const [selectedLocation, setSelectedLocation] = useState('');
  const [search, setSearch] = useState('');
  // Best-before filter: '' = all rows, otherwise one of EXPIRY_FILTERS values.
  const [expiryFilter, setExpiryFilter] = useState('');
  // Nearest open expiry per product id (from the FEFO stock-lot ledger).
  const [nearestExpiry, setNearestExpiry] = useState({});
  const [reorderSuggestions, setReorderSuggestions] = useState({ generated_at: null, count: 0, items: [] });
  const [reorderLoadFailed, setReorderLoadFailed] = useState(false);

  // Scan-to-stock deep link: a scanned product QR opens /inventory?product=<id>
  // and a scanned location tag opens /inventory?location=<name>. Both simply
  // pre-apply the existing filters, so the operator lands on the exact view.
  const [searchParams] = useSearchParams();
  const [focusProductId, setFocusProductId] = useState(null);

  useEffect(() => {
    const loc = searchParams.get('location');
    const product = searchParams.get('product');
    if (loc) setSelectedLocation(loc);
    if (product && Number.isFinite(Number(product))) setFocusProductId(Number(product));
  }, [searchParams]);

  useEffect(() => {
    setLoading(true);
    const params = new URLSearchParams();
    if (lowStockOnly) params.set('low_stock', 'true');
    if (selectedLocation) params.set('location', selectedLocation);
    const qs = params.toString();

    apiGet(`/api/inventory${qs ? '?' + qs : ''}`)
      .then(r => {
        const data = r.data || r;
        setInventory(data);
      })
      .catch(() => {})
      .finally(() => setLoading(false));

    // Dated lots for the Best-before column + the Expiring-soon card. Fetched
    // unfiltered: the chip/card shows the earliest expiry across ALL
    // locations (location_id here is numeric, the Location dropdown is a
    // name — passing the name used to silently empty the chips).
    apiGet('/api/stock-lots')
      .then(r => {
        const lots = Array.isArray(r) ? r : (r.data || []);
        // Earliest expiry wins per product (lots arrive FEFO-ordered from the
        // backend, but don't rely on it — reduce over every dated lot).
        const byProduct = {};
        for (const lot of lots) {
          if (!lot || lot.expiry_date == null || !(Number(lot.qty) > 0)) continue;
          const pid = lot.product_id;
          if (byProduct[pid] === undefined || lot.expiry_date < byProduct[pid].expiry_date) {
            byProduct[pid] = { expiry_date: lot.expiry_date, qty: Number(lot.qty) || 0 };
          }
        }
        setNearestExpiry(byProduct);
      })
      .catch(() => {});

    apiGet('/api/inventory/reorder-suggestions')
      .then((response) => {
        const data = response.data || response;
        setReorderSuggestions({
          generated_at: data.generated_at || null,
          count: Number(data.count) || 0,
          items: Array.isArray(data.items) ? data.items : [],
        });
        setReorderLoadFailed(false);
      })
      .catch(() => setReorderLoadFailed(true));
  }, [lowStockOnly, selectedLocation]);

  const downloadReorderList = () => {
    if (!reorderSuggestions.items.length) return;
    const csv = buildReorderCsv(reorderSuggestions.items);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `sylvers-reorder-suggestions-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  const locs = (inventory.locations || []).map(loc => (typeof loc === 'object' ? loc : { id: loc, name: loc }));
  const items = (inventory.items || []).filter(item => {
    if (focusProductId !== null && Number(item.product?.id ?? item.id) !== focusProductId) return false;
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return (item.product?.name || '').toLowerCase().includes(q) ||
      (item.product?.category || '').toLowerCase().includes(q);
  });

  // Best-before filter runs on top of the other filters. A row without a
  // dated lot counts as "undated".
  const filteredItems = items.filter(item => {
    if (!expiryFilter) return true;
    const entry = nearestExpiry[item.product?.id ?? item.id];
    const def = EXPIRY_FILTERS.find(f => f.value === expiryFilter);
    if (!def) return true;
    if (expiryFilter === 'undated') return !entry;
    if (expiryFilter === 'dated') return Boolean(entry);
    if (!entry) return false;
    const days = daysUntil(entry.expiry_date);
    return days !== null && def.test(days);
  });

  // Summary strip (the "root view"): headline numbers computed from the same
  // items the detail tables below break down per location. Stock In / Stock
  // Movement / Stock Adjustments pages remain the per-document details — this
  // is the at-a-glance rollup at the top of the module.
  const summary = useMemo(() => {
    const all = inventory.items || [];
    const totalUnits = all.reduce((s, it) => s + (Number(it.total) || 0), 0);
    const perStatus = { out_of_stock: 0, critical: 0, low_stock: 0, in_stock: 0 };
    let belowCriticalUnits = 0;
    for (const it of all) {
      perStatus[statusFor(it)] += 1;
      const lvl = Number(it.critical_level);
      if (Number.isFinite(lvl) && lvl > 0 && (Number(it.total) || 0) <= lvl) {
        belowCriticalUnits += lvl - (Number(it.total) || 0);
      }
    }
    return {
      skus: all.length,
      units: totalUnits,
      perLocation: locs.map((loc) => ({
        name: loc.name,
        units: all.reduce((s, it) => s + (Number(it.locations?.[loc.name]) || 0), 0),
      })),
      outOfStock: perStatus.out_of_stock,
      critical: perStatus.critical,
      lowStock: perStatus.low_stock,
      healthy: perStatus.in_stock,
      reorderUnits: belowCriticalUnits,
    };
  }, [inventory, locs]);

  const summaryCards = [
    { label: 'Total units on hand', value: summary.units, color: colors.brandPrimary, hint: 'All locations combined' },
    { label: 'Active SKUs', value: summary.skus, color: colors.textPrimary, hint: 'Products with an inventory row' },
    { label: 'Out of stock', value: summary.outOfStock, color: '#c62828', hint: 'Zero units everywhere' },
    { label: 'Critical', value: summary.critical, color: '#ef6c00', hint: 'At or below the critical level' },
    { label: 'Low stock', value: summary.lowStock, color: '#b26a00', hint: 'Within 150% of the critical level' },
    { label: 'Units to reorder', value: summary.reorderUnits, color: '#37648e', hint: 'Gap between stock and critical level' },
  ];

  // ---- Expiring-within-30-days card (FEFO ledger driven) ----
  // Nearest open expiry per product, reduced from the same lots the
  // Best-before column uses. Expired (past) lots count too — they are the
  // most urgent.
  const expiringSoon = useMemo(() => {
    const perProduct = {};
    for (const [pid, entry] of Object.entries(nearestExpiry)) {
      const days = daysUntil(entry.expiry_date);
      if (days === null || days > 30) continue;
      perProduct[pid] = { ...entry, days };
    }
    const products = Object.entries(perProduct)
      .map(([pid, e]) => {
        const inv = (inventory.items || []).find(
          (it) => (it.product?.id ?? it.id) === Number(pid),
        );
        return {
          id: Number(pid),
          name: inv?.product?.name || `Product #${pid}`,
          days: e.days,
          date: e.expiry_date,
          qty: e.qty,
        };
      })
      .sort((a, b) => a.days - b.days);
    return {
      count: products.length,
      units: products.reduce((s, p) => s + p.qty, 0),
      products: products.slice(0, 8),
      hasMore: products.length > 8,
    };
  }, [nearestExpiry, inventory.items]);

  const expiringCardColor =
    expiringSoon.count === 0
      ? colors.brandPrimary
      : expiringSoon.products.some((p) => p.days < 0)
        ? '#c62828'
        : '#ef6c00';

  return (
    <AdminLayout title="Inventory Management" onLogout={onLogout}>
      <Paper sx={{ p: 3, mb: 3, backgroundColor: colors.surfaceAlt }}>
        <Typography variant="h6">Inventory summary</Typography>
        <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
          Rollup across all {locs.length} locations — stock-in documents, movements and adjustments are detailed in their own pages.
        </Typography>
        <Box sx={{ display: 'grid', gridTemplateColumns: { xs: 'repeat(2, minmax(0, 1fr))', sm: 'repeat(3, minmax(0, 1fr))', md: 'repeat(6, minmax(0, 1fr))' }, gap: 1.5 }}>
          {summaryCards.map((card) => (
            <Box
              key={card.label}
              sx={{
                p: 1.5,
                borderRadius: 2,
                backgroundColor: colors.surface,
                border: '1px solid rgba(0,0,0,0.06)',
              }}
            >
              <Typography variant="caption" color="text.secondary" sx={{ display: 'block', lineHeight: 1.3 }}>
                {card.label}
              </Typography>
              <Typography variant="h5" sx={{ fontWeight: 700, color: card.color }}>
                {card.value.toLocaleString()}
              </Typography>
              <Typography variant="caption" color="text.secondary" sx={{ display: 'block', lineHeight: 1.3 }}>
                {card.hint}
              </Typography>
            </Box>
          ))}
        </Box>
        {summary.perLocation.length > 0 && (
          <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 1.5 }}>
            Per location:{' '}
            {summary.perLocation.map((loc, i) => (
              <span key={loc.name}>
                {i > 0 ? ' · ' : ''}{loc.name}: <strong>{loc.units.toLocaleString()}</strong>
              </span>
            ))}
          </Typography>
        )}
        <Box
          sx={{
            mt: 2,
            p: 1.5,
            borderRadius: 2,
            backgroundColor: colors.surface,
            border: '1px solid rgba(0,0,0,0.06)',
            borderLeft: `4px solid ${expiringCardColor}`,
          }}
          aria-label="Expiring within 30 days summary"
        >
          <Box sx={{ display: 'flex', alignItems: 'baseline', gap: 1, flexWrap: 'wrap' }}>
            <Typography variant="caption" color="text.secondary">
              Expiring within 30 days
            </Typography>
            <Typography variant="h5" sx={{ fontWeight: 700, color: expiringCardColor }}>
              {expiringSoon.count}
            </Typography>
            <Typography variant="caption" color="text.secondary">
              product{expiringSoon.count === 1 ? '' : 's'} · {expiringSoon.units.toLocaleString()} unit{expiringSoon.units === 1 ? '' : 's'} on dated lots
            </Typography>
          </Box>
          {expiringSoon.products.length > 0 && (
            <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.75, mt: 1 }}>
              {expiringSoon.products.map((p) => (
                <Chip
                  key={p.id}
                  size="small"
                  color={p.days < 0 ? 'error' : p.days <= 7 ? 'error' : p.days <= 30 ? 'warning' : 'success'}
                  variant={p.days <= 7 ? 'filled' : 'outlined'}
                  label={
                    p.days < 0
                      ? `${p.name} — expired ${-p.days}d ago`
                      : p.days === 0
                        ? `${p.name} — expires today`
                        : `${p.name} — ${p.days}d left`
                  }
                  aria-label={`${p.name} best before ${p.date}, ${p.days < 0 ? `expired ${-p.days} days ago` : `${p.days} days left`}, ${p.qty} units on the dated lot`}
                />
              ))}
              {expiringSoon.hasMore && (
                <Chip size="small" label={`+${expiringSoon.count - 8} more`} onClick={() => setExpiryFilter('d30')} />
              )}
            </Box>
          )}
          {expiringSoon.count === 0 && (
            <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.5 }}>
              Nothing dated expires in the next 30 days. Staff counts with best-before dates fill this card automatically.
            </Typography>
          )}
        </Box>
      </Paper>

      <Paper sx={{ p: 3, mb: 3, backgroundColor: colors.surfaceAlt }} aria-label="Low stock reorder recommendations">
        <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 2, flexWrap: 'wrap', mb: 1.5 }}>
          <Box>
            <Typography variant="h6">Reorder recommendations</Typography>
            <Typography variant="body2" color="text.secondary">
              {reorderSuggestions.count} product{reorderSuggestions.count === 1 ? '' : 's'} at or below its reorder trigger.
              {' '}This is a planning list — it does not place an order.
            </Typography>
          </Box>
          <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap' }}>
            <Button
              variant="outlined"
              startIcon={<DownloadOutlined />}
              onClick={downloadReorderList}
              disabled={!reorderSuggestions.items.length}
              aria-label="Download reorder suggestions CSV"
            >
              Download draft list
            </Button>
            <Button component={RouterLink} to="/stock-movement" variant="contained" sx={{ backgroundColor: colors.brandPrimary }}>
              Record stock received
            </Button>
          </Box>
        </Box>
        <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
          Trigger uses the higher of the existing critical level and the configurable reorder point. Suggested quantities use EOQ and the last 365 days of sales. Confirm supplier minimums, pack sizes, price, and availability before ordering. Products without recent sales need a manual quantity.
        </Typography>
        {reorderLoadFailed ? (
          <Typography role="alert" color="error.main">Could not load reorder recommendations. Refresh this page or check your admin access.</Typography>
        ) : reorderSuggestions.items.length === 0 ? (
          <Typography color="text.secondary">No products currently meet their reorder trigger.</Typography>
        ) : (
          <TableContainer sx={{ overflowX: 'auto' }}>
            <Table size="small">
              <TableHead>
                <TableRow>
                  <TableCell>Product</TableCell>
                  <TableCell>On hand</TableCell>
                  <TableCell>Trigger</TableCell>
                  <TableCell>ROP</TableCell>
                  <TableCell>Safety stock</TableCell>
                  <TableCell>Suggested quantity</TableCell>
                  <TableCell>Basis</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {reorderSuggestions.items.map((item) => (
                  <TableRow key={item.product_id}>
                    <TableCell>{item.product_name}</TableCell>
                    <TableCell>{Number(item.on_hand).toLocaleString()}</TableCell>
                    <TableCell>{Number(item.trigger_level).toLocaleString()}</TableCell>
                    <TableCell>{Number(item.reorder_point).toLocaleString()}</TableCell>
                    <TableCell>{Number(item.safety_stock).toLocaleString()}</TableCell>
                    <TableCell>
                      {item.recommended_quantity == null
                        ? <Chip size="small" color="warning" label="Manual review" />
                        : Number(item.recommended_quantity).toLocaleString()}
                    </TableCell>
                    <TableCell>{item.recommendation_basis === 'eoq' ? 'EOQ estimate' : 'No recent demand'}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableContainer>
        )}
        {reorderSuggestions.generated_at ? (
          <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 1.5 }}>
            Calculated {new Date(reorderSuggestions.generated_at).toLocaleString()} using current inventory and sales history.
          </Typography>
        ) : null}
      </Paper>

      <Paper sx={{ p: 3, backgroundColor: colors.surfaceAlt }}>
        <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 2, flexWrap: 'wrap', gap: 2 }}>
          <div>
            <Typography variant="h6">Inventory levels</Typography>
            <Typography variant="body2" color="text.secondary">Track stock distribution across locations.</Typography>
          </div>
          <Box sx={{ display: 'flex', gap: 2, flexWrap: 'wrap', alignItems: 'center' }}>
            <Button
              component={RouterLink}
              to="/scan-stock"
              size="small"
              variant="contained"
              startIcon={<CameraAltOutlined />}
              sx={{ backgroundColor: colors.brandPrimary }}
            >
              Scan & Stock
            </Button>
            {/* Both shortcuts used to be sidebar rows. They belong to this
                screen's job, so they sit here instead of growing the menu. */}
            <Button
              component={RouterLink}
              to="/reconciliation"
              size="small"
              variant="outlined"
            >
              Shelf vs System
            </Button>
            <Button
              component={RouterLink}
              to="/stock-transfers"
              size="small"
              variant="outlined"
            >
              Stock transfers
            </Button>
            <TextField
              size="small"
              label="Search products…"
              value={search}
              onChange={e => setSearch(e.target.value)}
              sx={{ minWidth: 220, backgroundColor: colors.surface }}
            />
            <FormControl size="small" sx={{ minWidth: 160 }}>
              <InputLabel id="inv-filter-location-label">Location</InputLabel>
              <Select labelId="inv-filter-location-label" id="inv-filter-location" value={selectedLocation} label="Location" onChange={e => setSelectedLocation(e.target.value)}>
                <MenuItem value="">All locations</MenuItem>
                {locs.map(loc => <MenuItem key={loc.name} value={loc.name}>{loc.name}</MenuItem>)}
              </Select>
            </FormControl>
            <FormControl size="small" sx={{ minWidth: 150, backgroundColor: colors.surface }}>
              <InputLabel id="inv-filter-level-label">Stock level</InputLabel>
              <Select labelId="inv-filter-level-label" id="inv-filter-level" value={lowStockOnly ? 'low' : ''} label="Stock level" onChange={e => setLowStockOnly(e.target.value === 'low')}>
                <MenuItem value="">All items</MenuItem>
                <MenuItem value="low">Low stock only</MenuItem>
              </Select>
            </FormControl>
            <FormControl size="small" sx={{ minWidth: 190, backgroundColor: colors.surface }}>
              <InputLabel id="inv-filter-expiry-label">Best before</InputLabel>
              <Select labelId="inv-filter-expiry-label" id="inv-filter-expiry" value={expiryFilter} label="Best before" onChange={e => setExpiryFilter(e.target.value)}>
                <MenuItem value="">Any expiry</MenuItem>
                {EXPIRY_FILTERS.map(f => <MenuItem key={f.value} value={f.value}>{f.label}</MenuItem>)}
              </Select>
            </FormControl>
            {focusProductId !== null ? (
              <Chip
                color="primary"
                label={`Scanned product #${focusProductId} — clear`}
                onDelete={() => setFocusProductId(null)}
                aria-label={`Showing only the scanned product ${focusProductId}. Clear filter.`}
              />
            ) : null}
            <Typography variant="subtitle2" color="text.secondary">{locs.length} locations</Typography>
          </Box>
        </Box>
        <FormulaBanner
          title="Critical level formula (per product)"
          items={[
            'criticalLevel = max( floor(class), ceil(ratePerDay × leadTimeDays × (1 + z)) )',
            'ratePerDay = units sold per day (FSN window)  ·  z = service factor (how much buffer the class warrants)',
            'Fast: lead 7d, z 0.65, floor 120   ·   Slow: lead 14d, z 0.50, floor 60   ·   Non-moving: lead 30d, z 0.25, floor 32',
            'In Stock > 150% of level  ·  Low ≤ 150%  ·  Critical ≤ level  ·  Out = 0',
          ]}
          note="Movement-aware: a fast mover gets a much higher bar than dead stock, so alerts fire before a top seller runs dry."
        />
        <Box sx={{ height: 16 }} />
        <TableContainer sx={{ overflowX: 'auto' }}>
          <Table>
            <TableHead>
              <TableRow>
                <TableCell>Product</TableCell>
                {locs.map(loc => <TableCell key={loc.name}>{loc.name}</TableCell>)}
                <TableCell>Total</TableCell>
                <TableCell>Critical Level</TableCell>
                <TableCell>
                  <Tooltip title="Earliest expiry across open stock lots (FEFO ledger). Staff counts can stamp a best-before date; the dated lot is consumed first.">
                    <span>Best before</span>
                  </Tooltip>
                </TableCell>
                <TableCell>Status</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {loading ? (
                <TableRow><TableCell colSpan={locs.length + 5}>Loading…</TableCell></TableRow>
              ) : filteredItems.length === 0 ? (
                <TableRow><TableCell colSpan={locs.length + 5}>No inventory data</TableCell></TableRow>
              ) : filteredItems.map(item => {
                const status = statusFor(item);
                const meta = STATUS_META[status];
                const below = status === 'critical' || status === 'low_stock';
                const expiryEntry = nearestExpiry[item.product.id];
                const expiry = expiryEntry ? expiryMeta(expiryEntry.expiry_date) : null;
                return (
                  <TableRow key={item.product.id} sx={{
                    backgroundColor: below ? 'rgba(249,168,37,0.08)' : 'inherit',
                  }}>
                    <TableCell>{item.product.name}</TableCell>
                    {locs.map(loc => <TableCell key={loc.name}>{item.locations[loc.name] ?? 0}</TableCell>)}
                    <TableCell><strong>{item.total}</strong></TableCell>
                    <TableCell>{item.critical_level ?? 80}</TableCell>
                    <TableCell>
                      {expiry ? (
                        <Tooltip title={`${expiryEntry.qty} unit${expiryEntry.qty === 1 ? '' : 's'} on the dated lot · best before ${fmtDate(expiryEntry.expiry_date)} · FEFO consumes this lot first`}>
                          <Chip
                            label={expiry.label}
                            size="small"
                            color={expiry.color}
                            variant={expiry.variant}
                            aria-label={`${item.product.name} best before ${expiryEntry.expiry_date} — ${expiry.label}, ${expiryEntry.qty} units on the dated lot`}
                          />
                        </Tooltip>
                      ) : (
                        <Typography variant="body2" color="text.secondary">—</Typography>
                      )}
                    </TableCell>
                    <TableCell>
                      <Chip label={meta.label} size="small" color={meta.color} variant={status === 'in_stock' ? 'outlined' : 'filled'} />
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </TableContainer>
      </Paper>
    </AdminLayout>
  );
}
