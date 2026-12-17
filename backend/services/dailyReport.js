// ABCFold's part of core's daily report (coreApi.registerDailyReport, core
// v0.1.379): one sentence about the day that ended, the predictions that failed
// in it, and a graph of predictions per day.
//
// Only what this module's own table holds is read: Slurm is not asked. A job's
// state and end time are kept up to date by the queue and the status refreshes
// (queueWorker.js). A job Slurm requeued, or one sent again with Resubmit, is
// not a failure: it has no end time until it ends.
const { TERMINAL_STATES, QUEUED, DRAFT } = require('./jobStates');

const PAGE = '/dashboard?tab=abcfold';
const GRAPH_DAYS = 14;
const MOST_ITEMS = 10;
// Cancelling is the person's own choice; 'draft' with an end time is a job that
// could not be sent.
const FAILED = [...TERMINAL_STATES.filter(state => state !== 'COMPLETED' && state !== 'CANCELLED'), DRAFT];
// Sent to Slurm and not started, or still in this module's own queue.
const WAITING = [QUEUED, 'SUBMITTED', 'PENDING', 'REQUEUED'];

const marks = list => list.map(() => '?').join(', ');
const dayMonthYear = day => day.split('-').reverse().join('/');

// The GRAPH_DAYS days ending with `day`, as 'YYYY-MM-DD'.
function daysUpTo(day) {
  const last = Date.parse(`${day}T00:00:00Z`);
  return Array.from({ length: GRAPH_DAYS }, (_, i) =>
    new Date(last - (GRAPH_DAYS - 1 - i) * 86400000).toISOString().slice(0, 10));
}

async function ownerNames(coreApi) {
  const names = new Map();
  try {
    for (const user of await coreApi.listUsers()) {
      names.set(user.id, [user.first_name, user.last_name].filter(Boolean).join(' ') || user.username);
    }
  } catch (err) {
    // the items then go without a name
  }
  return names;
}

// Returns null when there is nothing to say.
async function dailyReport(coreApi, { day, from, to }) {
  const start = from.getTime() / 1000;
  const end = to.getTime() / 1000;
  const labels = daysUpTo(day);
  let conn;
  let finished;
  let failed;
  let waiting;
  let perDay;
  try {
    conn = await coreApi.pool.getConnection();
    const inDay = 'ended_at >= FROM_UNIXTIME(?) AND ended_at < FROM_UNIXTIME(?)';
    [{ n: finished }] = await conn.query(
      `SELECT COUNT(*) AS n FROM abcfold_jobs WHERE status = 'COMPLETED' AND ${inDay}`, [start, end]);
    failed = await conn.query(
      `SELECT id, owner_id, job_number, status FROM abcfold_jobs
        WHERE status IN (${marks(FAILED)}) AND ${inDay} ORDER BY ended_at, id`, [...FAILED, start, end]);
    [{ n: waiting }] = await conn.query(
      `SELECT COUNT(*) AS n FROM abcfold_jobs WHERE status IN (${marks(WAITING)})`, WAITING);
    perDay = await conn.query(
      `SELECT DATE_FORMAT(created_at, '%Y-%m-%d') AS day, COUNT(*) AS n FROM abcfold_jobs
        WHERE created_at >= FROM_UNIXTIME(?) AND created_at < FROM_UNIXTIME(?) GROUP BY 1`,
      [end - GRAPH_DAYS * 86400, end]);
  } finally {
    if (conn) conn.release();
  }

  finished = Number(finished);
  waiting = Number(waiting);
  if (!finished && !failed.length && !waiting) return null;

  const names = failed.length ? await ownerNames(coreApi) : new Map();
  // Ten items at most: with more, the last one says how many are left.
  const listed = failed.length > MOST_ITEMS ? failed.slice(0, MOST_ITEMS - 1) : failed;
  // no job names: they are the owner's own, and the report may be read widely
  const needs = listed.map(job => ({
    text: `J${job.job_number}${names.get(job.owner_id) ? ` of ${names.get(job.owner_id)}` : ''} `
      + (job.status === DRAFT ? 'could not be sent to Slurm' : `failed (${job.status})`),
    link: { label: 'Open the job', path: `${PAGE}&job=${job.id}` }
  }));
  if (failed.length > listed.length) {
    needs.push({ text: `${failed.length - listed.length} more failed predictions`, link: { label: 'Open ABCFold', path: PAGE } });
  }

  const counts = new Map(perDay.map(row => [row.day, Number(row.n)]));
  return {
    light: failed.length ? 'watch' : 'ok',
    sentence: `ABCFold on ${dayMonthYear(day)}: ${finished} prediction${finished === 1 ? '' : 's'} finished, `
      + `${failed.length} failed; ${waiting} waiting now.`,
    needs,
    graph: {
      type: 'bars',
      title: 'ABCFold predictions asked for per day',
      labels,
      series: [{ name: 'Predictions', values: labels.map(label => counts.get(label) || 0), bad: false }]
    }
  };
}

module.exports = { dailyReport, GRAPH_DAYS };
