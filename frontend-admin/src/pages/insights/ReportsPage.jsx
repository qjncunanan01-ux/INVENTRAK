import { Box, Button, FormControl, InputLabel, MenuItem, Paper, Select, Table, TableBody, TableCell, TableContainer, TableHead, TableRow, Typography } from '@mui/material';
import { useEffect, useMemo, useRef, useState } from 'react';
import { apiGet, getCurrentUser } from '../../api';
import { colors } from '../../theme';
import usePageTitle from '../../hooks/usePageTitle';
import AdminLayout from '../layout/AdminLayout';
import RangeFilter from '../../components/RangeFilter';
import FormulaBanner from '../../components/FormulaBanner';
import { MONEY_MASK } from '../../components/Money';
import { printElement } from '../../printReport';
import { DEFAULT_RANGE, resolveRange, rangeQuery } from '../../dateRange';
import { canSeeMoney } from '../../roles';

const moneyVisible = () => canSeeMoney(getCurrentUser()?.role || 'admin');

const peso = (n) => 'P' + Number(n || 0).toLocaleString(undefined, { maximumFractionDigits: 2 });

// Peso values are hidden entirely for roles without revenue visibility.
const money = (n) => (moneyVisible() ? peso(n) : MONEY_MASK);

export default function ReportsPage({ onLogout }) {
  usePageTitle('/reports');
  const [report, setReport] = useState(null);
  // Days / Weeks / Months / Quarterly / Annually — resolved to an explicit
  // from/to window the backend understands (it clamps both ends).
  const [rangePreset, setRangePreset] = useState(DEFAULT_RANGE);
  // Report template. The API returns one dataset; the template only chooses
  // which sections of it are printed. It is a presentation choice, not a
  // second report engine, so every template stays backed by the same numbers.
  const [template, setTemplate] = useState('management');
  const showSales = template === 'management' || template === 'sales';
  const showStock = template === 'management' || template === 'inventory';
  const showOrders = template === 'management' || template === 'orders';
  const showFast = template === 'management' || template === 'orders';
  const range = useMemo(() => resolveRange(rangePreset), [rangePreset]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  // Printable region for "Print / Save PDF" — wraps everything with data.
  const printAreaRef = useRef(null);
  const handlePrint = () => printElement(printAreaRef.current);

  const load = async(q) => {
    setLoading(true);
    setError('');
    try {
      const res = await apiGet(`/api/reports${q}`);
      setReport(res);
    } catch (err) {
      setError('Failed to load report: ' + err.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(rangeQuery(range)); }, [range.from, range.to]);

  const s = report?.summary || {};
  const statuses = report?.orderStatusSummary || {};

  return (
    <AdminLayout title="Reports" onLogout={onLogout}>
      <Paper sx={{ p: 3, mb: 3, backgroundColor: colors.surfaceAlt, display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 2 }}>
        <div>
          <Typography variant="h6" mb={0.5}>Management report</Typography>
          <Typography variant="body2" color="text.secondary">
            {report ? `Generated ${new Date(report.generated_at).toLocaleString()} · last ${report.days} days` : 'Loading report...'}
          </Typography>
        </div>
        <Box sx={{ display: 'flex', gap: 2, alignItems: 'center', flexWrap: 'wrap' }}>
          <FormControl size="small" sx={{ minWidth: 170 }}>
            <InputLabel id="report-template-label">Template</InputLabel>
            <Select
              labelId="report-template-label"
              label="Template"
              value={template}
              onChange={(event) => setTemplate(event.target.value)}
            >
              <MenuItem value="management">Management</MenuItem>
              <MenuItem value="sales">Sales report</MenuItem>
              <MenuItem value="inventory">Inventory report</MenuItem>
              <MenuItem value="orders">Orders report</MenuItem>
            </Select>
          </FormControl>
          <RangeFilter value={rangePreset} onChange={setRangePreset} />
          <Button
            variant="contained"
            color="secondary"
            onClick={handlePrint}
            disabled={loading || !report}
          >
            Print / Save PDF
          </Button>
        </Box>
      </Paper>

      {error ? <Paper sx={{ p: 3, backgroundColor: colors.surfaceAlt }}><Typography color="error">{error}</Typography></Paper> : null}

      {report ? (
        <Box ref={printAreaRef}>
          {/* Every peso figure in this report is one of these two sums — shown
              up top so the panel can trace each number to its source. */}
          <FormulaBanner
            title="Report math"
            items={[
              'Total sales   = Σ total_amount of all sales in the period   ·   Transactions = COUNT(sales)',
              'Daily sales   = Σ total_amount grouped per day (the "last N days" comes from the date filter)',
              'Fast movers   = Σ qty per product, ranked DESC   ·   Low-stock = products with total stock below the critical level',
            ]}
            note="Peso values stay masked for roles without revenue visibility — the math is public, the amounts are not."
          />
          <Box sx={{ height: 16 }} />
          <Box sx={{ display: 'grid', gap: 2, gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', mb: 3 }}>
            {[
              ['Total products', s.total_products],
              ['Total stock', s.total_stock],
              ['Total sales', money(s.total_sales)],
              ['Transactions', s.transactions],
              ['Customers served', s.customers_served],
              ['Paying customers', s.customers_paid],
              ['Pending approvals', s.pending_approvals],
            ].map(([label, value]) => (
              <Paper key={label} sx={{ p: 2, backgroundColor: colors.surfaceAlt, textAlign: 'center' }}>
                <Typography variant="caption" color="text.secondary">{label}</Typography>
                <Typography variant="h6">{value ?? '-'}</Typography>
              </Paper>
            ))}
          </Box>

          {showSales ? (
          <Paper sx={{ p: 3, mb: 3, backgroundColor: colors.surfaceAlt }}>
            <Typography variant="h6" mb={2}>Daily sales value</Typography>
            <TableContainer sx={{ overflowX: 'auto' }}>
              <Table size="small">
                <TableHead>
                  <TableRow>
                    <TableCell>Date</TableCell>
                    <TableCell>Transactions</TableCell>
                    <TableCell align="right">Value</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {report.dailySales.length === 0 ? (
                    <TableRow><TableCell colSpan={3}>No sales in this period.</TableCell></TableRow>
                  ) : report.dailySales.map(d => (
                    <TableRow key={d.date}>
                      <TableCell>{d.date}</TableCell>
                      <TableCell>{d.transactions}</TableCell>
                      <TableCell align="right">{money(d.value)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </TableContainer>
          </Paper>
          ) : null}

          <Box sx={{ display: 'grid', gap: 3, gridTemplateColumns: { xs: 'minmax(0, 1fr)', lg: 'minmax(0, 1fr) minmax(0, 1fr)' } }}>
            {showStock ? (
            <Paper sx={{ p: 3, backgroundColor: colors.surfaceAlt }}>
              <Typography variant="h6" mb={2}>Available stocks per location</Typography>
              <TableContainer sx={{ overflowX: 'auto' }}>
                <Table size="small">
                  <TableHead><TableRow><TableCell>Location</TableCell><TableCell align="right">Total</TableCell></TableRow></TableHead>
                  <TableBody>
                    {report.stockByLocation.map(l => (
                      <TableRow key={l.location}><TableCell>{l.location}</TableCell><TableCell align="right">{l.total}</TableCell></TableRow>
                    ))}
                  </TableBody>
                </Table>
              </TableContainer>
            </Paper>
            ) : null}

            {showOrders ? (
            <Paper sx={{ p: 3, backgroundColor: colors.surfaceAlt }}>
              <Typography variant="h6" mb={2}>Order status summary</Typography>
              <TableContainer sx={{ overflowX: 'auto' }}>
                <Table size="small">
                  <TableHead><TableRow><TableCell>Status</TableCell><TableCell align="right">Count</TableCell></TableRow></TableHead>
                  <TableBody>
                    {Object.entries(statuses).map(([k, v]) => (
                      <TableRow key={k}><TableCell sx={{ textTransform: 'capitalize' }}>{k}</TableCell><TableCell align="right">{v}</TableCell></TableRow>
                    ))}
                  </TableBody>
                </Table>
              </TableContainer>
            </Paper>
            ) : null}

            {showStock ? (
            <Paper sx={{ p: 3, backgroundColor: colors.surfaceAlt }}>
              <Typography variant="h6" mb={2}>Low-stock items (below 80)</Typography>
              <TableContainer sx={{ overflowX: 'auto' }}>
                <Table size="small">
                  <TableHead><TableRow><TableCell>Product</TableCell><TableCell align="right">Total</TableCell></TableRow></TableHead>
                  <TableBody>
                    {report.lowStock.length === 0 ? (
                      <TableRow><TableCell colSpan={2}>No low-stock items.</TableCell></TableRow>
                    ) : report.lowStock.map(l => (
                      <TableRow key={l.id}><TableCell>{l.name}</TableCell><TableCell align="right">{l.total}</TableCell></TableRow>
                    ))}
                  </TableBody>
                </Table>
              </TableContainer>
            </Paper>
            ) : null}

            {showFast ? (
            <Paper sx={{ p: 3, backgroundColor: colors.surfaceAlt }}>
              <Typography variant="h6" mb={2}>Fast-moving products</Typography>
              <TableContainer sx={{ overflowX: 'auto' }}>
                <Table size="small">
                  <TableHead><TableRow><TableCell>Product</TableCell><TableCell align="right">Units sold</TableCell><TableCell align="right">Value</TableCell></TableRow></TableHead>
                  <TableBody>
                    {report.fastMovers.map(m => (
                      <TableRow key={m.name}><TableCell>{m.name}</TableCell><TableCell align="right">{m.qty_sold}</TableCell><TableCell align="right">{money(m.value)}</TableCell></TableRow>
                    ))}
                  </TableBody>
                </Table>
              </TableContainer>
            </Paper>
            ) : null}
          </Box>
        </Box>
      ) : null}
    </AdminLayout>
  );
}
