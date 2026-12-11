import { Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, FormControl, InputLabel, MenuItem, Select, Typography } from '@mui/material';
import { useRef, useState } from 'react';
import QrImage from './QrImage';
import { printElement } from '../printReport';
import { locationQrPayload, productQrPayload } from '../qr';

// One tag on the printable sheet: the QR image plus a human-readable caption so
// a printed page can still be filed or matched by eye.
function Tag({ payload, caption, sub, size, showCaption }) {
  return (
    <Box
      sx={{
        border: '1px solid #cfd8c5',
        borderRadius: 2,
        p: 1.5,
        textAlign: 'center',
        breakInside: 'avoid',
        pageBreakInside: 'avoid',
      }}
    >
      {/* Local QR generation — the payload never leaves this machine. */}
      <QrImage payload={payload} size={size} sx={{ margin: '0 auto' }} />
      {showCaption ? (
        <>
          <Typography variant="subtitle2" sx={{ mt: 1, fontWeight: 800, lineHeight: 1.2 }}>
            {caption}
          </Typography>
          <Typography variant="caption" color="text.secondary" sx={{ display: 'block', wordBreak: 'break-all' }}>
            {sub}
          </Typography>
        </>
      ) : null}
    </Box>
  );
}

const LABEL_SIZES = {
  small: { qr: 96, min: 130, label: 'Small (96 px)' },
  medium: { qr: 140, min: 170, label: 'Medium (140 px)' },
  large: { qr: 190, min: 220, label: 'Large (190 px)' },
};

/**
 * Batch-print sheet for the Showroom / Stockroom tags. Renders every location
 * tag and (optionally) product tags in one print-friendly page — the operator
 * uses the browser's Print → Save as PDF. `@media print` rules in index.css
 * hide the rest of the app so only the sheet lands on paper.
 *
 * Label management: the operator picks a label size and whether the caption is
 * printed. Both choices change the printable sheet only; the QR payload stays
 * exactly the same, so a smaller label never changes what the scanner reads.
 */
export default function QrTagSheet({ open, onClose, locations = [], products = [], includeProducts = true }) {
  const hasTags = locations.length > 0 || (includeProducts && products.length > 0);
  const printRef = useRef(null);
  const [size, setSize] = useState('medium');
  const [showCaption, setShowCaption] = useState(true);
  const label = LABEL_SIZES[size] || LABEL_SIZES.medium;

  return (
    <Dialog open={open} onClose={onClose} maxWidth="lg" fullWidth>
      <DialogTitle>
        Printable QR tag sheet
        <Typography variant="body2" color="text.secondary">
          {locations.length} location tag(s)
          {includeProducts ? ` · ${products.length} product tag(s)` : ''}
          {' — '}print or save as PDF, then cut and attach.
        </Typography>
      </DialogTitle>
      <DialogContent dividers>
        <Box sx={{ display: 'flex', gap: 2, alignItems: 'center', flexWrap: 'wrap', mb: 2 }}>
          <FormControl size="small" sx={{ minWidth: 160 }}>
            <InputLabel id="qr-label-size">Label size</InputLabel>
            <Select
              labelId="qr-label-size"
              label="Label size"
              value={size}
              onChange={(event) => setSize(event.target.value)}
            >
              {Object.entries(LABEL_SIZES).map(([key, value]) => (
                <MenuItem key={key} value={key}>{value.label}</MenuItem>
              ))}
            </Select>
          </FormControl>
          <FormControl size="small" sx={{ minWidth: 160 }}>
            <InputLabel id="qr-label-caption">Caption</InputLabel>
            <Select
              labelId="qr-label-caption"
              label="Caption"
              value={showCaption ? 'show' : 'hide'}
              onChange={(event) => setShowCaption(event.target.value === 'show')}
            >
              <MenuItem value="show">Show product/location name</MenuItem>
              <MenuItem value="hide">QR code only</MenuItem>
            </Select>
          </FormControl>
        </Box>
        {!hasTags ? (
          <Typography color="text.secondary">Nothing to print yet.</Typography>
        ) : (
          <Box
            id="qr-tag-sheet"
            ref={printRef}
            sx={{
              display: 'grid',
              gridTemplateColumns: `repeat(auto-fill, minmax(${label.min}px, 1fr))`,
              gap: 2,
            }}
          >
            {locations.map((loc) => (
              <Tag
                key={`loc-${loc.id}`}
                payload={locationQrPayload(loc)}
                caption={loc.name}
                sub={locationQrPayload(loc)}
                size={label.qr}
                showCaption={showCaption}
              />
            ))}
            {includeProducts
              ? products.map((product) => (
                <Tag
                  key={`prod-${product.id}`}
                  payload={productQrPayload(product)}
                  caption={product.name}
                  sub={productQrPayload(product)}
                  size={label.qr}
                  showCaption={showCaption}
                />
              ))
              : null}
          </Box>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Close</Button>
        <Button variant="contained" color="secondary" onClick={() => printElement(printRef.current)} disabled={!hasTags}>
          Print sheet
        </Button>
      </DialogActions>
    </Dialog>
  );
}
