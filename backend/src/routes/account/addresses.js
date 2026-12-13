const express = require('express');
const router = express.Router();
const { db } = require('../../db');
const { authenticateToken } = require('../../auth-core');
const { audit } = require('../../audit');
const {
  parseAddresses,
  serializeAddresses,
  addAddress,
  updateAddress,
  removeAddress,
} = require('../../account/addresses');

// Saved addresses belong to the signed-in ACCOUNT. Every handler reads the list
// from the caller's own row, so one account can never see or edit another's
// addresses — the id in the URL is only meaningful inside that row.
function readList(userId) {
  const row = db.prepare('SELECT addresses FROM users WHERE id = ?').get(userId);
  return parseAddresses(row && row.addresses);
}

function writeList(userId, list) {
  db.prepare('UPDATE users SET addresses = ? WHERE id = ?').run(serializeAddresses(list), userId);
}

// GET /api/addresses — the caller's saved addresses, default first-flagged.
router.get('/', authenticateToken, (req, res) => {
  res.json({ addresses: readList(req.user.id) });
});

// POST /api/addresses — save one more. The first saved address becomes the
// default; `is_default: true` moves the flag and clears it from the others.
router.post('/', authenticateToken, (req, res) => {
  const result = addAddress(readList(req.user.id), req.body || {});
  if (!result.ok) return res.status(400).json({ error: result.error, details: result.details });
  writeList(req.user.id, result.list);
  audit('account.address_added', { userId: req.user.id, username: req.user.username, addressId: result.address.id });
  res.status(201).json({ address: result.address, addresses: result.list });
});

// PUT /api/addresses/:id — edit one address, or make it the default.
router.put('/:id', authenticateToken, (req, res) => {
  const result = updateAddress(readList(req.user.id), req.params.id, req.body || {});
  if (!result.ok) return res.status(result.status || 400).json({ error: result.error, details: result.details });
  writeList(req.user.id, result.list);
  audit('account.address_updated', { userId: req.user.id, username: req.user.username, addressId: Number(req.params.id) });
  res.json({ address: result.address, addresses: result.list });
});

// DELETE /api/addresses/:id — remove one. If it was the default, the oldest
// remaining address takes over, so checkout always has something to offer.
router.delete('/:id', authenticateToken, (req, res) => {
  const result = removeAddress(readList(req.user.id), req.params.id);
  if (!result.ok) return res.status(result.status || 400).json({ error: result.error });
  writeList(req.user.id, result.list);
  audit('account.address_deleted', { userId: req.user.id, username: req.user.username, addressId: Number(req.params.id) });
  res.json({ ok: true, addresses: result.list });
});

module.exports = router;
