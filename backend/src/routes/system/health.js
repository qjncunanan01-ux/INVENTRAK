const express = require('express');
const router = express.Router();
const { db } = require('../../db');
const { authenticateToken } = require('../../auth-core');
const { managementOnly } = require('../../middleware');
const settings = require('../../governance/settings');
const { audit } = require('../../audit');

// GET /api/health — liveness AND readiness.
//
// Render's healthCheckPath and the keep-alive workflow point here, so this has
// to separate "the process answers HTTP" from "the process can still use its
// database". It used to return 200 unconditionally, which meant an instance
// whose database handle was closed or unreadable still reported healthy.
router.get('/', (req, res) => {
  const base = { driver: 'sqlite', time: new Date().toISOString() };
  try {
    db.prepare('SELECT 1 AS ok').get();
    res.json({ ok: true, status: 'ok', database: 'ok', ...base });
  } catch (err) {
    // 503, not 500: the service is running, the thing it depends on is not.
    res.status(503).json({
      ok: false,
      status: 'degraded',
      database: 'unreachable',
      error: err.message,
      ...base,
    });
  }
});

// GET /api/health/integrity
router.get('/integrity', authenticateToken, managementOnly, (req, res) => {
  const errors = [];

  const dups = db.prepare('SELECT product_id, location_id, COUNT(*) as c FROM stock GROUP BY product_id, location_id HAVING c > 1').all();
  dups.forEach((d) => errors.push(`duplicate stock row: product ${d.product_id}, location ${d.location_id} (x${d.c})`));

  db.prepare('SELECT product_id, location_id, quantity FROM stock WHERE quantity < 0').all().forEach((r) =>
    errors.push(`negative stock: product ${r.product_id}, location ${r.location_id} = ${r.quantity}`));

  const lots = db.prepare('SELECT product_id, location_id, SUM(qty) as s FROM stock_lots GROUP BY product_id, location_id').all();
  lots.forEach((l) => {
    const st = db.prepare('SELECT quantity FROM stock WHERE product_id = ? AND location_id = ?').get(l.product_id, l.location_id);
    if (!st) errors.push(`FIFO lots exist for product ${l.product_id}, location ${l.location_id} with no stock row`);
    else if (Math.abs(st.quantity - l.s) > 1e-6) errors.push(`FIFO lots (${l.s}) != stock (${st.quantity}) for product ${l.product_id}, location ${l.location_id}`);
  });

  db.prepare('SELECT DISTINCT product_id FROM stock_movements').all().forEach((m) => {
    const p = db.prepare('SELECT id, status FROM products WHERE id = ?').get(m.product_id);
    if (!p || p.status !== 'active') errors.push(`movement references inactive/missing product ${m.product_id}`);
  });

  res.json({ ok: errors.length === 0, errors, checkedAt: new Date().toISOString() });
});

// GET /api/cache/stats lives in routes/cache.js (its own mount) so the path
// matches the OpenAPI spec, the npm-free fallback, and the generated clients.

module.exports = router;
