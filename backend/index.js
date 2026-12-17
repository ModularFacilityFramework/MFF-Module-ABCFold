// Module entry point. mff-core's auto-loader (App_backend/src/core/services/moduleLoader.js)
// requires this file and calls register(coreApi) once at startup - see
// docs/MFF-Core_module-core-api.md for the full coreApi contract. This file
// is the ONLY place this module talks to core.
const express = require('express');
const manifest = require('../module.manifest.json');
const createPool = require('./config/database');
const buildAbcfoldRouter = require('./routes/abcfoldRoutes');
const buildDatabaseRouter = require('./routes/databaseRoutes');
const { createQueueTicker } = require('./services/queueTicker');
const { ensureSchema } = require('./services/ensureSchema');
const { dailyReport } = require('./services/dailyReport');

module.exports = function register(coreApi) {
  // createPool needs coreApi.getModuleConfig(), which is only bound to this
  // module's own id once register() is actually called - can't build the
  // pool at require() time like before (see config/database.js).
  const moduleApi = { ...coreApi, pool: createPool(coreApi) };
  const router = express.Router();
  // Adds any column schema.sql has and the live table lacks (see
  // services/ensureSchema.js) before the first request is served or the first
  // queue tick runs - a missing column otherwise breaks every query using it.
  const schemaReady = ensureSchema(moduleApi.pool);
  router.use((req, res, next) => { schemaReady.then(() => next(), () => next()); });
  router.use(buildAbcfoldRouter(moduleApi));
  router.use(buildDatabaseRouter(moduleApi));
  // Moves every user's job queue on by itself - no browser needed (see
  // services/queueTicker.js; needs "actsAsUsers" in the manifest).
  schemaReady.then(() => createQueueTicker(moduleApi).start());
  // ABCFold's part of the daily report (core >= v0.1.379; older cores have none).
  if (typeof coreApi.registerDailyReport === 'function') {
    coreApi.registerDailyReport(async period => {
      await schemaReady;
      return dailyReport(moduleApi, period);
    }, { area: 'prediction' });
  }
  return {
    router,
    moduleId: manifest.id,
    label: manifest.label,
    version: manifest.version
  };
};
