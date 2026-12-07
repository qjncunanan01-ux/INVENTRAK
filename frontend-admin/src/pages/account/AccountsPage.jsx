import { useEffect, useMemo, useState } from 'react';
import { Alert, Box, Chip, MenuItem, Paper, TextField, Typography } from '@mui/material';
import { apiGet, getCurrentUser, promoteUser } from '../../api';
import { MANAGEMENT_TIER, roleMeta } from '../../roles';
import { colors } from '../../theme';
import usePageTitle from '../../hooks/usePageTitle';
import AdminLayout from '../layout/AdminLayout';

// Account & Permission Management (Web Administration).
//
// The backend already owns the rule (see backend/src/roles.js): an Admin may
// grant staff/admin, and only an Owner or Super Admin may grant the privileged
// roles. These two lists are the client mirror of ASSIGNABLE_BY_ADMIN /
// ASSIGNABLE_BY_MANAGEMENT — they only keep the dropdown from OFFERING a
// choice that would answer 403. The server is still the gate.
const ASSIGNABLE_BY_ADMIN = ['staff', 'admin'];
const ASSIGNABLE_BY_MANAGEMENT = ['customer', 'staff', 'admin', 'super_admin', 'owner'];

// What each tier may actually use, restated from the role spec so the person
// changing a role can see the consequences before they click. Kept as data (not
// prose) so the rows can't drift apart from the labels.
const CAPABILITIES = [
  { label: 'Dashboard, products, inventory, orders & approvals', allowed: ['admin', 'super_admin', 'owner'] },
  { label: 'Sales, prices, payments & revenue figures', allowed: ['admin', 'super_admin', 'owner'] },
  { label: 'Reports, audit trail, backup & system settings', allowed: ['super_admin', 'owner'] },
  { label: 'Account, role & permission changes', allowed: ['super_admin', 'owner'] },
  { label: 'Counts, QR scanning & adjustment requests (staff app only)', allowed: ['staff'] },
  { label: 'Catalog browsing, order inquiry & payment (customer app only)', allowed: ['customer'] },
];

const TIER_ROLES = ['customer', 'staff', 'admin', 'super_admin', 'owner'];

function RoleChip({ role }) {
  const meta = roleMeta(role);
  return (
    <Chip
      label={meta.label}
      size="small"
      sx={{ backgroundColor: meta.color, color: '#fff', fontWeight: 700, letterSpacing: 0.4 }}
    />
  );
}

export default function AccountsPage({ onLogout }) {
  usePageTitle('/accounts');
  const me = getCurrentUser();
  const actorRole = (me && me.role) || 'admin';
  const canGrantPrivileged = MANAGEMENT_TIER.includes(actorRole);
  const assignable = canGrantPrivileged ? ASSIGNABLE_BY_MANAGEMENT : ASSIGNABLE_BY_ADMIN;

  const [users, setUsers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [query, setQuery] = useState('');
  const [busyId, setBusyId] = useState(null);

  useEffect(() => {
    let alive = true;
    apiGet('/api/users')
      .then((rows) => {
        if (alive) setUsers(Array.isArray(rows) ? rows : []);
      })
      .catch((err) => {
        if (alive) setError((err && err.message) || 'Could not load accounts.');
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return users;
    return users.filter((u) => [u.username, u.email, roleMeta(u.role).label, u.role]
      .some((value) => String(value || '').toLowerCase().includes(q)));
  }, [users, query]);

  const changeRole = async(user, role) => {
    if (!role || role === user.role) return;
    setError('');
    setNotice('');
    setBusyId(user.id);
    try {
      const res = await promoteUser({ username: user.username, role });
      const applied = (res && res.user && res.user.role) || role;
      setUsers((rows) => rows.map((u) => (u.id === user.id ? { ...u, role: applied } : u)));
      setNotice(`${user.username} is now ${roleMeta(applied).label}. The change applies at their next sign-in.`);
    } catch (err) {
      const message = (err && err.message) || `Could not change the role for ${user.username}.`;
      setError(message);
    } finally {
      setBusyId(null);
    }
  };

  const count = users.length;

  return (
    <AdminLayout title="Accounts & Permissions" onLogout={onLogout}>
      <Typography variant="body2" sx={{ color: colors.textSecondary, mb: 2 }}>
        Every account in one place. A role change takes effect at that account&apos;s next sign-in —
        the session token embeds the role when the person logs in.
      </Typography>

      {error ? <Alert severity="error" sx={{ mb: 2 }}>{error}</Alert> : null}
      {notice ? <Alert severity="success" sx={{ mb: 2 }}>{notice}</Alert> : null}

      {/* What each role may use — the consequence of the change below. */}
      <Paper sx={{ p: 3, mb: 3, backgroundColor: colors.surfaceAlt }}>
        <Typography variant="h6" sx={{ fontWeight: 700, mb: 2 }}>
          What each role can do
        </Typography>
        <Box sx={{ display: 'grid', gap: 1 }}>
          {CAPABILITIES.map((row) => (
            <Box
              key={row.label}
              sx={{
                display: 'grid',
                gridTemplateColumns: { xs: 'minmax(0, 1fr)', md: 'minmax(0, 2fr) minmax(0, 1fr)' },
                gap: 1,
                alignItems: 'center',
                py: 0.75,
                borderBottom: `1px solid ${colors.border}`,
                '&:last-of-type': { borderBottom: 'none' },
              }}
            >
              <Typography variant="body2">{row.label}</Typography>
              <Box sx={{ display: 'flex', gap: 0.75, flexWrap: 'wrap' }}>
                {row.allowed.map((role) => <RoleChip key={role} role={role} />)}
              </Box>
            </Box>
          ))}
        </Box>
        <Typography variant="caption" sx={{ display: 'block', mt: 1.5, color: colors.textSecondary }}>
          You are signed in as {roleMeta(actorRole).label}.{' '}
          {canGrantPrivileged
            ? 'As management you may grant any role, including Owner and Super Admin.'
            : 'An Admin may assign Staff or Admin; only an Owner or Super Admin may grant the privileged roles.'}
        </Typography>
      </Paper>

      {/* Account list */}
      <Paper sx={{ p: 3 }}>
        <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 2, mb: 2 }}>
          <Box>
            <Typography variant="h6" sx={{ fontWeight: 700 }}>
              Accounts
            </Typography>
            <Typography variant="body2" sx={{ color: colors.textSecondary }}>
              {loading ? 'Loading accounts…' : `${count} account${count === 1 ? '' : 's'}`}
            </Typography>
          </Box>
          <TextField
            size="small"
            label="Search accounts"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            sx={{ minWidth: 240 }}
          />
        </Box>

        {!loading && visible.length === 0 ? (
          <Typography variant="body2" sx={{ color: colors.textSecondary, py: 2 }}>
            {users.length === 0 ? 'No accounts yet.' : 'No account matches that search.'}
          </Typography>
        ) : null}

        <Box sx={{ display: 'grid', gap: 1 }}>
          {visible.map((user) => {
            const isSelf = Boolean(me && me.id && user.id === me.id);
            const roleAssignable = assignable.includes(user.role);
            const disabled = isSelf || !roleAssignable || busyId === user.id;
            const meta = roleMeta(user.role);
            return (
              <Box
                key={user.id}
                sx={{
                  display: 'grid',
                  gridTemplateColumns: { xs: 'minmax(0, 1fr)', md: 'minmax(0, 2fr) minmax(0, 2fr)' },
                  gap: 1,
                  alignItems: 'center',
                  p: 1.5,
                  borderRadius: 2,
                  border: `1px solid ${colors.border}`,
                  backgroundColor: colors.surface,
                }}
              >
                <Box sx={{ minWidth: 0 }}>
                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
                    <Typography variant="subtitle1" sx={{ fontWeight: 700 }} noWrap>
                      {user.username}
                    </Typography>
                    <RoleChip role={user.role} />
                    {isSelf ? <Chip label="You" size="small" variant="outlined" /> : null}
                  </Box>
                  <Typography variant="caption" sx={{ display: 'block', color: colors.textSecondary }}>
                    {user.email || 'no email on file'}
                    {user.email_verified === false ? ' · email not verified' : ''}
                    {user.google_sub ? ' · linked Google account' : ''}
                  </Typography>
                </Box>

                <TextField
                  select
                  size="small"
                  label={`Role for ${user.username}`}
                  value={user.role}
                  onChange={(e) => changeRole(user, e.target.value)}
                  disabled={disabled}
                  helperText={
                    isSelf
                      ? 'You cannot change your own role.'
                      : !roleAssignable
                        ? `Only an Owner or Super Admin may change a ${meta.label} account.`
                        : 'Applies at the account’s next sign-in.'
                  }
                  sx={{ minWidth: 0 }}
                >
                  <MenuItem value={user.role} disabled>
                    {meta.label} (current)
                  </MenuItem>
                  {assignable
                    .filter((role) => role !== user.role)
                    .map((role) => (
                      <MenuItem key={role} value={role}>
                        {roleMeta(role).label}
                      </MenuItem>
                    ))}
                </TextField>
              </Box>
            );
          })}
        </Box>
      </Paper>

      <Typography variant="caption" sx={{ display: 'block', mt: 2, color: colors.textSecondary }}>
        Every role change is written to the audit trail. Roles outside your tier stay read-only here.
      </Typography>
    </AdminLayout>
  );
}

// Re-exported for the test so the mirror can be asserted against roles.js
// without duplicating the lists in the test file.
export { ASSIGNABLE_BY_ADMIN, ASSIGNABLE_BY_MANAGEMENT, TIER_ROLES };
