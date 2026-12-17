// Sending a user's queued jobs to Slurm, and keeping their stored state fresh.
//
// This is the code behind the per-user queue (see jobQueue.js for the rules).
// It runs in two situations that must behave identically:
//  - inside one of the user's own requests (creating/editing/cancelling a job,
//    the job list, a status refresh) - the "request actor";
//  - from the module's own timer (queueTicker.js), with no request and no
//    browser at all - the "background actor", which is what makes the next
//    queued job go out the moment the running one ends.
//
// An "actor" is everything the worker needs to act for ONE person:
//   userId        the abcfold owner_id
//   limit         how many of their jobs may be with Slurm at once
//   slurm         (method, path, options) -> callModule-style result, as that
//                 person (see slurmClient.asCaller / asUser)
//   science       the same, towards Science (project items)
//   getWorkspace  () -> { active, path, reason }  that person's workspace
//   projectAccess (projectId) -> that person's access, see projects.js
//   readOnly      () -> true when they may no longer change anything in ABCFold
const slurmClient = require('./slurmClient');
const moduleCall = require('./moduleCall');
const { projectAccess, whyCannotRun } = require('./projects');
const { describeFailure } = require('./failureReason');
const { createJobFolder, removeJobFolder } = require('./jobFiles');
const { jobStorage, jobFolder } = require('./jobStorage');
const { jobFilesFor, recordReport } = require('./msaLibrary');
const { isInputJsonName, BAD_INPUT_NAME } = require('./inputName');
const { resolveRunName } = require('./runName');
const { TERMINAL_STATES } = require('./jobStates');
const { createStore, advanceQueue, jobsAtOnce } = require('./jobQueue');
const { isShuttingDown } = require('./shutdown');
const siteSettings = require('./siteSettings');

// Fixed filename the Slurm module requires inside workDir before it will
// submit a job (backend/services/slurmJobs.js's SCRIPT_FILENAME on its
// side - not this module's choice, see docs/MFF-Module-SLURM_slurm-config.md).
const SUBMIT_SCRIPT_FILENAME = 'submit.sh';
// Snapshot of the exact Run tab fields a job was submitted with - written
// into workDir alongside submit.sh/the input JSON on every real submit
// attempt, purely as a plain file this module already owns writing into its
// own job folder. Lets ResultsTab.js's Resubmit/Clone actions restore a job's
// own parameters back into the Run tab later - deliberately NOT a database
// column and NOT reconstructed by parsing the AF3 input JSON or the abcfold
// command string back apart (both are one-way, lossy translations).
const JOB_PARAMS_FILENAME = 'job.json';

function siteLimit(coreApi) {
  const config = (typeof coreApi.getModuleConfig === 'function' && coreApi.getModuleConfig()) || {};
  return jobsAtOnce(config.JOBS_AT_ONCE);
}

// Core's access levels (v0.1.328): someone left with no write access on Run or
// Results has nothing more sent for them. Only a clear 'none' or 'read' counts;
// an older core has no levels.
async function onlyReads(coreApi, userOrId) {
  if (typeof coreApi.pageLevel !== 'function') return false;
  const levels = await Promise.all(['run', 'results'].map(page => coreApi.pageLevel(userOrId, page)));
  return levels.every(level => level === 'none' || level === 'read');
}

// The actor for a person's own request: their own token, their own workspace.
function requestActor(coreApi, req) {
  return {
    userId: req.user.id,
    limit: siteLimit(coreApi),
    slurm: slurmClient.asCaller(coreApi, req.headers.authorization),
    science: moduleCall.asCaller(coreApi, req.headers.authorization, 'science'),
    getWorkspace: () => coreApi.getUserWorkspacePath(req.user),
    // where a job in this project is written (see jobStorage.js)
    storage(projectId) { return jobStorage(coreApi, req.user, projectId, this.getWorkspace); },
    projectAccess: projectId => projectAccess(coreApi, req.user, projectId),
    readOnly: () => onlyReads(coreApi, req.user),
    shuttingDown: () => isShuttingDown(coreApi)
  };
}

// The actor for the module's own timer: core's callModuleAsUser /
// getUserWorkspacePathForUserId (manifest "actsAsUsers"). Core refuses these
// for a user who is disabled/deleted or who lost access to abcfold; every call
// is audit-logged by core.
function backgroundActor(coreApi, userId) {
  return {
    userId,
    limit: siteLimit(coreApi),
    slurm: slurmClient.asUser(coreApi, userId),
    science: moduleCall.asUser(coreApi, userId, 'science'),
    projectAccess: projectId => projectAccess(coreApi, userId, projectId),
    readOnly: () => onlyReads(coreApi, userId),
    shuttingDown: () => isShuttingDown(coreApi),
    storage(projectId) { return jobStorage(coreApi, userId, projectId, this.getWorkspace); },
    getWorkspace: async () => {
      if (typeof coreApi.getUserWorkspacePathForUserId !== 'function') {
        return { active: false, path: null, reason: 'forbidden' };
      }
      return coreApi.getUserWorkspacePathForUserId(userId);
    }
  };
}

// Shared by POST /jobs (the one automatic attempt right after creation),
// POST /jobs/:id/submit (resubmit, reusing the same job's own workDir) and the
// queue - writes this job's submit.sh + input JSON + job.json onto disk at its
// own workDir (job.output_dir), then hands workDir to the Slurm module for real
// submission. job.sbatch_script/job.input_json are whatever the caller already
// resolved (and saved to the row) before calling this. The Slurm module never
// touches the filesystem itself (docs/MFF-Module-SLURM_slurm-config.md) -
// workDir must already exist with those files in place before it's called, so
// that's this module's job, not core's or the Slurm module's.
async function submitJobToSlurm(actor, conn, job, runParams) {
  const storage = await actor.storage(job.project_id);
  if (!storage.active) {
    // 'forbidden' = core refused to act for this person right now (account
    // disabled, access to abcfold removed): not the job's fault, so it waits
    // instead of being thrown away. Any other reason is storage being
    // unavailable, as before.
    if (storage.reason === 'forbidden') {
      return { success: false, status: 403, error: 'This account cannot use ABCFold right now.', retryable: true };
    }
    return { success: false, status: storage.status, error: storage.error, retryable: storage.retryable };
  }

  // checked again here: the name is also read back from rows saved earlier
  if (!isInputJsonName(job.input_json_filename)) {
    return { success: false, status: 400, error: BAD_INPUT_NAME, retryable: false };
  }

  // a job queued before the project's folder was used moves there now
  const workDir = job.project_id ? jobFolder(storage, job.owner_id, job.job_number, job.project_id) : job.output_dir;

  try {
    if (workDir !== job.output_dir) {
      await removeJobFolder(job.output_dir);
      await conn.query('UPDATE abcfold_jobs SET output_dir = ? WHERE id = ?', [workDir, job.id]);
      job.output_dir = workDir;
    }
    // A resubmit reuses this same job's workDir - wipe it clean first, so
    // nothing an earlier attempt left behind (old slurm.out/err, the
    // abcfold CLI's own output/ subfolder, an old job.json) survives into
    // this attempt. Safe on a brand-new job too: removing a folder that
    // doesn't exist yet is a no-op.
    await removeJobFolder(job.output_dir);
    await createJobFolder(job.output_dir, [
      [SUBMIT_SCRIPT_FILENAME, job.sbatch_script],
      [job.input_json_filename, job.input_json],
      [JOB_PARAMS_FILENAME, JSON.stringify(runParams, null, 2)],
      // the shared MSA library's helper and its settings, for a job using it
      ...await jobFilesFor(job.msa_config)
    ]);
  } catch (fsErr) {
    return { success: false, status: 502, error: fsErr.message, retryable: false };
  }

  const result = await slurmClient.submitJob(actor.slurm, {
    workDir: job.output_dir,
    projectId: job.project_id,
    jobName: job.run_name || resolveRunName(job.name, job.job_number)
  });
  if (!result.success) {
    // Slurm not answering (0), busy (408, 429) or failing (5xx): worth trying
    // again later, the job keeps its place in the queue (for at most
    // SEND_RETRY_MS, see sendQueuedJob). Any other 4xx is Slurm refusing this
    // job or this person (403: not a Slurm user, no access to the Slurm
    // module; 400: bad folder): waiting does not change that, so it is final.
    const retryable = !result.unknown && (result.status === 0 || result.status === 408 || result.status === 429 || result.status >= 500);
    return { success: false, status: result.status || 502, error: result.error, retryable, unknown: !!result.unknown, viaSlurm: true };
  }

  await conn.query(
    'UPDATE abcfold_jobs SET status = ?, slurm_job_id = ?, queued_at = NULL, ended_at = NULL, failure_reason = NULL, exit_code = NULL WHERE id = ?',
    ['SUBMITTED', result.jobId, job.id]
  );
  const updated = await conn.query('SELECT * FROM abcfold_jobs WHERE id = ?', [job.id]);
  return { success: true, job: updated[0] };
}

// Stores (or, with null, clears) why a job failed - what the app shows
// instead of a bare FAILED. Capped well under the TEXT column.
async function recordFailure(conn, jobId, reason, exitCode) {
  await conn.query(
    'UPDATE abcfold_jobs SET failure_reason = ?, exit_code = ? WHERE id = ?',
    [reason ? String(reason).slice(-4000) : null, exitCode === undefined ? null : exitCode, jobId]
  );
}

// When a job ended, for the daily report: Slurm's own time, or else the moment
// it was first seen to have ended. A job that runs again (requeued) has none.
// `job` is the row as it was before this state was stored.
async function recordEnd(conn, job, result) {
  if (!TERMINAL_STATES.includes(result.state)) {
    if (job.ended_at) await conn.query('UPDATE abcfold_jobs SET ended_at = NULL WHERE id = ?', [job.id]);
  } else if (Number(result.endedAt) > 0) {
    await conn.query('UPDATE abcfold_jobs SET ended_at = FROM_UNIXTIME(?) WHERE id = ?', [Number(result.endedAt), job.id]);
  } else if (!TERMINAL_STATES.includes(job.status)) {
    await conn.query('UPDATE abcfold_jobs SET ended_at = NOW() WHERE id = ?', [job.id]);
  }
}

// Re-reads one job that is with Slurm and stores what came back: its state,
// and - for one that ended badly - why (see services/failureReason.js). Used
// by the status route and by the queue, which has to know whether a user's
// running job has ended before it sends their next one.
async function refreshJobStatus(actor, conn, job) {
  const result = await slurmClient.getJobStatus(actor.slurm, job.slurm_job_id);
  if (!result.success) return { success: false, status: result.status, error: result.error };

  await conn.query('UPDATE abcfold_jobs SET status = ? WHERE id = ?', [result.state, job.id]);
  await recordEnd(conn, job, result);
  // where each chain's MSA came from, as soon as the job has said
  await recordReport(conn, job);

  // A job that ended badly (anything terminal except COMPLETED) gets its
  // reason stored: the last lines of its slurm.err plus Slurm's exit
  // code, so the app can say why instead of a bare FAILED. Worked out
  // again on every refresh of a finished job (cheap - one small read off
  // the end of slurm.err) rather than once, so a slurm.err that was not
  // flushed yet the first time still ends up quoted; only written when
  // it changed.
  let failure = null;
  if (TERMINAL_STATES.includes(result.state) && result.state !== 'COMPLETED') {
    failure = await describeFailure(job.output_dir, result);
    if (failure.reason !== job.failure_reason || failure.exitCode !== job.exit_code) {
      await recordFailure(conn, job.id, failure.reason, failure.exitCode);
    }
  } else if (job.failure_reason || job.exit_code) {
    await recordFailure(conn, job.id, null, null);
  }
  return { success: true, state: result.state, result, failure };
}

// How long a job keeps being offered to Slurm while Slurm does not answer or
// fails (about two attempts a minute from the timer): after this it is given
// up, with the reason on the job. Kept in memory: a restart starts the count
// again, which still ends.
const SEND_RETRY_MS = 60 * 60 * 1000;
const sendTrouble = new Map(); // job id -> when Slurm first failed to take it

// Sends one queued job to Slurm (called by the queue, which has already made
// sure none of the user's other jobs is running). The run parameters come
// from the row (run_params) - the request that created the job is long gone.
async function sendQueuedJob(actor, conn, job) {
  // The backend is stopping: send nothing, write nothing - the job stays
  // queued and goes out after the restart.
  if (actor.shuttingDown()) return { success: false, retryable: true, error: 'MFF is restarting.' };
  let params = {};
  try {
    params = job.run_params ? JSON.parse(job.run_params) : {};
  } catch (parseErr) {
    params = {};
  }
  // The job may have waited a long time: its owner still has to be able to
  // run it in its project now. (A job queued before jobs had projects has
  // none, or has since been moved into the template: it still runs.)
  let sent = null;
  if (await actor.readOnly()) {
    sent = { success: false, status: 403, error: 'This account has no write access to ABCFold, so the job is not sent.', retryable: true };
  }
  if (!sent && job.project_id && !job.in_template) {
    const refusal = whyCannotRun(await actor.projectAccess(job.project_id));
    if (refusal) sent = { success: false, status: refusal.status, error: refusal.message, retryable: refusal.retryable };
  }
  if (!sent && !job.script_built) {
    sent = { success: false, status: 409, error: 'This job was queued before an update. Use Resubmit or Rerun.', retryable: false };
  }
  // AlphaFold 3 without its model parameters folder fails at once, unless the
  // whole run is --mmseqs2 (a job using the MSA library also has a line without
  // it): a job made while that folder was not set has no --model_params.
  const needsFolder = !/--mmseqs2/.test(job.abcfold_command || '') || /msa_library\.py prepare/.test(job.sbatch_script || '');
  if (!sent && needsFolder && /\balphafold3\b/.test(job.models_selected || '') && !/--model_params/.test(job.abcfold_command || '')) {
    sent = { success: false, status: 409, error: 'This job was made before the model parameters folder was set in Setup. Use Resubmit or Rerun.', retryable: false };
  }
  // A folder that has no model (or is gone) fails the job after its searches:
  // it waits, with the reason, until an administrator has put that right.
  if (!sent && needsFolder && /\balphafold3\b/.test(job.models_selected || '')) {
    const folder = /--model_params\s+'?([^'\s]+)'?/.exec(job.abcfold_command || '');
    const { problem } = await siteSettings.checkModelFolder(folder && folder[1]);
    if (problem) sent = { success: false, status: 503, error: problem, retryable: true };
  }
  if (!sent) sent = await submitJobToSlurm(actor, conn, job, params);
  if (sent.success) { sendTrouble.delete(job.id); return { success: true }; }
  if (sent.retryable && sent.viaSlurm) {
    const since = sendTrouble.get(job.id) || Date.now();
    sendTrouble.set(job.id, since);
    if (Date.now() - since >= SEND_RETRY_MS) {
      sent = { ...sent, retryable: false, error: `Slurm has not taken the job for ${Math.round(SEND_RETRY_MS / 60000)} minutes: ${sent.error}` };
    }
  }
  if (sent.retryable) {
    // Stays queued, first in line; the reason is shown on the job. Only
    // written when it changed - the timer retries every tick.
    const reason = `Waiting to be sent to Slurm: ${sent.error}`;
    if (job.failure_reason !== reason || job.exit_code) await recordFailure(conn, job.id, reason, null);
    return { success: false, retryable: true, error: sent.error };
  }
  sendTrouble.delete(job.id);
  await conn.query("UPDATE abcfold_jobs SET status = 'draft', queued_at = NULL, ended_at = NOW() WHERE id = ?", [job.id]);
  const reason = sent.unknown
    ? 'The job may or may not be in the Slurm queue: no answer came back. Check your queue in Slurm before using '
      + `Resubmit or Delete.\n${sent.error}`
    : `Failed to submit to Slurm: ${sent.error}`;
  await recordFailure(conn, job.id, reason, null);
  return { success: false, retryable: false, error: sent.error, status: sent.status };
}

// Sends the actor's next queued job, if their running one is done.
function advanceForActor(actor, conn) {
  return advanceQueue({
    store: createStore(conn),
    ownerId: actor.userId,
    limit: actor.limit,
    refreshActive: job => refreshJobStatus(actor, conn, job),
    send: job => sendQueuedJob(actor, conn, job)
  });
}

module.exports = {
  SUBMIT_SCRIPT_FILENAME,
  JOB_PARAMS_FILENAME,
  requestActor,
  backgroundActor,
  submitJobToSlurm,
  recordFailure,
  refreshJobStatus,
  sendQueuedJob,
  advanceForActor,
  SEND_RETRY_MS
};
