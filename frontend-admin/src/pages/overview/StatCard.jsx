import { Box, Paper, Tooltip, Typography } from '@mui/material';
import { MONEY_MASK } from '../../components/Money';
import { colors } from '../../theme';

// Reusable stat card. Presentational only: panel + flags in, click out.
// It is a plain paper surface (border + one accent edge) rather than a
// translucent glass tile, so the KPI row reads crisply on a projector and
// numbers keep full contrast instead of sitting on a translucent wash.
export default function StatCard({ panel, loading, onClick, masked = false, maskLabel = 'Executive Access Only' }) {
  // `masked` renders the placeholder for roles without financial or executive
  // visibility.
  const display = masked ? MONEY_MASK : panel.value;
  const interactive = !masked;
  return (
    <Tooltip title={masked ? `Restricted: ${maskLabel}` : 'Click to view detailed item list'} arrow placement="top">
      <Paper
        elevation={0}
        onClick={() => interactive && onClick(panel)}
        onKeyDown={(e) => {
          if (interactive && (e.key === 'Enter' || e.key === ' ')) {
            e.preventDefault();
            onClick(panel);
          }
        }}
        tabIndex={masked ? -1 : 0}
        role="button"
        aria-label={`${panel.label}: ${loading ? 'loading' : display}.`}
        sx={{
          p: 2.5,
          height: '100%',
          display: 'flex',
          flexDirection: 'column',
          backgroundColor: masked ? colors.surfaceAlt : colors.surface,
          borderRadius: 3,
          border: `1px solid ${colors.border}`,
          borderLeft: `4px solid ${masked ? colors.textSecondary : panel.color}`,
          cursor: masked ? 'default' : 'pointer',
          transition: 'border-color 0.15s ease, box-shadow 0.15s ease',
          '&:hover': masked ? undefined : { boxShadow: '0 2px 10px rgba(38, 51, 38, 0.08)' },
          '&:focus-visible': {
            outline: `2px solid ${colors.brandPrimaryDark}`,
            outlineOffset: '2px',
          },
        }}
      >
        <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 1 }}>
          <Typography
            variant="subtitle2"
            color="text.secondary"
            sx={{ textTransform: 'uppercase', letterSpacing: 0.6, mb: 0.5, fontSize: '0.7rem', fontWeight: 600 }}
          >
            {panel.label}
          </Typography>
          <Box sx={{ color: 'text.secondary', opacity: 0.55 }} aria-hidden="true">{panel.icon}</Box>
        </Box>
        <Typography variant="h5" color={masked ? 'text.secondary' : 'text.primary'} sx={{ fontWeight: 700, mt: 'auto' }}>
          {loading ? '…' : masked ? (
            <Box component="span" sx={{ letterSpacing: '0.15em', opacity: 0.65 }}>{panel.prefix ? `${panel.prefix} ***,***` : '***'}</Box>
          ) : (
            <>
              {panel.prefix || ''}
              {Number(panel.numericValue ?? 0).toLocaleString()}
              {panel.suffix || ''}
            </>
          )}
        </Typography>
        <Typography variant="caption" color={masked ? 'text.secondary' : 'primary'} sx={{ display: 'inline-block', mt: 0.5, fontWeight: 500, opacity: 0.85 }}>
          {masked ? maskLabel || 'Restricted' : 'Click to inspect →'}
        </Typography>
      </Paper>
    </Tooltip>
  );
}
