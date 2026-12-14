import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Chip,
  MenuItem,
  Paper,
  Snackbar,
  Stack,
  TextField,
  Typography,
} from '@mui/material';
import { getSettings, updateSettings } from '../../api';
import AdminLayout from '../layout/AdminLayout';

// SYSTEM SETTINGS (Governance → System Settings)
//
// The live knobs of the deployment, editable in place by the Owner / Super
// Admin (PUT /api/settings is management-tier; the server enforces it and
// audits every change). Each control explains what it drives so a panel can
// follow the knob from UI → API → effect.
const FSN_WINDOWS = [7, 30, 90, 180, 365];
const FSN_LABELS = { 7: '7 (Days preset)', 30: '30 (Weeks preset)', 90: '90 (Months preset)', 180: '180 (Quarterly preset)', 365: '365 (Annually preset)' };

// Same ceiling the server enforces (backend/src/governance/settings.js).
const QR_MAX_CHARS = 400000;

// Turn a picked image file into a data URL the API accepts and the customer
// app can render. The QR is resized to at most 480px first: a phone screenshot
// is several megabytes, and the settings row travels to every checkout.
async function qrDataUrl(file) {
  if (!/^image\/(png|jpeg|webp)$/.test(file.type)) throw new Error('Choose a PNG, JPEG or WebP image.');
  // An object URL decodes the picked file without reading it all into memory
  // as base64 first; the canvas below produces the data URL that is saved.
  const url = URL.createObjectURL(file);
  let source;
  try {
    source = await new Promise((resolve, reject) => {
      const image = new window.Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error('Could not read that image.'));
      image.src = url;
    });
  } finally {
    URL.revokeObjectURL(url);
  }
  const scale = Math.min(1, 480 / Math.max(source.width, source.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(source.width * scale));
  canvas.height = Math.max(1, Math.round(source.height * scale));
  const context = canvas.getContext('2d');
  // White behind the code: a transparent screenshot becomes opaque, and a
  // scanner needs the quiet zone around the modules.
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(source, 0, 0, canvas.width, canvas.height);
  let encoded = canvas.toDataURL('image/png');
  if (encoded.length > QR_MAX_CHARS) encoded = canvas.toDataURL('image/jpeg', 0.85);
  if (encoded.length > QR_MAX_CHARS) {
    throw new Error('That image is too large even after resizing. Crop the QR code and try again.');
  }
  return encoded;
}

// Optional QR image for one payment channel: pick, preview, remove. Empty is a
// valid value, so a store without a QR keeps showing the account text only.
function QrImageField({ label, helperText, value, disabled, onChange }) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const pick = async(event) => {
    const file = event.target.files && event.target.files[0];
    event.target.value = '';
    if (!file) return;
    setBusy(true);
    setError('');
    try {
      onChange(await qrDataUrl(file));
    } catch (err) {
      setError(err.message || 'Could not read that image.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Box>
      <Stack direction="row" spacing={2} alignItems="center" sx={{ flexWrap: 'wrap' }}>
        {value ? (
          <Box
            component="img"
            src={value}
            alt={`${label} preview`}
            sx={{ backgroundColor: '#fff', border: '1px solid', borderColor: 'divider', borderRadius: 1, height: 120, objectFit: 'contain', p: 1, width: 120 }}
          />
        ) : null}
        <Button variant="outlined" component="label" disabled={disabled || busy}>
          {busy ? 'Reading image…' : value ? 'Replace QR image' : 'Choose QR image'}
          <input type="file" hidden accept="image/png,image/jpeg,image/webp" onChange={pick} />
        </Button>
        {value ? (
          <Button
            color="inherit"
            disabled={disabled || busy}
            onClick={() => { setError(''); onChange(''); }}
          >
            Remove image
          </Button>
        ) : null}
      </Stack>
      <Typography variant="caption" color={error ? 'error' : 'text.secondary'} sx={{ display: 'block', mt: 1 }}>
        {error || helperText}
      </Typography>
    </Box>
  );
}

export default function SettingsPage({ user, onLogout }) {
  const isManagement = ['super_admin', 'owner'].includes(user?.role);
  const [form, setForm] = useState(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');

  const load = useCallback(async() => {
    try {
      const data = await getSettings();
      setForm(data);
      setError('');
    } catch (err) {
      setError(err.message || 'Could not load settings.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const dirty = useMemo(() => form?._dirty === true, [form]);

  const change = (key, value) => setForm((f) => ({ ...f, [key]: value, _dirty: true }));

  const save = async() => {
    if (!form) return;
    setSaving(true);
    setError('');
    try {
      const result = await updateSettings({
        demo_accounts_disabled: Boolean(form.demo_accounts_disabled),
        fsn_window_days: Number(form.fsn_window_days),
        low_stock_multiplier: Number(form.low_stock_multiplier),
        session_token_hours: Number(form.session_token_hours),
        stocktake_cycle_days: Number(form.stocktake_cycle_days),
        eoq_ordering_cost: Number(form.eoq_ordering_cost),
        eoq_annual_holding_rate: Number(form.eoq_annual_holding_rate),
        reorder_lead_time_days: Number(form.reorder_lead_time_days),
        safety_stock_z_score: Number(form.safety_stock_z_score),
        abc_a_threshold_percent: Number(form.abc_a_threshold_percent),
        abc_b_threshold_percent: Number(form.abc_b_threshold_percent),
        lot_allocation_policy: form.lot_allocation_policy,
        // Manual payment details. The customer app reads these through the
        // public /api/payment-details endpoint and prints them at the payment
        // step, so an empty value here means "contact the store".
        payment_gcash_number: form.payment_gcash_number || '',
        payment_gcash_name: form.payment_gcash_name || '',
        payment_bank_name: form.payment_bank_name || '',
        payment_bank_account_name: form.payment_bank_account_name || '',
        payment_bank_account_number: form.payment_bank_account_number || '',
        // Optional QR screenshots, already resized to a data URL by the picker.
        payment_gcash_qr: form.payment_gcash_qr || '',
        payment_bank_qr: form.payment_bank_qr || '',
        payment_notes: form.payment_notes || '',
      });
      setForm({ ...result.settings, _dirty: false });
      setToast('Settings saved — changes take effect immediately.');
    } catch (err) {
      const details = err.body?.details;
      setError(details ? details.join(' · ') : err.message || 'Could not save settings.');
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <AdminLayout title="System Settings" onLogout={onLogout}>
        <Typography sx={{ p: 3 }}>Loading settings…</Typography>
      </AdminLayout>
    );
  }

  return (
    <AdminLayout title="System Settings" onLogout={onLogout}>
      <Box sx={{ p: { xs: 2, md: 3 } }}>
        <Stack direction="row" alignItems="center" spacing={1} sx={{ mb: 1 }}>
          <Typography variant="h5">System Settings</Typography>
          <Chip size="small" color={isManagement ? 'success' : 'default'} label={isManagement ? 'Owner / Super Admin — can edit' : 'Admin — read-only'} />
        </Stack>
        <Typography variant="body2" color="text.secondary" sx={{ mb: 3 }}>
        Live runtime configuration for the whole deployment. Changes apply immediately — no redeploy —
        and every change is recorded in the Audit Trail.
        </Typography>

        {error ? <Alert severity="error" sx={{ mb: 2 }} onClose={() => setError('')}>{error}</Alert> : null}

        {form ? (
          <Paper sx={{ p: 3, display: 'grid', gap: 3, maxWidth: 720 }}>
            <Alert severity="info">
            Replenishment values start with demonstration assumptions. Replace them with Sylver’s purchasing cost, supplier lead time, and desired service target before relying on purchase recommendations. Changes are logged in the Audit Trail.
            </Alert>

            <TextField
              select
              label="Demo accounts"
              value={form.demo_accounts_disabled ? 'disabled' : 'enabled'}
              onChange={(e) => change('demo_accounts_disabled', e.target.value === 'disabled')}
              disabled={!isManagement || saving}
              helperText={
                form.demo_accounts_disabled
                  ? 'Seeded demo logins (admin/customer/staff/owner/superadmin) are refused with the generic "invalid username or password" — the OWASP no-default-accounts rule.'
                  : 'Seeded demo accounts can sign in (convenient for demos). Disable before going to production.'
              }
            >
              <MenuItem value="enabled">Enabled — demo logins work (demo mode)</MenuItem>
              <MenuItem value="disabled">Disabled — demo logins refused (production mode)</MenuItem>
            </TextField>

            <TextField
              select
              label="Default FSN / analytics window"
              value={Number(form.fsn_window_days)}
              onChange={(e) => change('fsn_window_days', Number(e.target.value))}
              disabled={!isManagement || saving}
              helperText="The Fast/Slow/Non-moving classification and the dashboard ranges default to this window. An explicit date-range filter on a page still wins."
            >
              {FSN_WINDOWS.map((d) => (
                <MenuItem key={d} value={d}>{FSN_LABELS[d] || `${d} days`}</MenuItem>
              ))}
            </TextField>

            <TextField
              label="Low-stock badge factor"
              type="number"
              inputProps={{ step: 0.1, min: 1, max: 3 }}
              value={form.low_stock_multiplier}
              onChange={(e) => change('low_stock_multiplier', e.target.value)}
              disabled={!isManagement || saving}
              helperText="A product shows the Low Stock badge when its quantity is at or below its critical level × this factor (1.0 = only at the critical line, 1.5 = the default early warning)."
            />

            <TextField
              select
              label="Session lifetime (hours)"
              value={Number(form.session_token_hours)}
              onChange={(e) => change('session_token_hours', Number(e.target.value))}
              disabled={!isManagement || saving}
              helperText="How long a login stays valid before re-authentication is required. Applies to tokens issued after the change; existing sessions keep their original expiry. Logging out revokes a session immediately regardless of this value."
            >
              {[1, 4, 8, 12, 24, 48, 72, 168].map((h) => (
                <MenuItem key={h} value={h}>{h} {h === 1 ? 'hour' : 'hours'}{h === 8 ? ' (a shift)' : ''}{h === 24 ? ' (default)' : ''}</MenuItem>
              ))}
            </TextField>

            <TextField
              select
              label="Stocktake recount cycle"
              value={Number(form.stocktake_cycle_days)}
              onChange={(e) => change('stocktake_cycle_days', Number(e.target.value))}
              disabled={!isManagement || saving}
              helperText="How long a count stays fresh before its shelf is due to be walked again. A shelf counts as re-counted only when EVERY line stocked on it is inside this window, so a partial walk never resets the clock — see the Stocktake Schedule."
            >
              {[7, 14, 30, 60, 90, 180, 365].map((d) => (
                <MenuItem key={d} value={d}>
                  {d} days{d === 30 ? ' (default — monthly)' : d === 7 ? ' (weekly)' : d === 90 ? ' (quarterly)' : d === 365 ? ' (yearly)' : ''}
                </MenuItem>
              ))}
            </TextField>

            <Typography variant="subtitle1" sx={{ mb: -2 }}>Where customers send payment</Typography>
            <Alert severity="info">
            No payment gateway is used. Customers transfer to these accounts, submit the
            reference number in the app, and staff verify the payment under Payments.
            Leave a field empty to hide it: the app then tells the customer to contact
            the store instead of showing a blank account.
            </Alert>
            <TextField
              label="GCash number"
              value={form.payment_gcash_number || ''}
              onChange={(e) => change('payment_gcash_number', e.target.value)}
              disabled={!isManagement || saving}
              inputProps={{ maxLength: 60 }}
              helperText="For example 09171234567. Shown to the customer with the GCash account name."
            />
            <TextField
              label="GCash account name"
              value={form.payment_gcash_name || ''}
              onChange={(e) => change('payment_gcash_name', e.target.value)}
              disabled={!isManagement || saving}
              inputProps={{ maxLength: 120 }}
              helperText="The name registered on that GCash account, so the customer can check it before sending."
            />
            <QrImageField
              label="GCash QR"
              value={form.payment_gcash_qr || ''}
              onChange={(value) => change('payment_gcash_qr', value)}
              disabled={!isManagement || saving}
              helperText="Optional. The GCash QR screenshot customers can scan at the payment step. Leave it empty to show only the number and name."
            />
            <TextField
              label="Bank name"
              value={form.payment_bank_name || ''}
              onChange={(e) => change('payment_bank_name', e.target.value)}
              disabled={!isManagement || saving}
              inputProps={{ maxLength: 120 }}
              helperText="For example BPI or BDO. Shown only when the bank name and account number are both filled in."
            />
            <TextField
              label="Bank account name"
              value={form.payment_bank_account_name || ''}
              onChange={(e) => change('payment_bank_account_name', e.target.value)}
              disabled={!isManagement || saving}
              inputProps={{ maxLength: 120 }}
              helperText="Account name on the store bank account."
            />
            <TextField
              label="Bank account number"
              value={form.payment_bank_account_number || ''}
              onChange={(e) => change('payment_bank_account_number', e.target.value)}
              disabled={!isManagement || saving}
              inputProps={{ maxLength: 60 }}
              helperText="Text, not a number: a leading zero is part of the account number."
            />
            <QrImageField
              label="Bank QR"
              value={form.payment_bank_qr || ''}
              onChange={(value) => change('payment_bank_qr', value)}
              disabled={!isManagement || saving}
              helperText="Optional. The bank's QR code image customers can scan at the payment step. Leave it empty to show only the bank details."
            />
            <TextField
              label="Payment notes (optional)"
              value={form.payment_notes || ''}
              onChange={(e) => change('payment_notes', e.target.value)}
              disabled={!isManagement || saving}
              inputProps={{ maxLength: 500 }}
              multiline
              minRows={2}
              helperText="Printed under the account details, for example the branch or the cut-off time for same-day confirmation."
            />

            <Typography variant="subtitle1" sx={{ mb: -2 }}>Inventory planning assumptions</Typography>
            <TextField
              label="Cost to place one order (₱)"
              type="number"
              inputProps={{ step: 1, min: 0.01, max: 1000000 }}
              value={form.eoq_ordering_cost}
              onChange={(e) => change('eoq_ordering_cost', e.target.value)}
              disabled={!isManagement || saving}
              helperText="EOQ uses this as the order setup cost per replenishment. Demo default: ₱50."
            />
            <TextField
              label="Annual holding cost rate"
              type="number"
              inputProps={{ step: 0.01, min: 0.01, max: 5 }}
              value={form.eoq_annual_holding_rate}
              onChange={(e) => change('eoq_annual_holding_rate', e.target.value)}
              disabled={!isManagement || saving}
              helperText="Fraction of one unit’s cost spent holding it for a year; 0.20 means 20%."
            />
            <TextField
              label="Supplier lead time (days)"
              type="number"
              inputProps={{ step: 1, min: 1, max: 365 }}
              value={form.reorder_lead_time_days}
              onChange={(e) => change('reorder_lead_time_days', e.target.value)}
              disabled={!isManagement || saving}
              helperText="Used by the reorder point calculation. Demo default: 7 days."
            />
            <TextField
              label="Safety stock service factor (Z)"
              type="number"
              inputProps={{ step: 0.01, min: 0.01, max: 4 }}
              value={form.safety_stock_z_score}
              onChange={(e) => change('safety_stock_z_score', e.target.value)}
              disabled={!isManagement || saving}
              helperText="Multiplies daily-demand variation; 1.65 is approximately a 95% service target under a normal-demand assumption."
            />
            <TextField
              label="ABC A-class cumulative limit (%)"
              type="number"
              inputProps={{ step: 1, min: 1, max: 99 }}
              value={form.abc_a_threshold_percent}
              onChange={(e) => change('abc_a_threshold_percent', e.target.value)}
              disabled={!isManagement || saving}
              helperText="Default: 70%. The B-class limit must be higher."
            />
            <TextField
              label="ABC B-class cumulative limit (%)"
              type="number"
              inputProps={{ step: 1, min: 2, max: 100 }}
              value={form.abc_b_threshold_percent}
              onChange={(e) => change('abc_b_threshold_percent', e.target.value)}
              disabled={!isManagement || saving}
              helperText="Default: 90%; products beyond this cumulative sales value are class C."
            />
            <TextField
              select
              label="Batch allocation policy"
              value={form.lot_allocation_policy}
              onChange={(e) => change('lot_allocation_policy', e.target.value)}
              disabled={!isManagement || saving}
              helperText="FEFO prioritizes the earliest expiry for dated products. FIFO prioritizes the oldest received lot."
            >
              <MenuItem value="FEFO">FEFO (recommended for dated products)</MenuItem>
              <MenuItem value="FIFO">FIFO (oldest received first)</MenuItem>
            </TextField>

            <Stack direction="row" spacing={2} alignItems="center">
              <Button
                variant="contained"
                onClick={save}
                disabled={!isManagement || saving || !dirty}
              >
                {saving ? 'Saving…' : 'Save changes'}
              </Button>
              {!isManagement && (
                <Typography variant="caption" color="text.secondary">
                Ask an Owner or Super Admin to change these values.
                </Typography>
              )}
            </Stack>
          </Paper>
        ) : null}

        <Snackbar
          open={!!toast}
          autoHideDuration={4000}
          onClose={() => setToast('')}
          message={toast}
        />
      </Box>
    </AdminLayout>
  );
}
