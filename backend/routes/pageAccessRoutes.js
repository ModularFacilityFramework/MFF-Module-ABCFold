// Which roles can see which of this module's tabs - staff (canManageUsers,
// checked frontend-side via coreApi.useRoles) always see every tab
// regardless of what's configured here; this only ever adds visibility for
// non-staff roles. Everything this module needs from core comes through
// coreApi - see docs/coreApi.md for the full contract.
const express = require('express');

const KNOWN_PAGES = [
  { key: 'setup', label: 'Setup' },
  { key: 'run', label: 'Run' },
  { key: 'results', label: 'Results' }
];

module.exports = function buildRouter(coreApi) {
  const router = express.Router();

  // GET /api/abcfold/page-access - any authenticated user (the frontend
  // uses this to decide which tabs to even show). `roles` is deliberately
  // always [] - coreApi has no way to list every valid role in the system
  // (see docs/coreApi.md's "Missing: a way to list all valid roles"
  // section), and substituting req.user.roles (the current viewer's own
  // roles) would just be a different way of guessing: it would render as a
  // working grant matrix while actually only ever showing whichever role(s)
  // the person looking at it happens to hold, silently hiding every other
  // real role. Stubbed empty until coreApi.listRoles() (or equivalent)
  // actually exists, not worked around.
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
      res.json({ pages: KNOWN_PAGES, roles: [], access });
    } catch (err) {
      res.status(500).json({ error: 'Failed to fetch page access', message: err.message });
    } finally {
      conn.release();
    }
  });

  // PUT /api/abcfold/page-access - staff-only, replaces the whole table.
  // No role whitelist to validate against - coreApi has no list of valid
  // roles to check against (see above), so any role string is accepted as
  // given (this endpoint is already checkRole-gated to staff).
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
          if (typeof role !== 'string' || !role.trim()) continue;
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
