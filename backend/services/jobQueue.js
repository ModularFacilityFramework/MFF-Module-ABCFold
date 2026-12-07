// Per-user job queue: a user may create as many jobs as they like, but only a
// few of their jobs are with the Slurm module at a time (JOBS_AT_ONCE, 4 unless
// the site says otherwise). The others wait here, in the database ('queued',
// oldest first), and the next one is sent when one of those has ended.
// Different users never wait for each other.
//
// Why it works the way it does:
// - The queue IS the abcfold_jobs table (status 'queued' + queued_at), so it
//   survives a backend restart by construction - nothing lives in memory.
// - The queue is advanced from two places that run the same code
//   (queueWorker.js): the user's own requests (creating/editing/cancelling a
//   job, the job list, a status refresh) for a quick reaction, and the
//   module's own timer (queueTicker.js) which acts for each user through
//   core's callModuleAsUser - so the next job goes out when the running one
//   ends whether or not any browser is open. Against a core without that
//   (older than v0.1.193) only the requests advance it.
// - Everything that changes a user's queue (sending, editing, cancelling)
//   holds that user's lock (MariaDB GET_LOCK, named per database and owner),
//   so two requests - or two backend processes - can never both send "the
//   next job", and an edit can never race the send of the same job.
//
// The logic is separate from the SQL (createStore) so it can be tested with
// the real tables in a real MariaDB (test/jobQueue.test.js).
const { TERMINAL_STATES, QUEUED, DRAFT } = require('./jobStates');

const DEFAULT_JOBS_AT_ONCE = 4;
const MOST_JOBS_AT_ONCE = 20;

// The site's setting (MODULE_ABCFOLD_JOBS_AT_ONCE), 1 to 20; anything else is
// the default.
function jobsAtOnce(value) {
  const n = /^\s*\d{1,2}\s*$/.test(String(value)) ? Number(value) : 0;
  return n >= 1 && n <= MOST_JOBS_AT_ONCE ? n : DEFAULT_JOBS_AT_ONCE;
}

const LOCK_NAME_SQL = "CONCAT(DATABASE(), ':abcfold_queue_', ?)";

function createStore(conn) {
  return {
    // waitSeconds 0 = do not wait: someone else is already advancing this
    // user's queue, which is as good as doing it ourselves.
    async tryLock(ownerId, waitSeconds) {
      const rows = await conn.query(`SELECT GET_LOCK(${LOCK_NAME_SQL}, ?) AS got`, [ownerId, waitSeconds]);
      return Number(rows[0].got) === 1;
    },
    async unlock(ownerId) {
      await conn.query(`SELECT RELEASE_LOCK(${LOCK_NAME_SQL}) AS released`, [ownerId]);
    },
    async nextQueued(ownerId) {
      const rows = await conn.query(
        'SELECT * FROM abcfold_jobs WHERE owner_id = ? AND status = ? ORDER BY queued_at ASC, id ASC LIMIT 1',
        [ownerId, QUEUED]
      );
      return rows[0] || null;
    },
    // Jobs of this user that are with Slurm and not finished (as far as the
    // cached status knows - the caller re-reads each from Slurm).
    async activeJobs(ownerId) {
      const finished = [...TERMINAL_STATES, QUEUED, DRAFT];
      return conn.query(
        `SELECT * FROM abcfold_jobs WHERE owner_id = ? AND slurm_job_id IS NOT NULL
           AND status NOT IN (${finished.map(() => '?').join(', ')}) ORDER BY id ASC`,
        [ownerId, ...finished]
      );
    },
    // id -> 1-based place among this user's queued jobs (1 = next to be sent).
    async queuePositions(ownerId) {
      const rows = await conn.query(
        'SELECT id FROM abcfold_jobs WHERE owner_id = ? AND status = ? ORDER BY queued_at ASC, id ASC',
        [ownerId, QUEUED]
      );
      const positions = new Map();
      rows.forEach((row, index) => positions.set(String(row.id), index + 1));
      return positions;
    },
    async countQueued(ownerId) {
      const rows = await conn.query('SELECT COUNT(*) AS n FROM abcfold_jobs WHERE owner_id = ? AND status = ?', [ownerId, QUEUED]);
      return Number(rows[0].n);
    }
  };
}

// Runs fn while holding the owner's lock. Returns { locked: false } without
// running it when the lock could not be had in waitSeconds.
async function withOwnerLock(store, ownerId, waitSeconds, fn) {
  if (!(await store.tryLock(ownerId, waitSeconds))) return { locked: false };
  try {
    return { locked: true, value: await fn() };
  } finally {
    await store.unlock(ownerId);
  }
}

// Sends this user's queued jobs, oldest first, while fewer than `limit` of
// their jobs are with Slurm. It stops at the first job that cannot be sent (the
// next call takes up the one behind it).
//   refreshActive(job) -> { success, state }   re-reads one job from Slurm and
//                                              stores its new state
//   send(job)          -> { success, retryable }   writes its files, hands it
//                                              to Slurm and records the outcome
// Returns { outcome, ... }: 'busy' (another request is already advancing this
// queue), 'idle' (nothing queued), 'blocked' (no place free, or Slurm could
// not be asked), 'sent' (jobId the first one, jobIds all), 'retry' (Slurm
// refused for now: the job stays queued, first in line), 'failed' (the job
// cannot be sent: it is now 'draft'). The last two carry `sent` too when
// earlier jobs did go out.
async function advanceQueue({ store, ownerId, refreshActive, send, limit = 1 }) {
  const run = await withOwnerLock(store, ownerId, 0, async () => {
    let next = await store.nextQueued(ownerId);
    if (!next) return { outcome: 'idle' };

    const active = await store.activeJobs(ownerId);
    const running = [];
    for (const job of active) {
      const refreshed = await refreshActive(job);
      if (!refreshed.success) return { outcome: 'blocked', reason: 'slurm_unreachable', activeJobId: job.id };
      if (!TERMINAL_STATES.includes(refreshed.state)) running.push(job.id);
    }
    if (running.length >= limit) return { outcome: 'blocked', reason: 'running', activeJobId: running[0] };

    const sent = [];
    while (next && running.length + sent.length < limit && !sent.includes(next.id)) {
      const result = await send(next);
      if (!result.success) {
        return {
          outcome: result.retryable ? 'retry' : 'failed', jobId: next.id, error: result.error,
          ...(sent.length ? { sent } : {})
        };
      }
      sent.push(next.id);
      next = await store.nextQueued(ownerId);
    }
    return { outcome: 'sent', jobId: sent[0], jobIds: sent };
  });
  return run.locked ? run.value : { outcome: 'busy' };
}

module.exports = { createStore, withOwnerLock, advanceQueue, jobsAtOnce, DEFAULT_JOBS_AT_ONCE };
