const moduleCall = require('./moduleCall');

// Thin wrapper around coreApi.callModule() for the Slurm module's own
// /external/* routes. There is no coreApi.slurm.* and never will be - core
// stays generic on principle (see docs/MFF-Core_module-core-api.md's
// callModule section); naming and interpreting a specific module's API is
// this module's own job, built on top of that one generic primitive.
//
// Every function here takes the CALLING USER's own token
// (req.headers.authorization, passed straight through - never a service/
// admin identity) and coreApi itself. callModule never throws - "module
// not installed", network errors, and non-2xx responses all come back as
// { ok: false, status, error } uniformly - so none of these wrappers need
// try/catch either, they just check r.ok.

// This used to collapse every failure (module not installed, network
// error, and a 403 "you're not a registered Slurm user" - a real,
// distinct, per-user rejection documented in
// docs/MFF-Module-SLURM_slurm-config.md's "Access gate") into a bare []
// - so the UI could only ever say "not reachable", even when the real
// reason was "this specific person has no Slurm access", which has
// nothing to do with reachability. Now it returns status/error too, so
// callers (abcfoldRoutes.js's getRequestContext) can tell those apart.
//
// No getResourceProfile()/GET /external/resource-profile here anymore -
// that endpoint is admin-configured policy on the Slurm module's side,
// keyed by GPU count, and there's no guarantee any admin ever populates
// it. This module now owns its own resource request outright (partition
// picked from this same gpu-partitions list, gres computed from the
// requested GPU count, cpus/mem/time from this module's own settings -
// see backend/routes/abcfoldRoutes.js and backend/services/sbatchTemplateBuilder.js)
// instead of depending on a policy table that may never exist.
// Turns a failed callModule() result into what this module reports to its own
// users. Three different things can come back and they need different words:
//  - 403: the Slurm module itself refused this person (not a registered
//    Slurm user, see docs/MFF-Module-SLURM_slurm-config.md's "Access gate") -
//    reason 'no_slurm_access', message passed through from Slurm.
//  - 404: core's module access gate answered for Slurm because this person's
//    role/group/user has not been granted the Slurm MODULE (callModule sends
//    the caller's own token through that gate - docs/MFF-Core_module-core-api.md).
//    The routes this module calls on Slurm all exist, so a 404 here means
//    the gate; callModule cannot tell the two apart itself. Reported as a 403
//    with a plain explanation instead of a bare "Not found" (and instead of
//    a 404 that would read as if one of THIS module's own routes was
//    missing) - reason 'no_slurm_module_access'.
//  - anything else (status 0: not installed/active, no token, timeout,
//    network): reason 'unreachable', status and message unchanged.
const NO_MODULE_ACCESS_MESSAGE =
  "Your account hasn't been granted access to the Slurm module, so jobs can't be submitted or checked. Ask an administrator to grant it.";

function describeFailure(r) {
  if (r.status === 404) return { status: 403, error: NO_MODULE_ACCESS_MESSAGE, reason: 'no_slurm_module_access' };
  if (r.status === 403) return { status: 403, error: r.error, reason: 'no_slurm_access' };
  return { status: r.status, error: r.error, reason: 'unreachable' };
}

// Every function below takes `call`, a function (method, path, options) ->
// callModule-style result, bound to ONE person (see moduleCall.js): their own
// request's token, or - from the module's timer - core's callModuleAsUser.
// Slurm sees that same person either way and applies its own per-user gate.
function asCaller(coreApi, token) {
  return moduleCall.asCaller(coreApi, token, 'slurm');
}

function asUser(coreApi, userId) {
  return moduleCall.asUser(coreApi, userId, 'slurm');
}

async function listGpuPartitions(call) {
  const r = await call('GET', '/external/gpu-partitions');
  if (r.ok) return { data: r.data, status: 200, error: null, reason: null };
  const f = describeFailure(r);
  return { data: [], status: f.status, error: f.error, reason: f.reason };
}

// workDir must already exist on disk and already contain a submit.sh
// script plus any input files the job needs, written there by the CALLER
// (this module - see abcfoldRoutes.js's POST /jobs/:id/submit) before this
// is ever called. The Slurm module treats workDir as an opaque string,
// passed straight to `sbatch --chdir` - it never creates, writes into, or
// reads it itself (docs/MFF-Module-SLURM_slurm-config.md).
//
// `unknown` on a failure: no answer came back, so the job MAY be in the queue
// and must not be sent again by itself. Either Slurm says so ('slurm_timeout')
// or the call here ran out of time.
// Longer than Slurm can take to answer (an account check, then up to 75 s for
// sbatch), so that its own answer is the one normally received.
const SUBMIT_TIMEOUT_MS = 120 * 1000;

async function submitJob(call, { workDir, jobName, projectId }, { timeoutMs = SUBMIT_TIMEOUT_MS } = {}) {
  const started = Date.now();
  const r = await call('POST', '/external/jobs', {
    // projectId: the folder is the project owner's, not the submitter's
    body: { workDir, jobName, ...(projectId ? { projectId } : {}) },
    timeoutMs
  });
  if (!r.ok) {
    const f = describeFailure(r);
    const unknown = (r.data && r.data.reason === 'slurm_timeout')
      || (r.status === 0 && Date.now() - started >= timeoutMs * 0.99);
    return { success: false, error: f.error, status: f.status, ...(unknown ? { unknown: true } : {}) };
  }
  return { success: true, jobId: r.data.jobId };
}

async function getJobStatus(call, jobId) {
  const r = await call('GET', `/external/jobs/${jobId}`);
  if (!r.ok) { const f = describeFailure(r); return { success: false, error: f.error, status: f.status }; }
  return { success: true, ...r.data };
}

// Cancels one job. With pendingOnly a job that has started is left to run:
// the answer then says cancelled: false, started: true. Without it a running
// job is killed too. A job that has finished is a 409 for a plain cancel.
async function cancelJob(call, jobId, { pendingOnly = false } = {}) {
  const r = await call('POST', `/external/jobs/${jobId}/cancel`, pendingOnly ? { body: { pendingOnly: true } } : {});
  if (!r.ok) { const f = describeFailure(r); return { success: false, error: f.error, status: f.status }; }
  const data = r.data || {};
  // Without the option a good answer means cancelled.
  return { success: true, cancelled: pendingOnly ? data.cancelled === true : true, started: pendingOnly ? data.started === true : false, state: data.state };
}

// No listJobFiles/downloadJobFile here anymore - the Slurm module provides
// no file-listing/download routes at all (it never reads workDir's
// contents, so it can't serve them back). Since this module is the one
// that wrote workDir in the first place, it reads its own files straight
// off disk itself - see abcfoldRoutes.js's GET /jobs/:id/files[/:filename].

module.exports = { asCaller, asUser, listGpuPartitions, submitJob, getJobStatus, cancelJob, describeFailure };
