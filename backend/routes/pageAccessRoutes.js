// Which roles can see which of this module's tabs - staff (canManageUsers,
// checked frontend-side via coreApi.useRoles) always see every tab
// regardless of what's configured here; this only ever adds visibility for
// non-staff roles. Everything this module needs from core comes through
// coreApi - see docs/MFF-Core_module-core-api.md for the full contract.
const express = require('express');

const KNOWN_PAGES = [
  { key: 'setup', label: 'Setup' },
  { key: 'run', label: 'Run' },
  { key: 'results', label: 'Results' }
];

module.exports = function buildRouter(coreApi) {
  const router = express.Router();

  // GET /api/abcfold/page-access - any authenticated user (the frontend
  // uses this to decide which tabs to even show). `roles` comes straight
  // from coreApi.listRoles() - the real, authoritative role list core
  // exposes (see docs/MFF-Core_module-core-api.md's coreApi contract) - never invented or
  // derived from req.user.roles.
  router.get('/page-access', coreApi.authenticateToken, async (req, res) => {
    const conn = await coreApi.pool.getConnection();
    try {
      const roles = await coreApi.listRoles();
      const rows = await conn.query('SELECT page_key, role FROM abcfold_page_access');
      const access = {};
      for (const page of KNOWN_PAGES) access[page.key] = [];
      for (const row of rows) {
        if (!access[row.page_key]) access[row.page_key] = [];
        access[row.page_key].push(row.role);
      }
      // Which tabs the *caller* may see, matched here rather than in the
      // browser, where useRoles()'s role list has no documented shape. The
      // caller's roles come from req.user.roles (docs/MFF-Core_module-core-api.md);
      // if that isn't a non-empty list of role-name strings on this
      // deployment, fall back to the caller's own entry in coreApi.listUsers()
      // (documented as roles: string[], and already how this module finds the
      // caller's email). yourRoles/rolesSource are echoed back so the UI can say
      // what it actually saw when nothing matches.
      const isNames = v => Array.isArray(v) && v.length > 0 && v.every(r => typeof r === 'string');
      let yourRoles = [];
      let rolesSource = 'none';
      if (isNames(req.user.roles)) {
        yourRoles = req.user.roles;
        rolesSource = 'request';
      } else {
        const me = (await coreApi.listUsers()).find(u => u.id === req.user.id);
        if (me && isNames(me.roles)) {
          yourRoles = me.roles;
          rolesSource = 'listUsers';
        }
      }
      const myTabs = KNOWN_PAGES
        .filter(page => access[page.key].some(role => yourRoles.includes(role)))
        .map(page => page.key);
      res.json({ pages: KNOWN_PAGES, roles, access, myTabs, yourRoles, rolesSource });
    } catch (err) {
      res.status(500).json({ error: 'Failed to fetch page access', message: err.message });
    } finally {
      conn.release();
    }
  });

  // PUT /api/abcfold/page-access - staff-only, replaces the whole table.
  // Requested roles are checked against coreApi.listRoles() - only real,
  // currently-valid role names ever get stored.
  router.put('/page-access', coreApi.authenticateToken, coreApi.checkRole(['developer', 'administrator']), async (req, res) => {
    const { access } = req.body;
    if (!access || typeof access !== 'object') return res.status(400).json({ error: 'access object is required' });

    const conn = await coreApi.pool.getConnection();
    try {
      const validRoles = await coreApi.listRoles();
      await conn.beginTransaction();
      await conn.query('DELETE FROM abcfold_page_access');
      for (const page of KNOWN_PAGES) {
        const requestedRoles = Array.isArray(access[page.key]) ? access[page.key] : [];
        for (const role of requestedRoles) {
          if (!validRoles.includes(role)) continue;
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
