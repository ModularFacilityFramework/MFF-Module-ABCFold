// Which roles can see which of this module's tabs - staff (canManageUsers,
// checked frontend-side via coreApi.useRoles) always see every tab
// regardless of what's configured here; this only ever adds visibility for
// non-staff roles. Everything this module needs from core comes through
// coreApi - see docs/coreApi.md for the full contract.
const express = require('express');

// No existing coreApi.checkRole([...]) call anywhere else in this module to
// match (abcfoldRoutes.js has none) - this is this module's own reasonable
// default role set, not copied from an established precedent.
const KNOWN_ROLES = ['user', 'developer', 'administrator'];
const KNOWN_PAGES = [
  { key: 'setup', label: 'Setup' },
  { key: 'run', label: 'Run' },
  { key: 'results', label: 'Results' }
];

module.exports = function buildRouter(coreApi) {
  const router = express.Router();

  // GET /api/abcfold/page-access - any authenticated user (the frontend
  // uses this to decide which tabs to even show)
  router.get('/page-access', coreApi.authenticateToken, async (req, res) => {
    const conn = await coreApi.pool.getConnection();
    try {
      const rows = await conn.query('SELECT page_key, role FROM abcfold_page_access');
      const access = {};
      for (const page of KNOWN_PAGES) access[page.key] = [];
      for (const row of rows) {
        if (!access[row.page_key]) access[row.page_key] = [];
        access[row.page_key].push(row.role);
      }
      res.json({ pages: KNOWN_PAGES, roles: KNOWN_ROLES, access });
    } catch (err) {
      res.status(500).json({ error: 'Failed to fetch page access', message: err.message });
    } finally {
      conn.release();
    }
  });

  // PUT /api/abcfold/page-access - staff-only, replaces the whole table
  router.put('/page-access', coreApi.authenticateToken, coreApi.checkRole(['developer', 'administrator']), async (req, res) => {
    const { access } = req.body;
    if (!access || typeof access !== 'object') return res.status(400).json({ error: 'access object is required' });

    const conn = await coreApi.pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query('DELETE FROM abcfold_page_access');
      for (const page of KNOWN_PAGES) {
        const requestedRoles = Array.isArray(access[page.key]) ? access[page.key] : [];
        for (const role of requestedRoles) {
          if (!KNOWN_ROLES.includes(role)) continue;
          await conn.query('INSERT INTO abcfold_page_access (page_key, role) VALUES (?, ?)', [page.key, role]);
        }
      }
      await conn.commit();
      res.json({ success: true });
    } catch (err) {
      await conn.rollback();
      res.status(500).json({ error: 'Failed to update page access', message: err.message });
    } finally {
      conn.release();
    }
  });

  return router;
};
