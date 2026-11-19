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
// job; the others see 'busy' and carry on. One user failing (refused, Slurm
// down, a bug) never stops the others - each is handled on its own.
const { backgroundActor, advanceForActor } = require('./queueWorker');

const DEFAULT_INTERVAL_MS = 30 * 1000;
const FIRST_TICK_DELAY_MS = 5 * 1000;

function createQueueTicker(coreApi, { intervalMs = DEFAULT_INTERVAL_MS, firstDelayMs = FIRST_TICK_DELAY_MS, log = console } = {}) {
  let timer = null;
  let firstTimer = null;
  let running = false;
  let warnedUnsupported = false;

  // One pass over everyone with queued jobs. Never throws, never overlaps
  // itself (a slow Slurm must not pile ticks up). Returns a small summary.
  async function tick() {
    if (running) return { skipped: 'busy' };
    if (typeof coreApi.callModuleAsUser !== 'function' || typeof coreApi.getUserWorkspacePathForUserId !== 'function') {
      // An older core: nothing can be done without a request. The queue still
      // advances from users' own requests (the Results tab polls), as before.
      if (!warnedUnsupported) {
        warnedUnsupported = true;
        log.warn('abcfold: this core cannot act for users in the background (needs core >= v0.1.193); queued jobs advance only while their owner has ABCFold open.');
      }
      return { skipped: 'unsupported' };
    }
    running = true;
    const summary = { users: 0, outcomes: {} };
    let conn;
    try {
      conn = await coreApi.pool.getConnection();
      const owners = await conn.query("SELECT DISTINCT owner_id FROM abcfold_jobs WHERE status = 'queued'");
      for (const row of owners) {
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
    } catch (err) {
      log.error(`abcfold: queue tick failed: ${err.message}`);
    } finally {
      if (conn) conn.release();
      running = false;
    }
    return summary;
  }

  function start() {
    if (timer) return;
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
