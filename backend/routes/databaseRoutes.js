// The genetic databases panel. The AlphaPulldown module owns the databases and
// their updater; these routes only pass the caller's request on to it, as that
// caller. ABCFold cannot list it in "requires" (it requires ABCFold), so the
// manifest names it in "optionalCalls" for the page "databases": from core
// v0.1.316, holding that page is enough. On an older core the user also needs
// their own access to AlphaPulldown.
const express = require('express');

const TARGET = 'alphapulldown';
const DATABASE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const JOB_ID = /^[0-9]{1,12}$/;

const NOT_RUNNING = 'The genetic databases are managed by the AlphaPulldown module, which did not answer. It must be installed and running.';
const NO_ACCESS = 'Not available: this needs a current version of the AlphaPulldown module and of core.';
const NOT_INSTALLED = 'The genetic databases are managed by the AlphaPulldown module, which is not installed or not active.';

function buildDatabaseRouter(coreApi) {
  const router = express.Router();
  const guard = [coreApi.authenticateToken, coreApi.requirePage('databases')];

  // Passes one request on; `id` (when the path has one) must look like one.
  const forward = (method, pathFor, pattern) => async (req, res) => {
    const { id } = req.params;
    if (pattern && !pattern.test(id)) return res.status(400).json({ error: 'Not a valid id.' });
    try {
      const result = await coreApi.callModule(req.headers.authorization, TARGET, method, pathFor(id), { timeoutMs: 30000 });
      if (result.ok) return res.status(result.status).json(result.data);
      if (result.notInstalled) return res.status(503).json({ error: NOT_INSTALLED });
      if (!result.status) return res.status(503).json({ error: NOT_RUNNING });
      const said = result.data && typeof result.data.error === 'string' ? result.data.error : null;
      return res.status(result.status).json({ error: said || (result.status === 404 ? NO_ACCESS : result.error) });
    } catch (err) {
      console.error('[abcfold] genetic databases request failed:', err.message);
      return res.status(500).json({ error: 'The request could not be passed on.' });
    }
  };

  router.get('/genetic-databases', guard, forward('GET', () => '/genetic-databases'));
  router.post('/genetic-databases/:id/update', guard, forward('POST', id => `/genetic-databases/${id}/update`, DATABASE_ID));
  router.post('/genetic-databases/:id/check', guard, forward('POST', id => `/genetic-databases/${id}/check`, DATABASE_ID));
  router.get('/genetic-database-jobs', guard, forward('GET', () => '/genetic-database-jobs'));
  router.get('/genetic-database-jobs/:id/log', guard, forward('GET', id => `/genetic-database-jobs/${id}/log`, JOB_ID));
  router.post('/genetic-database-jobs/:id/stop', guard, forward('POST', id => `/genetic-database-jobs/${id}/stop`, JOB_ID));
  router.post('/genetic-database-jobs/:id/resume', guard, forward('POST', id => `/genetic-database-jobs/${id}/resume`, JOB_ID));

  return router;
}

module.exports = buildDatabaseRouter;
