// Module entry point. mff-core's auto-loader (App_backend/src/core/services/moduleLoader.js)
// requires this file and calls register(coreApi) once at startup - see
// docs/MFF-Core_module-core-api.md for the full coreApi contract. This file
// is the ONLY place this module talks to core.
const express = require('express');
const manifest = require('../module.manifest.json');
const createPool = require('./config/database');
const buildAbcfoldRouter = require('./routes/abcfoldRoutes');
const { createQueueTicker } = require('./services/queueTicker');

module.exports = function register(coreApi) {
  // createPool needs coreApi.getModuleConfig(), which is only bound to this
  // module's own id once register() is actually called - can't build the
  // pool at require() time like before (see config/database.js).
  const moduleApi = { ...coreApi, pool: createPool(coreApi) };
  const router = express.Router();
  router.use(buildAbcfoldRouter(moduleApi));
  // Moves every user's job queue on by itself - no browser needed (see
  // services/queueTicker.js; needs "actsAsUsers" in the manifest).
  createQueueTicker(moduleApi).start();
  return {
    router,
    moduleId: manifest.id,
    label: manifest.label,
    version: manifest.version
  };
};
