// Keeps Science's list of project items in step with this module's jobs: every
// job that is in a project is an item of that project (type 'job'), with its
// current title and status; a job that is deleted, or moved to another
// project, is removed from the old one. Calls: Science's POST/DELETE
// /external/projects/:id/items (docs/MFF-Module-Science_projects.md; this is
// why the manifest "requires" science).
//
// Registering never blocks running a job. What Science has been told is kept
// on the job row (project_item_state = "<project>:<status>"), so anything that
// failed - Science down, refused for now - is simply still pending and is tried
// again later (project_item_retry_at spaces the retries out: every background
// call is audit-logged by core). Removals wait in abcfold_item_removals until
// done.
//
// Jobs created before jobs had projects go into Science's "Project template"
// (found with GET /external/template, never by its title). Nobody has write on
// it, so they use the template item routes, and are marked in_template = 1.
// Everyone can read the template and its item list, while a job's name is
// private to its owner - so a template item carries a neutral title.
//
// `call` is a function (method, path, options) -> callModule-style result,
// bound to the job's owner (see moduleCall.js).
const ITEM_TYPE = 'job';
const RETRY_MINUTES = 15;
// Opens ABCFold's tab (Science's contract: an in-app path).
const ITEM_LINK = '/dashboard?tab=abcfold';

function wantedState(job) {
  return `${job.project_id}:${job.status}`;
}

function itemBody(job) {
  return {
    item_type: ITEM_TYPE,
    item_id: String(job.id),
    title: job.in_template ? `ABCFold job ${job.id}` : `J${job.job_number} ${job.name}`.slice(0, 255),
    status: job.status,
    link: ITEM_LINK
  };
}

async function postItem(call, job) {
  if (!job.in_template) return call('POST', `/external/projects/${job.project_id}/items`, { body: itemBody(job) });
  const item = { ...itemBody(job), created_by: job.owner_id };
  if (job.created_at) item.created_at = job.created_at;
  return call('POST', '/external/template/items', { body: { items: [item] } });
}

// Registers (or updates) one job's item. Returns 'ok', 'skipped' (no project,
// or Science already has it) or 'failed'.
async function registerItem(call, conn, job) {
  if (!job.project_id) return 'skipped';
  const state = wantedState(job);
  if (job.project_item_state === state) return 'skipped';
  const r = await postItem(call, job);
  // 409: the project is archived and takes no changes - nothing to retry.
  // (A template answer listing the item as skipped is final too:
  // 'in_another_project' means it is registered elsewhere already.)
  if (r.ok || r.status === 409) {
    await conn.query('UPDATE abcfold_jobs SET project_item_state = ?, project_item_retry_at = NULL WHERE id = ?', [state, job.id]);
    return 'ok';
  }
  await conn.query(
    `UPDATE abcfold_jobs SET project_item_retry_at = DATE_ADD(NOW(), INTERVAL ${RETRY_MINUTES} MINUTE) WHERE id = ?`,
    [job.id]
  );
  return 'failed';
}

const DUE_SQL = '(project_item_retry_at IS NULL OR project_item_retry_at <= NOW())';

// Moves this user's project-less jobs into the "Project template". Until
// Science answers they stay as they are, and this is tried again.
async function moveToTemplate(call, conn, ownerId) {
  const jobs = await conn.query(
    `SELECT id FROM abcfold_jobs WHERE owner_id = ? AND project_id IS NULL AND ${DUE_SQL} ORDER BY id`,
    [ownerId]
  );
  if (jobs.length === 0) return 0;
  const ids = jobs.map(j => j.id);
  const marks = ids.map(() => '?').join(', ');
  const r = await call('GET', '/external/template');
  const templateId = r.ok && r.data ? Number(r.data.id) : 0;
  if (!templateId) {
    await conn.query(
      `UPDATE abcfold_jobs SET project_item_retry_at = DATE_ADD(NOW(), INTERVAL ${RETRY_MINUTES} MINUTE) WHERE id IN (${marks})`,
      ids
    );
    return 0;
  }
  await conn.query(
    `UPDATE abcfold_jobs SET project_id = ?, in_template = 1, project_item_state = NULL, project_item_retry_at = NULL
       WHERE project_id IS NULL AND id IN (${marks})`,
    [templateId, ...ids]
  );
  return ids.length;
}

// Notes that a job's item has to go from the project it is in (the job is
// being deleted or moved). Done by removeItems().
async function queueRemoval(conn, job) {
  if (!job.project_id) return;
  await conn.query(
    'INSERT INTO abcfold_item_removals (owner_id, project_id, item_id, from_template) VALUES (?, ?, ?, ?)',
    [job.owner_id, job.project_id, String(job.id), job.in_template ? 1 : 0]
  );
}

// One user's pending removals. A 404 means there is nothing there to remove
// (or no longer any access to it, which nothing here can change).
async function removeItems(call, conn, ownerId) {
  const rows = await conn.query(
    'SELECT * FROM abcfold_item_removals WHERE owner_id = ? AND (retry_at IS NULL OR retry_at <= NOW()) ORDER BY id LIMIT 20',
    [ownerId]
  );
  for (const row of rows) {
    const base = row.from_template ? '/external/template/items' : `/external/projects/${row.project_id}/items`;
    const r = await call('DELETE', `${base}/${ITEM_TYPE}/${encodeURIComponent(row.item_id)}`);
    // The template routes are newer than the rest of Science: a 404 there is
    // "not there yet", worth retrying.
    if (r.ok || (!row.from_template && (r.status === 404 || r.status === 409))) {
      await conn.query('DELETE FROM abcfold_item_removals WHERE id = ?', [row.id]);
    } else {
      await conn.query(
        `UPDATE abcfold_item_removals SET retry_at = DATE_ADD(NOW(), INTERVAL ${RETRY_MINUTES} MINUTE) WHERE id = ?`,
        [row.id]
      );
    }
  }
}

const PENDING_SQL = `project_id IS NOT NULL
  AND (project_item_state IS NULL OR project_item_state <> CONCAT(project_id, ':', status))
  AND ${DUE_SQL}`;

// Everything pending for one user: project-less jobs into the template, then
// removals (a job moved between projects leaves the old one first), then
// registrations/updates.
async function syncOwnerItems(call, conn, ownerId) {
  await moveToTemplate(call, conn, ownerId);
  await removeItems(call, conn, ownerId);
  const jobs = await conn.query(`SELECT * FROM abcfold_jobs WHERE owner_id = ? AND ${PENDING_SQL} ORDER BY id LIMIT 20`, [ownerId]);
  for (const job of jobs) await registerItem(call, conn, job);
}

// Users who have something pending.
async function ownersWithPendingItems(conn) {
  const rows = await conn.query(
    `SELECT owner_id FROM abcfold_jobs WHERE (${PENDING_SQL}) OR (project_id IS NULL AND ${DUE_SQL})
     UNION SELECT owner_id FROM abcfold_item_removals WHERE retry_at IS NULL OR retry_at <= NOW()`
  );
  return rows.map(r => r.owner_id);
}

module.exports = { ITEM_TYPE, registerItem, moveToTemplate, queueRemoval, removeItems, syncOwnerItems, ownersWithPendingItems };
