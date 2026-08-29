// Stand-in for the real backend coreApi (App_backend/src/core/services/moduleLoader.js
// in a real mff-core checkout), used ONLY by dev/server.js so this module's backend
// code can be run and hit with zero mff-core checkout present on disk. Shape must
// match the real coreApi exactly - see docs/MFF-Core_module-core-api.md.
//
// Anything that joins against real core data (e.g. a real setup_users row) can
// only be smoke-tested against hand-seeded fixture rows in the throwaway
// <id>_dev database this points at, never real integration behavior - see
// docs/MFF-Module_ABCFold_dev-setup.md. git clone this module into a real local mff-core
// checkout's App_frontend/src/core/<id>/ (see docs/MFF-Core_module-database-provisioning.md) when you need that.
require('dotenv').config({ path: require('path').join(__dirname, '.env.dev') });
const mariadb = require('mariadb');

// Always "logged in" as a fixed dev persona. Override roles per-request via a
// header for permission testing: curl -H "x-mock-roles: developer,administrator" ...
function authenticateToken(req, res, next) {
  const rolesHeader = req.headers['x-mock-roles'];
  req.user = {
    id: 1,
    username: 'devuser',
    roles: rolesHeader ? rolesHeader.split(',').map(r => r.trim()) : ['developer']
  };
  next();
}
const authenticateTokenFromHeaderOrQuery = authenticateToken;

// Fixture data only - real core sources these from setup_roles/setup_users.
// Kept in sync with DEV_USER_DATA's roles in dev/src/mockCoreApi.frontend.js
// by hand, same as every other piece of hand-seeded fixture data in this
// harness (see docs/MFF-Module_ABCFold_dev-setup.md's "Honest limitation" section).
const DEV_ROLES = ['user', 'developer', 'administrator', 'facility_manager', 'facility_staff'];
const DEV_USERS = [
  { id: 1, username: 'devuser', email: 'devuser@example.test', first_name: 'Dev', last_name: 'User', status: 'active', roles: ['developer'] }
];
async function listRoles() { return DEV_ROLES; }
async function listUsers() { return DEV_USERS; }

// coreApi.callModule() - always "not installed" in this harness, since no
// Slurm module (or any other module) exists here to actually call. This
// matches today's real state honestly (no Slurm module exists anywhere
// yet) rather than faking a working one - and matches real core's own
// never-throws contract: { ok: false, ... }, never an exception.
async function callModule(token, moduleId, method, path, opts) {
  return { ok: false, status: 404, data: null, error: `Module '${moduleId}' not installed` };
}

// coreApi.getUserWorkspacePath() - fixture only, active:true with a fixed
// fake path, so this harness can exercise the "workspace resolves fine,
// submission then fails because no Slurm module exists" path distinctly
// from an inactive-workspace failure (which real core would surface the
// same way regardless of reason - nothing here to fixture per-reason).
async function getUserWorkspacePath(user) {
  return { active: true, path: `/mock/workspace/${user.id}`, reason: null };
}

// Vendored copy of core's real checkRole logic (pure function, no DB/JWT
// dependency) - intentionally duplicated, not "fixed once at the source",
// because this file only ever runs in the throwaway dev harness. The actual
// deployed module always uses core's real checkRole via coreApi, required
// fresh at install time - no drift risk in what ships, only in what this
// harness tests. Diff against mff-core's App_backend/src/core/middleware/auth.js
// occasionally if permission-related bugs show up only in production.
function checkRole(allowedRoles) {
  return (req, res, next) => {
    const roles = (req.user && req.user.roles) || [];
    const ok = roles.includes('developer') || roles.some(r => allowedRoles.includes(r));
    if (!ok) return res.status(403).json({ error: 'Insufficient permissions' });
    next();
  };
}

// Same pool options as core's real pool (config/database.js) - fidelity matters
// here, bigIntAsNumber/insertIdAsNumber changes what values look like in code.
const pool = mariadb.createPool({
  host: process.env.DB_HOST || '127.0.0.1',
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'abcfold_dev',
  connectionLimit: 5,
  bigIntAsNumber: true,
  insertIdAsNumber: true
});

module.exports = {
  authenticateToken,
  authenticateTokenFromHeaderOrQuery,
  checkRole,
  listRoles,
  listUsers,
  getUserWorkspacePath,
  callModule,
  pool,
  apiBasePath: '/api',
  config: {
    apiBasePath: '/api',
    appName: 'Module Dev Harness',
    bannerTitle: 'Module Dev Harness',
    superuserRole: 'developer',
    nodeEnv: 'development'
  }
};
