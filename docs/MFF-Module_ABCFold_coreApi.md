# coreApi

`coreApi` is the entire surface area this module has onto MFF-core. A module's `backend/index.js` and `frontend/index.js` each export a `register(coreApi)` function — mff-core's auto-loader calls it once at startup and hands in the object described below. A module never imports anything from an mff-core checkout directly (blocked outright by this repo's `.eslintrc.json`); if something you need isn't here, that's a gap to raise, not a reason to reach into a sibling checkout's files.

## Backend `coreApi`

Passed to `register(coreApi)` in `backend/index.js`.

```js
{
  authenticateToken,                  // Express middleware - requires a valid Bearer token, sets req.user = {id, username, roles}
  authenticateTokenFromHeaderOrQuery, // same, also accepts ?token= (only for <img>/<a> style requests that can't send a header)
  checkRole,                          // checkRole(['administrator', ...]) -> Express middleware, run AFTER authenticateToken
  listRoles,                          // () -> Promise<string[]> - every role name, from setup_roles
  listUsers,                          // () -> Promise<Array<{id, username, email, first_name, last_name, status, roles: string[]}>> - full list, no pagination
  pool,                               // the real mariadb pool - same object core's own routes use (bigIntAsNumber/insertIdAsNumber already set)
  apiBasePath,                        // e.g. '/api' - convenience, matches config.apiBasePath below
  config: {
    apiBasePath,
    appName,
    bannerTitle,
    superuserRole,                    // the role name that bypasses checkRole (see checkRole below) - empty string if disabled
    nodeEnv
  }
}
```

Deliberately **not** included: `jwtAccessSecret`, `jwtRefreshSecret`, or any other secret. A module authenticates users only via `authenticateToken`/`checkRole` — it never has a legitimate reason to verify or issue a token itself, so those never get handed out.

`register()` must return:

```js
{ router, moduleId, label, version }
```

`moduleId` must exactly match `module.manifest.json`'s `id` — the loader throws if it doesn't. `router` is a plain Express router; it gets mounted at `${apiBasePath}${manifest.mountPath}`.

### Database: `coreApi.pool` vs this module's own pool

`coreApi.pool` (above) still passes through unchanged, for any genuine cross-cutting need a module might have. But by default, a module's own routes should use its **own dedicated pool** instead: mff-core provisions a dedicated MariaDB database + user for every installed module at Install/Update time (see mff-core's `docs/module-database-provisioning.md`), writing `MODULE_DB_HOST`/`MODULE_DB_USER`/`MODULE_DB_PASSWORD`/`MODULE_DB_NAME` to a `.env` at this module's install root. `backend/config/database.js` reads that file (via `dotenv.parse`, never `dotenv.config` — see the comment in that file for why) and builds a pool from it.

`backend/index.js` shadows `coreApi.pool` with that dedicated pool before handing off to route files, so route files never need to know the difference:

```js
const manifest = require('../module.manifest.json');
const modulePool = require('./config/database');
const buildRouter = require('./routes/exampleRoutes');

module.exports = function register(coreApi) {
  const moduleApi = { ...coreApi, pool: modulePool };
  return {
    router: buildRouter(moduleApi),
    moduleId: manifest.id,
    label: manifest.label,
    version: manifest.version
  };
};
```

## Frontend `coreApi`

Passed to `register(coreApi)` in `frontend/index.js`.

```js
{
  api, apiGet, apiPost, apiPut, apiDelete,  // the shared axios instance + verb helpers (auth header, token refresh already wired in)
  buildFileUrl, buildPublicAssetUrl,        // URL builders for private/public uploaded files
  useAuth,                                  // hook - call as coreApi.useAuth() from within your OWN component, not here
  useRoles,                                 // hook - call as coreApi.useRoles(userData) from within your OWN component
  getAllRoles,                              // () -> Promise<string[]>
  getAllUsers,                              // ({page, limit, sortBy, sortDir, search}) -> Promise<{success, items, total, page, pages, limit}> - thin pass-through to GET /users, admin-only (same gate as core's own admin UI - a non-admin caller gets the same 403 core's own admin page would get)
  registerDashboardTab,                     // (moduleId, {key, label, component}) - embeds as a Dashboard tab
  registerMenuPage                          // (moduleId, {key, label, path, component}) - own standalone page + sidebar entry
}
```

**`useAuth`/`useRoles` are hooks, not pre-resolved values.** They can't be called inside `register()` itself (no component context exists yet at that point) — a component receiving `coreApi` as a prop calls `coreApi.useAuth()` / `coreApi.useRoles(userData)` itself, during its own render, same as calling any other hook. See `frontend/components/ExampleTab.js` for the pattern. (`getAllRoles`/`getAllUsers` are plain async functions, not hooks — callable anywhere, including outside component render.)

**`registerDashboardTab` and `registerMenuPage` are independent calls — a module may use either or both, not exclusive:**
- `registerDashboardTab` — embeds as an extra tab inside the existing Dashboard tab bar. Good for something small/contextual.
- `registerMenuPage` — gets its own standalone page, reached via a button in the left-hand sidebar and its own route. Good for a module with enough of its own UI to deserve a full page.

Both can point at the same component, or different ones, depending on whether the module wants one piece of UI reachable two ways or two distinct pieces of UI. `coreApi` currently has no way to specify placement/order within the Dashboard tab bar (e.g. "after the File Upload tab") — `registerDashboardTab`'s options are just `{key, label, component}`. Requesting a specific position is a coreApi/core-level feature, not something a module can do from its own `register()`.

## The one hard constraint neither side of coreApi can remove

MFF-core's frontend is an unmodified Create React App build (no module federation, no dynamic `import()`). Whatever component you register **must be physically present under `App_frontend/src`** when `npm run build` runs to end up in the compiled bundle at all — there's no way to load a module's UI at runtime that wasn't bundled in at build time. That's exactly why this module's one and only installed location is `App_frontend/src/core/<id>/` — a real `git clone` there, not a symlink from elsewhere (see `docs/MFF-Module_ABCFold_install.md`) — and exactly why frontend "isolation" during development means *your own harness*, not an ambient shared build with core.

## Missing: Slurm job-submission hand-off

This module (ABCFold) generates sbatch scripts but has no way to actually submit them — that requires handing the script off to a separate Slurm module that knows how to talk to the scheduler, since modules never import each other or shell out on each other's behalf (all cross-module communication goes through core). That hand-off mechanism doesn't exist in `coreApi` yet (no `coreApi.slurm.*`, no shared job-queue table) — until it does, this module only ever produces job *drafts* (see `backend/routes/abcfoldRoutes.js`), never submits them. This is a coreApi/core-level feature to request, not something fixable from inside this module's own `register()`.

(Module-dependency *declaration* — this module requiring the Slurm module to be installed — is a separate concern, already solved: `module.manifest.json`'s `requires` field is enforced by mff-core at Install/Update time, see `docs/MFF-Module_ABCFold_module-manifest.md`. What's still missing here is purely the runtime hand-off for actually submitting a job, not the install-time dependency check.)

## Missing: Slurm resource-profile lookup (coreApi.slurm.*)

This module is single-GPU, single-node by its own fixed nature — that's a `NODES`/`NTASKS` constant in `backend/services/sbatchTemplateBuilder.js`, never requested from anywhere, never user-configurable. But the cluster-specific values needed to actually schedule that single-GPU job — which partition has GPUs, this cluster's own `--gres` syntax (`gpu:1` vs `gpu:a100:1` vs something else entirely), a sane CPU-per-task ratio for that partition, and reasonable memory/walltime limits — are Slurm-installation facts this module has no business knowing. It used to make the user hand-type all of these into a per-user Setup-tab row, which wrongly required every user to already know their own cluster's Slurm configuration — exactly the kind of internal knowledge this module shouldn't need.

Proposed: a single async method on a future `coreApi.slurm` namespace (populated by core once a Slurm module is installed — same category of ask as the submission hand-off above), requested by requirement, not by assuming anything about how the Slurm module works internally:

```js
// coreApi.slurm.getResourceProfile(requirements) -> Promise<ResourceProfile | null>
//
// requirements: { gpuCount: number }   // this module always passes { gpuCount: 1 }
//
// ResourceProfile: {
//   partition: string,    // e.g. 'gpu' - Slurm module's own partition-selection policy
//   gres: string,         // full --gres value in this cluster's own syntax, e.g. 'gpu:1' or 'gpu:a100:1'
//   cpusPerTask: number,  // sensible CPU:GPU ratio for that partition, Slurm module's own policy
//   mem: string,          // e.g. '64G'
//   time: string          // e.g. '24:00:00' - default/max walltime the Slurm module is willing to grant
// }
//
// Resolves to null (never throws) when no matching profile exists - "no Slurm module
// installed" and "installed but can't fulfil this" are the same "not available yet"
// case to this module, so it never has to distinguish them.
```

This module would call it fresh at job-creation time, never cache the result in its own `abcfold_settings` table, so a Slurm-module policy change is reflected immediately. Whether this lookup, the submission hand-off above, and an eventual status write-back end up as one broader "submit a described job, get a handle back" primitive or three separate methods is an open design question for whoever builds `coreApi.slurm` — this module states what it needs, not how `coreApi.slurm` should be shaped end to end.

## Missing: authenticated user email (req.user.email)

This module derives sbatch's `--mail-user` from the requesting user's own core account email, never a manually-typed address. Per this file's documented shape above, `authenticateToken` only sets `req.user = {id, username, roles}` — no email. (`req.user.username` already covers `--account` — the Slurm account to bill/attribute the job to is simply "the core app login user" — that's already solved today with no new coreApi feature needed; this section is about email only.)

Proposed fix: extend `req.user`'s documented and actual shape to `{id, username, roles, email}`. Whatever lookup `authenticateToken` already performs to produce `id`/`username`/`roles` presumably has `email` sitting right next to those on the same account record — the same class of stable, non-secret per-account data, and keeping it on the same object keeps every module's access pattern uniform (`req.user.email`, same as `req.user.username`) rather than requiring a second async lookup that every module needing email would have to remember to call and separately handle failure for.

Until this lands, `backend/services/sbatchTemplateBuilder.js` treats `req.user.email` as `undefined` and omits `--mail-user` (and `--mail-type`, meaningless without a mail-user) from the generated script rather than emitting a broken/empty directive. Note this file doesn't document a return shape for frontend `useAuth()` at all today (only the local dev mock happens to include `userData.user.email`, which isn't authoritative) — that's a separate, pre-existing gap, not addressed here, since nothing in this module's frontend needs email (it's derived server-side only, inside `POST /jobs`).

## Role and user listing (`listRoles`/`listUsers`/`getAllRoles`/`getAllUsers`)

This module's Page Access tab needed the authoritative list of role names core knows about, to render as columns in a grant matrix — `req.user.roles` only ever gives one user's own roles, not the full set, and nothing else in this file's earlier contract exposed it either. Resolved: `coreApi.listRoles()`/`coreApi.getAllRoles()` (backend/frontend respectively, see the contract blocks above) now provide it directly from core's own `setup_roles`. `backend/routes/pageAccessRoutes.js` calls `coreApi.listRoles()` on every `GET`/`PUT /page-access` — never cached, never derived from anything else, so a role added or removed in core is reflected immediately with no code change here.

`listUsers`/`getAllUsers` (full user records, `getAllUsers` admin-gated same as core's own admin UI) aren't used by this module today, but are documented here since they arrived as part of the same coreApi addition.
