// The module's own timer: moves every user's queue on with no request and no
// browser involved, so the next queued job is sent soon after the running one
// ends (within one interval) even when nobody has ABCFold open.
//
// What it does each tick: finds every user who has jobs waiting
// (abcfold_jobs.status = 'queued') and runs the same advance as a request
// would (queueWorker.advanceForActor) as that user, through
// coreApi.callModuleAsUser / getUserWorkspacePathForUserId - which core allows
// only because module.manifest.json declares "actsAsUsers": true, only towards
// the Slurm module this one "requires", and only for a user who is active and
// still has access to abcfold. Core audit-logs every such call.
//
// Safe to run alongside requests (and a second backend process): the per-user
// advisory lock in jobQueue.js means only one of them sends a given user's next
// jobs; the others see 'busy' and carry on. One user failing (refused, Slurm
// down, a bug) never stops the others - each is handled on its own.
const { backgroundActor, advanceForActor, refreshJobStatus } = require('./queueWorker');
const { syncOwnerItems, ownersWithPendingItems } = require('./projectItems');
const { TERMINAL_STATES, QUEUED, DRAFT } = require('./jobStates');
const { isShuttingDown } = require('./shutdown');

const DEFAULT_INTERVAL_MS = 30 * 1000;
const FIRST_TICK_DELAY_MS = 5 * 1000;
// Every this many ticks (about 5 minutes) the running jobs of projects are
// re-read from Slurm even with nothing queued behind them, so the status
// Science shows for them follows without anyone opening ABCFold.
const STATUS_EVERY_TICKS = 10;

function createQueueTicker(coreApi, {
  intervalMs = DEFAULT_INTERVAL_MS, firstDelayMs = FIRST_TICK_DELAY_MS,
  statusEveryTicks = STATUS_EVERY_TICKS, log = console
} = {}) {
  let timer = null;
  let firstTimer = null;
  let running = null; // the pass now under way, as a promise
  let warnedUnsupported = false;
  let ticks = 0;

  async function refreshProjectJobs(conn) {
    const finished = [...TERMINAL_STATES, QUEUED, DRAFT];
    const jobs = await conn.query(
      `SELECT * FROM abcfold_jobs WHERE project_id IS NOT NULL AND slurm_job_id IS NOT NULL
         AND status NOT IN (${finished.map(() => '?').join(', ')}) ORDER BY id`,
      finished
    );
    for (const job of jobs) {
      try {
        await refreshJobStatus(backgroundActor(coreApi, job.owner_id), conn, job);
      } catch (err) {
        log.error(`abcfold: refreshing job ${job.id} failed: ${err.message}`);
      }
    }
  }

  // One pass over everyone with queued jobs. Never throws, never overlaps
  // itself (a slow Slurm must not pile ticks up). Returns a small summary.
  async function tick() {
    if (running) return { skipped: 'busy' };
    if (isShuttingDown(coreApi)) return { skipped: 'shutting down' };
    if (typeof coreApi.callModuleAsUser !== 'function' || typeof coreApi.getUserWorkspacePathForUserId !== 'function') {
      // An older core: nothing can be done without a request. The queue still
      // advances from users' own requests (the Results tab polls), as before.
      if (!warnedUnsupported) {
        warnedUnsupported = true;
        log.warn('abcfold: this core cannot act for users in the background (needs core >= v0.1.193); queued jobs advance only while their owner has ABCFold open.');
      }
      return { skipped: 'unsupported' };
    }
    running = pass();
    try {
      return await running;
    } finally {
      running = null;
    }
  }

  async function pass() {
    const summary = { users: 0, outcomes: {} };
    let conn;
    try {
      conn = await coreApi.pool.getConnection();
      const owners = await conn.query("SELECT DISTINCT owner_id FROM abcfold_jobs WHERE status = 'queued'");
      for (const row of owners) {
        if (isShuttingDown(coreApi)) return summary;
        const userId = row.owner_id;
        summary.users += 1;
        try {
          const result = await advanceForActor(backgroundActor(coreApi, userId), conn);
          summary.outcomes[result.outcome] = (summary.outcomes[result.outcome] || 0) + 1;
          if (result.outcome === 'sent') log.log(`abcfold: queue sent job ${result.jobId} for user ${userId}`);
          else if (result.outcome === 'failed') log.warn(`abcfold: queued job ${result.jobId} of user ${userId} could not be sent: ${result.error}`);
        } catch (err) {
          summary.outcomes.error = (summary.outcomes.error || 0) + 1;
          log.error(`abcfold: advancing the queue of user ${userId} failed: ${err.message}`);
        }
      }
      ticks += 1;
      if (ticks % statusEveryTicks === 0) await refreshProjectJobs(conn);
      // Tell Science what changed: new items, statuses, removals, and the
      // move of jobs without a project into the "Project template".
      for (const userId of await ownersWithPendingItems(conn)) {
        try {
          await syncOwnerItems(backgroundActor(coreApi, userId).science, conn, userId);
        } catch (err) {
          log.error(`abcfold: updating the project items of user ${userId} failed: ${err.message}`);
        }
      }
    } catch (err) {
      log.error(`abcfold: queue tick failed: ${err.message}`);
    } finally {
      if (conn) conn.release();
    }
    return summary;
  }

  function start() {
    if (timer || isShuttingDown(coreApi)) return;
    // When core stops the backend: no more passes, and the one under way gets
    // to record the Slurm number of a job it is sending (core allows 3 s).
    if (typeof coreApi.onShutdown === 'function') {
      coreApi.onShutdown(async () => {
        stop();
        await running;
      });
    }
    // unref: the timer alone must never keep the backend process alive.
    firstTimer = setTimeout(() => { tick(); }, firstDelayMs);
    firstTimer.unref();
    timer = setInterval(() => { tick(); }, intervalMs);
    timer.unref();
  }

  function stop() {
    if (firstTimer) clearTimeout(firstTimer);
    if (timer) clearInterval(timer);
    firstTimer = null;
    timer = null;
  }

  return { tick, start, stop };
}

module.exports = { createQueueTicker, DEFAULT_INTERVAL_MS };
