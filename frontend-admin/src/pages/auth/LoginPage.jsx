import { Alert, Box, Button, InputAdornment, IconButton, Paper, Snackbar, TextField, Typography } from '@mui/material';
import AdminPanelSettingsOutlined from '@mui/icons-material/AdminPanelSettingsOutlined';
import Visibility from '@mui/icons-material/Visibility';
import VisibilityOff from '@mui/icons-material/VisibilityOff';
import { useEffect, useRef, useState } from 'react';
import { API_BASE_URL, mfaVerify, setToken } from '../../api';
import { ADMIN_TIER, roleMeta } from '../../roles';
import { brandSidebar, colors, company } from '../../theme';
import usePageTitle from '../../hooks/usePageTitle';

// Demo accounts the quick-fill grid populates — the WEB PORTAL roles people
// actually sign in with (see src/roles.js).
//
// Staff is deliberately absent: per the role spec the Inventory Staff
// experience is the MOBILE app only (QR scanning, counts, adjustment requests)
// — the backend refuses a staff login sent with the portal flag (403
// portal_mobile_only).
//
// Super Admin is absent too, and for a different reason: it holds EXACTLY the
// same power as Owner (both are Admin tier + Management tier; no route treats
// them differently), so offering it as a second button only asks the user to
// choose between two identical doors. The role still exists for an optional IT
// deputy — such an account signs in with its own username, not a demo button.
const DEMO_ACCOUNTS = [
  { label: 'Owner', username: 'owner', password: 'owner123', note: 'full oversight' },
  { label: 'Admin', username: 'admin', password: 'admin123', note: 'products & approvals' },
];

// Landing route per role. All portal roles land on the dashboard.
function homeForRole() {
  return '/';
}

export default function LoginPage({ onLogin }) {
  usePageTitle('/');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [capsLock, setCapsLock] = useState(false);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [lockoutLeft, setLockoutLeft] = useState(0);
  const [showDemo, setShowDemo] = useState(false);
  const [snackbar, setSnackbar] = useState({ open: false, message: '', severity: 'success' });
  // Admin MFA second factor: after a successful password login the backend
  // returns mfa_required + a short-lived challenge token instead of a session.
  const [mfaToken, setMfaToken] = useState(null);
  const [mfaCode, setMfaCode] = useState('');

  // The post-login redirect is deferred 500ms so the success snackbar is seen.
  // It must be cancellable: see the handleLogin comment.
  const redirectRef = useRef(null);
  useEffect(() => () => {
    if (redirectRef.current) clearTimeout(redirectRef.current);
  }, []);

  // Live countdown while the account is locked out (429 with retryAfterSeconds).
  useEffect(() => {
    if (lockoutLeft <= 0) return undefined;
    const t = setInterval(() => setLockoutLeft((s) => Math.max(0, s - 1)), 1000);
    return () => clearInterval(t);
  }, [lockoutLeft]);

  // One tap fills the demo account so presenters never type credentials on
  // stage (and the form stays clean for real accounts).
  const fillDemo = (username) => {
    const account = DEMO_ACCOUNTS.find((a) => a.username === username);
    if (!account) return;
    setUsername(account.username);
    setPassword(account.password);
    setError('');
  };

  const handleSubmit = async() => {
    if (lockoutLeft > 0) return;
    if (!username || !password) {
      setError('Please enter username and password.');
      return;
    }
    setLoading(true);
    setError('');
    try {
      const res = await fetch(`${API_BASE_URL}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // portal: 'admin' tells the backend this login came from the web
        // portal, so it refuses mobile-only (staff) accounts with a 403
        // portal_mobile_only response instead of a session.
        body: JSON.stringify({ username, password, portal: 'admin' }),
      });
      const data = await res.json();
      if (!res.ok) {
        // Brute-force lockout: surface the wait and disable the button until
        // the backend says the account unlocks (retryAfterSeconds).
        if (res.status === 429 && data.retryAfterSeconds) {
          setLockoutLeft(data.retryAfterSeconds);
          setError(
            `Too many failed login attempts. Try again in ${data.retryAfterSeconds}s.`,
          );
          return;
        }
        setError(data.error || 'Login failed');
        return;
      }
      // Admin MFA: password accepted, now ask for the authenticator code.
      if (data.mfa_required) {
        setMfaToken(data.mfaToken);
        setMfaCode('');
        setError('');
        setLoading(false);
        return;
      }
      // Portal gate (belt to the backend's suspenders): the web admin is a
      // desktop surface for the admin tier only. Staff authenticate fine on
      // the backend (the 403 above fires when portal is set) — this client
      // check keeps the door shut even against an older backend that doesn't
      // send the flag yet.
      if (!data.user || !ADMIN_TIER.includes(data.user.role)) {
        setError(
          data.user && data.user.role === 'staff'
            ? 'Inventory Staff accounts are mobile-only — scan QR tags and submit counts from Sylver\'s mobile app instead.'
            : 'This account does not have web admin access.',
        );
        return;
      }
      setToken(data.token);
      setSnackbar({ open: true, message: 'Login successful!', severity: 'success' });
      // Held in a ref and cleared on unmount. A bare setTimeout here fires into
      // a torn-down environment if the page goes away inside the 500ms — which
      // surfaced as an unhandled "window is not defined" that failed an
      // unrelated test file, and would equally redirect a user who had already
      // navigated somewhere else.
      redirectRef.current = setTimeout(() => {
        onLogin(data.user);
        // Always land on this role's home after login, regardless of which
        // page the user was on before (e.g. logged out from Products).
        window.location.href = homeForRole();
      }, 500);
    } catch (err) {
      setError('Network error — could not reach the server. Check your connection and try again.');
    } finally {
      setLoading(false);
    }
  };

  // Second factor: exchange the challenge token + authenticator code for a
  // real session. The challenge expires in 10 minutes.
  const handleMfaSubmit = async() => {
    if (!mfaCode) {
      setError('Enter the 6-digit code from your authenticator app.');
      return;
    }
    setLoading(true);
    setError('');
    try {
      const data = await mfaVerify({ mfaToken, code: mfaCode });
      if (!data.user || !ADMIN_TIER.includes(data.user.role)) {
        setError('This account does not have web admin access.');
        return;
      }
      setToken(data.token);
      setMfaToken(null);
      setSnackbar({ open: true, message: 'MFA verified — login successful!', severity: 'success' });
      setTimeout(() => {
        onLogin(data.user);
        window.location.href = homeForRole();
      }, 500);
    } catch (err) {
      setError(err.status === 429 ? 'Too many attempts. Wait a moment and try again.' : (err.message || 'Invalid code'));
    } finally {
      setLoading(false);
    }
  };

  const handleKeyDown = (e) => {
    if (e.key === 'Enter') (mfaToken ? handleMfaSubmit() : handleSubmit());
  };

  return (
    <>
      <Box
        sx={{
          minHeight: '100vh',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          backgroundColor: colors.background,
          px: { xs: 2, sm: 3 },
          py: { xs: 4, md: 6 },
        }}
      >
        <Paper
          elevation={0}
          sx={{
            width: '100%',
            maxWidth: 880,
            overflow: 'hidden',
            borderRadius: 3,
            border: `1px solid ${colors.border}`,
            boxShadow: '0 1px 2px rgba(38, 51, 38, 0.05)',
            display: 'grid',
            gridTemplateColumns: { xs: 'minmax(0, 1fr)', md: 'minmax(0, 5fr) minmax(0, 7fr)' },
          }}
        >
          {/* Brand panel: the same dark green as the sidebar, so white type
              stays readable. The supplied artwork is opaque white, so the mark
              sits on a white chip — never recoloured or cropped. */}
          <Box
            sx={{
              p: { xs: 3, md: 4 },
              backgroundColor: brandSidebar,
              color: '#fff',
              display: 'flex',
              flexDirection: 'column',
              gap: 2.5,
            }}
          >
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
              <Box
                sx={{
                  width: 44,
                  height: 44,
                  p: 0.5,
                  borderRadius: 2,
                  backgroundColor: '#fff',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                }}
              >
                <Box
                  component="img"
                  src={company.symbol}
                  alt={`${company.name} logo`}
                  sx={{ width: '100%', height: '100%', objectFit: 'contain' }}
                />
              </Box>
              <Box sx={{ minWidth: 0 }}>
                <Typography variant="subtitle1" sx={{ fontWeight: 700, lineHeight: 1.2 }}>
                  {company.name}
                </Typography>
                <Typography variant="caption" sx={{ opacity: 0.8, letterSpacing: 0.3 }}>
                  {company.tagline}
                </Typography>
              </Box>
            </Box>

            <Box>
              <Typography variant="h5" component="h1" sx={{ fontWeight: 700, mb: 1 }}>
                {company.software} Admin
              </Typography>
              <Typography variant="body2" sx={{ opacity: 0.86 }}>
                Secure inventory controls and analytics.
              </Typography>
            </Box>

            <Box component="ul" sx={{ m: 0, pl: 2.5, display: 'grid', gap: 0.75 }}>
              {[
                'Real-time stock across every location',
                'QR scanning, counts and stocktake',
                'Orders, payments and approvals in one place',
              ].map((item) => (
                <Typography key={item} component="li" variant="body2" sx={{ opacity: 0.9 }}>
                  {item}
                </Typography>
              ))}
            </Box>

            <Typography variant="caption" sx={{ mt: 'auto', opacity: 0.72, lineHeight: 1.5 }}>
              Inventory Staff: sign in from Sylver&apos;s mobile app to scan QR tags and submit counts — this portal is desktop-only.
            </Typography>
          </Box>

          {/* Form panel */}
          <Box sx={{ p: { xs: 3, md: 4 } }}>
            <Typography variant="h6" component="h2" sx={{ fontWeight: 700, mb: 0.5 }}>
              Sign in
            </Typography>
            <Typography variant="body2" sx={{ color: colors.textSecondary, mb: 3 }}>
              Use your admin credentials to manage products, inventory and orders.
              Roles: Owner and Admin — an optional Super Admin has the same power as the Owner.
              Inventory Staff sign in from the mobile app instead.
            </Typography>

            {/* Demo quick-fill: one tap per role populates the account, then
                press Login. Covers every portal sign-in role so nothing is
                typed on stage. */}
            <Box
              sx={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))',
                gap: 1,
                mb: 1.5,
              }}
            >
              {DEMO_ACCOUNTS.map((account) => {
                const meta = roleMeta(account.username);
                return (
                  <Button
                    key={account.username}
                    fullWidth
                    variant="outlined"
                    onClick={() => fillDemo(account.username)}
                    aria-label={`Fill ${account.label} demo account`}
                    disabled={loading}
                    sx={{
                      flexDirection: 'column',
                      alignItems: 'flex-start',
                      gap: 0.25,
                      py: 1,
                      px: 1.25,
                      textTransform: 'none',
                      color: colors.textPrimary,
                      borderColor: colors.border,
                      backgroundColor: colors.surface,
                      '&:hover': {
                        borderColor: meta.color,
                        backgroundColor: colors.surfaceAlt,
                      },
                      '& .MuiButton-startIcon': {
                        color: meta.color,
                        ml: 0,
                        mb: 0.25,
                      },
                    }}
                  >
                    <AdminPanelSettingsOutlined fontSize="small" />
                    <Box sx={{ fontWeight: 700, fontSize: '0.82rem', lineHeight: 1.2 }}>
                      {account.label}
                    </Box>
                    <Box sx={{ fontSize: '0.7rem', color: colors.textSecondary, lineHeight: 1.3, textAlign: 'left' }}>
                      <span>{showDemo ? `${account.username} / ${account.password}` : 'Tap to fill'}</span>
                      {` · ${account.note}`}
                    </Box>
                  </Button>
                );
              })}
            </Box>
            <Typography
              variant="caption"
              component="span"
              sx={{ display: 'inline-block', mb: 3, color: colors.textSecondary, cursor: 'pointer', textDecoration: 'underline' }}
              onClick={() => setShowDemo(s => !s)}
            >
              {showDemo ? 'Hide demo credentials' : 'Show demo credentials'} — one tap fills the account, then press Login.
            </Typography>

            {error ? <Alert severity="error" sx={{ mb: 2 }} aria-live="polite">{error}</Alert> : null}
            {mfaToken ? (
              <>
                <Typography variant="body2" sx={{ mb: 2, color: colors.textSecondary }}>
              Two-factor authentication is enabled for this account. Enter the 6-digit code from your authenticator app (Google Authenticator, Authy, etc.).
                </Typography>
                <TextField
                  fullWidth
                  variant="outlined"
                  label="Authenticator code"
                  value={mfaCode}
                  onChange={e => setMfaCode(e.target.value)}
                  onKeyDown={handleKeyDown}
                  autoFocus
                  inputProps={{ maxLength: 6, inputMode: 'numeric' }}
                  sx={{ mb: 3 }}
                  disabled={loading}
                />
                <Button fullWidth variant="contained" color="secondary" onClick={handleMfaSubmit} disabled={loading} size="large">
                  {loading ? 'Verifying…' : 'Verify code'}
                </Button>
                <Button fullWidth variant="outlined" onClick={() => setMfaToken(null)} sx={{ mt: 1 }} disabled={loading}>
              ← Back to login
                </Button>
              </>
            ) : (
              <>
                <TextField
                  fullWidth
                  variant="outlined"
                  label="Username"
                  value={username}
                  onChange={e => setUsername(e.target.value)}
                  onKeyDown={handleKeyDown}
                  autoComplete="username"
                  sx={{ mb: 2 }}
                  disabled={loading}
                />
                <TextField
                  fullWidth
                  variant="outlined"
                  label="Password"
                  type={showPassword ? 'text' : 'password'}
                  value={password}
                  onChange={e => setPassword(e.target.value)}
                  onKeyDown={handleKeyDown}
                  onKeyUp={e => setCapsLock(Boolean(e.getModifierState && e.getModifierState('CapsLock')))}
                  autoComplete="current-password"
                  sx={{ mb: 1 }}
                  disabled={loading}
                  InputProps={{
                    endAdornment: (
                      <InputAdornment position="end">
                        <IconButton
                          aria-label={showPassword ? 'Hide password' : 'Show password'}
                          onClick={() => setShowPassword((s) => !s)}
                          edge="end"
                        >
                          {showPassword ? <VisibilityOff /> : <Visibility />}
                        </IconButton>
                      </InputAdornment>
                    ),
                  }}
                />
                {capsLock && (
                  <Typography variant="caption" sx={{ display: 'block', mb: 2, color: 'warning.main' }}>
                Caps Lock is on — your password will not match.
                  </Typography>
                )}
                {/* The sign-in action is the primary action, so it takes the
                    Sylver green (dark text — see the contrast note in
                    theme.js). */}
                <Button
                  fullWidth
                  variant="contained"
                  color="primary"
                  onClick={handleSubmit}
                  disabled={loading || lockoutLeft > 0}
                  size="large"
                  sx={{ mt: 2, fontWeight: 700 }}
                >
                  {loading
                    ? 'Signing in…'
                    : lockoutLeft > 0
                      ? `Locked — try again in ${lockoutLeft}s`
                      : 'Login'}
                </Button>
              </>
            )}
          </Box>
        </Paper>
      </Box>
      <Snackbar
        open={snackbar.open}
        autoHideDuration={3000}
        onClose={() => setSnackbar({ ...snackbar, open: false })}
        message={snackbar.message}
      />
    </>
  );
}
