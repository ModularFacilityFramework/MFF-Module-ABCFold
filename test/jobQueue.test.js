// Per-user job queue, against REAL tables in a throwaway MariaDB (a private
// server in a temp dir, socket only - nothing shared is touched), through the
// real router, with a fake Slurm module whose job states the test controls.
// Skipped when no mariadbd is installed.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs/promises');
const fsSync = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn, spawnSync, execFileSync } = require('child_process');
const express = require('express');

// mariadbd usually lives in /usr/sbin, which is not on a normal user's PATH.
function findBin(name) {
  const found = spawnSync('which', [name]).stdout.toString().trim();
  if (found) return found;
  return ['/usr/sbin', '/usr/local/sbin', '/usr/libexec'].map(dir => path.join(dir, name)).find(candidate => fsSync.existsSync(candidate)) || null;
}
const BIN = { mariadbd: findBin('mariadbd'), install: findBin('mariadb-install-db'), client: findBin('mariadb') };
// The mariadb connector itself needs Node >= 20 (the version production runs).
const haveMariadb = Number(process.versions.node.split('.')[0]) >= 20 && Object.values(BIN).every(Boolean);
const SCHEMA = path.join(__dirname, '..', 'backend', 'db', 'schema.sql');
const DB = 'abcfold_test';

let tmp;
let MODELS; // a model parameters folder that holds a model file
const inModels = () => new RegExp("--model_params '" + MODELS.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + "'");
let socket;
let server;

async function startDatabase() {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'abcfold-db-'));
  MODELS = path.join(tmp, 'models');
  await fs.mkdir(MODELS);
  await fs.writeFile(path.join(MODELS, 'af3.bin.zst'), 'x');
  socket = path.join(tmp, 'db.sock');
  execFileSync(BIN.install, ['--no-defaults', `--datadir=${tmp}/data`, '--auth-root-authentication-method=normal', '--skip-test-db'], { stdio: 'ignore' });
  server = spawn(BIN.mariadbd, ['--no-defaults', `--datadir=${tmp}/data`, `--socket=${socket}`, `--pid-file=${tmp}/db.pid`, '--skip-networking', '--innodb-buffer-pool-size=32M', '--innodb-log-file-size=8M'], { stdio: 'ignore' });
  for (let i = 0; i < 100; i++) {
    if (spawnSync(BIN.client, ['--no-defaults', '-S', socket, '-uroot', '-e', 'select 1']).status === 0) break;
    await new Promise(r => setTimeout(r, 200));
  }
  execFileSync(BIN.client, ['--no-defaults', '-S', socket, '-uroot', '-e', `CREATE DATABASE ${DB}`]);
  execFileSync(BIN.client, ['--no-defaults', '-S', socket, '-uroot', DB], { input: fsSync.readFileSync(SCHEMA) });
}

function newPool() {
  // eslint-disable-next-line global-require
  const mariadb = require('mariadb');
  return mariadb.createPool({ socketPath: socket, user: 'root', database: DB, connectionLimit: 8, bigIntAsNumber: true, insertIdAsNumber: true });
}

// Science (and core's projects) as far as abcfold can see them, following
// Science's published contract (docs/MFF-Module-Science_projects.md and its
// template routes): project 1 is writable by users 1 and 2, 2 is writable by
// user 1 only and read by user 2, 3 is archived, 99 is the "Project template"
// that everyone reads and nobody writes.
const TEMPLATE_ID = 99;
function fakeScience() {
  const science = {
    mode: 'up',             // 'up' | 'down' (status 0) | 'unavailable' (projects.access cannot decide)
    templateMissing: false, // Science without the template routes
    projects: new Map([
      [1, { number: 'P-0001', title: 'Shared', archived: false, grants: { 1: 'write', 2: 'write' } }],
      [2, { number: 'P-0002', title: 'Mine', archived: false, grants: { 1: 'write', 2: 'read' } }],
      [3, { number: 'P-0003', title: 'Old', archived: true, grants: { 1: 'write' } }],
      [TEMPLATE_ID, { number: 'P-0099', title: 'Project template', archived: false, grants: { 1: 'read', 2: 'read' } }]
    ]),
    items: new Map(),       // `${projectId}:${itemId}` -> item
    calls: [],
    access(userOrUserId, projectId) {
      const userId = typeof userOrUserId === 'object' ? userOrUserId.id : userOrUserId;
      if (science.mode === 'unavailable') return { ok: false, can_read: false, can_write: false, error: 'Could not check project access' };
      const project = science.projects.get(Number(projectId));
      const level = project && project.grants[userId];
      if (!level) return { ok: true, access: 'none', can_read: false, can_write: false, project: null, error: null };
      return { ok: true, access: level, can_read: true, can_write: level === 'write', project: { id: Number(projectId), number: project.number, title: project.title, archived: project.archived, is_template: Number(projectId) === TEMPLATE_ID }, error: null };
    },
    handle(userId, method, apiPath, opts = {}) {
      science.calls.push({ userId, method, apiPath, body: opts.body });
      if (science.mode === 'down') return { ok: false, status: 0, data: null, error: 'Science is not reachable' };
      const fail = status => ({ ok: false, status, data: {}, error: `science ${status}` });
      if (apiPath.startsWith('/external/template') && science.templateMissing) return fail(404);
      if (method === 'GET' && apiPath === '/external/template') return { ok: true, status: 200, data: { id: TEMPLATE_ID, number: 'P-0099', title: 'Project template', archived: false } };
      if (method === 'POST' && apiPath === '/external/template/items') {
        for (const item of opts.body.items) science.items.set(`${TEMPLATE_ID}:${item.item_id}`, item);
        return { ok: true, status: 200, data: { saved: opts.body.items.length, skipped: [] } };
      }
      let m = /^\/external\/template\/items\/job\/(\d+)$/.exec(apiPath);
      if (method === 'DELETE' && m) { science.items.delete(`${TEMPLATE_ID}:${m[1]}`); return { ok: true, status: 200, data: { success: true } }; }
      m = /^\/external\/projects\/(\d+)\/items(?:\/job\/(\d+))?$/.exec(apiPath);
      if (!m) return fail(404);
      const pid = Number(m[1]);
      const a = science.access(userId, pid);
      if (!a.can_read) return fail(404);
      if (!a.can_write) return fail(403);
      if (method === 'POST') {
        if (a.project.archived) return fail(409);
        science.items.set(`${pid}:${opts.body.item_id}`, opts.body);
        return { ok: true, status: 201, data: { success: true } };
      }
      science.items.delete(`${pid}:${m[2]}`);
      return { ok: true, status: 200, data: { success: true } };
    }
  };
  return science;
}

// The Slurm module as far as abcfold can see it, controllable by the test.
function fakeSlurm() {
  const slurm = {
    mode: 'up',            // 'up' | 'down' (status 0) | 'noaccess' (403) | 'bad' (400)
    nextId: 1000,
    jobs: new Map(),       // jobId -> { token, state, exitCode, workDir, jobName }
    violations: [],        // a job was sent while the same user already had one running
    submissions: [],
    cancels: [],           // { jobId, pendingOnly } of every cancel asked of Slurm
    attempts: 0,           // every try to send a job, whatever the answer
    science: fakeScience(),
    refused: new Map(),    // userId -> reason core gives for refusing to act for them
    finish(jobId, state = 'COMPLETED', exitCode = '0:0') {
      const job = slurm.jobs.get(String(jobId));
      job.state = state;
      job.exitCode = exitCode;
    },
    activeOf(token) {
      return [...slurm.jobs.values()].filter(j => j.token === token && !['COMPLETED', 'FAILED', 'CANCELLED'].includes(j.state));
    },
    async callModule(token, moduleId, method, apiPath, opts = {}) {
      assert.strictEqual(moduleId, 'slurm');
      if (method === 'POST' && apiPath === '/external/jobs') slurm.attempts += 1;
      if (slurm.mode === 'down') return { ok: false, status: 0, data: null, error: "Module 'slurm' is not installed/active" };
      if (apiPath === '/external/gpu-partitions') return { ok: true, status: 200, data: [{ name: 'gpu', gpusPerNode: 4 }] };
      if (method === 'POST' && apiPath === '/external/jobs') {
        if (slurm.mode === 'noaccess') return { ok: false, status: 403, data: {}, error: 'No Slurm access' };
        if (slurm.mode === 'bad') return { ok: false, status: 400, data: {}, error: 'workDir is not a directory' };
        if (slurm.activeOf(token).length > 0) slurm.violations.push(token);
        const jobId = String(slurm.nextId++);
        slurm.jobs.set(jobId, { token, state: 'RUNNING', exitCode: undefined, workDir: opts.body.workDir, jobName: opts.body.jobName });
        slurm.submissions.push({ token, jobId, ...opts.body });
        return { ok: true, status: 200, data: { jobId } };
      }
      const match = /^\/external\/jobs\/(\d+)$/.exec(apiPath);
      if (method === 'GET' && match) {
        const job = slurm.jobs.get(match[1]);
        return { ok: true, status: 200, data: { jobId: match[1], state: job.state, reason: 'None', exitCode: job.exitCode } };
      }
      const cancel = /^\/external\/jobs\/(\d+)\/cancel$/.exec(apiPath);
      if (method === 'POST' && cancel) {
        const job = slurm.jobs.get(cancel[1]);
        const pendingOnly = Boolean(opts.body && opts.body.pendingOnly);
        slurm.cancels.push({ jobId: cancel[1], pendingOnly });
        if (pendingOnly) {
          if (job.state !== 'PENDING') return { ok: true, status: 200, data: { jobId: cancel[1], cancelled: false, started: true, state: job.state } };
          job.state = 'CANCELLED';
          return { ok: true, status: 200, data: { jobId: cancel[1], cancelled: true, started: false, state: 'CANCELLED' } };
        }
        if (['COMPLETED', 'FAILED', 'CANCELLED'].includes(job.state)) return { ok: false, status: 409, data: { error: 'Job already finished' }, error: 'Job already finished' };
        job.state = 'CANCELLED';
        return { ok: true, status: 200, data: { jobId: cancel[1], state: 'CANCELLED' } };
      }
      return { ok: false, status: 404, data: { error: 'Not found' }, error: 'Not found' };
    }
  };
  return slurm;
}

// A "backend": a router on its own pool, like one process of mff-core.
async function startBackend(slurm) {
  const pool = newPool();
  const coreApi = {
    authenticateToken: (req, res, next) => {
      const m = /^Bearer u(\d+)$/.exec(req.headers.authorization || '');
      if (!m) return res.status(401).json({ error: 'no token' });
      req.user = { id: Number(m[1]), username: `user${m[1]}`, roles: Number(m[1]) === 9 ? ['administrator'] : [] };
      next();
    },
    isAdministrator: user => user.roles.includes('administrator'),
    requirePage: () => (req, res, next) => next(),
    pool,
    listUsers: async () => [
      { id: 1, username: 'user1', email: 'u1@example.org', first_name: 'Ada', last_name: 'Lovelace' },
      { id: 2, username: 'user2', email: 'u2@example.org', first_name: '', last_name: '' }
    ],
    getUserWorkspacePath: async user => ({ active: true, path: path.join(tmp, 'ws', String(user.id)), reason: null }),
    callModule: (token, moduleId, method, apiPath, o) => (moduleId === 'science'
      ? Promise.resolve(slurm.science.handle(Number(token.replace('Bearer u', '')), method, apiPath, o))
      : slurm.callModule(token, moduleId, method, apiPath, o)),
    projects: { access: async (user, id) => slurm.science.access(user, id) },
    // one job at a time here, so that the queue's order is easy to see
    getModuleConfig: () => ({ JOBS_AT_ONCE: '1' }),
    // the defaults of a running core: full access, not stopping, no project folder of its own
    pageLevel: async () => 'write',
    isShuttingDown: () => false,
    onShutdown: () => {},
    getProjectWorkspace: async () => ({ active: false, path: null, reason: 'no_owner' })
  };
  // Acting for a user with no request (manifest "actsAsUsers"). slurm.refused
  // maps a user id to core's refusal reason.
  coreApi.callModuleAsUser = async (userId, moduleId, method, apiPath, o) => {
    if (slurm.refused.has(userId)) return { ok: false, status: 0, data: null, error: `refused: ${slurm.refused.get(userId)}`, refused: true, reason: slurm.refused.get(userId) };
    return coreApi.callModule(`Bearer u${userId}`, moduleId, method, apiPath, o);
  };
  coreApi.getUserWorkspacePathForUserId = async userId => {
    if (slurm.refused.has(userId)) return { active: false, path: null, reason: 'forbidden' };
    return { active: true, path: path.join(tmp, 'ws', String(userId)), reason: null };
  };
  // eslint-disable-next-line global-require
  delete require.cache[require.resolve('../backend/routes/abcfoldRoutes')];
  // eslint-disable-next-line global-require
  const buildRouter = require('../backend/routes/abcfoldRoutes');
  const app = express();
  app.use(express.json());
  app.use('/api/abcfold', buildRouter(coreApi));
  const httpServer = await new Promise(resolve => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${httpServer.address().port}/api/abcfold`;
  const queueTicker = require('../backend/services/queueTicker'); // eslint-disable-line global-require
  return {
    base,
    coreApi,
    requests: 0,
    ticker: queueTicker.createQueueTicker(coreApi, { intervalMs: 80, firstDelayMs: 20, log: { log() {}, warn() {}, error() {} } }),
    async stop() { this.ticker.stop(); httpServer.close(); await pool.end(); },
    // the database as it is, without making the app do anything
    async rows() { return pool.query('SELECT id, owner_id, name, status, failure_reason, exit_code, slurm_job_id FROM abcfold_jobs ORDER BY id'); },
    async call(user, method, route, body) {
      this.requests += 1;
      return new Promise((resolve, reject) => {
        const payload = body ? JSON.stringify(body) : null;
        const req = http.request(`${base}${route}`, {
          method,
          headers: { Authorization: `Bearer u${user}`, ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}) }
        }, res => {
          const chunks = [];
          res.on('data', c => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let json = null;
            try { json = JSON.parse(text); } catch (e) { json = null; }
            resolve({ status: res.statusCode, body: json });
          });
        });
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
      });
    }
  };
}

function jobBody(name) {
  return { projectId: 1, name, sequences: [{ id: 'A', type: 'protein', sequence: 'MKTAYIAKQR' }], models: ['alphafold3'], modelSeeds: [1], gpuCount: 1 };
}

async function eventually(fn, what, ms = 6000) {
  const until = Date.now() + ms;
  let last;
  while (Date.now() < until) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    await new Promise(r => setTimeout(r, 50));
  }
  assert.fail(`timed out waiting for: ${what} (${last && last.message ? last.message : JSON.stringify(last)})`);
}

async function listOf(backend, user) {
  const res = await backend.call(user, 'GET', '/jobs');
  assert.strictEqual(res.status, 200);
  return res.body;
}

const statusOf = (list, name) => list.find(j => j.name === name).status;

async function resetTables() {
  const pool = newPool();
  await pool.query('DELETE FROM abcfold_jobs');
  await pool.query('DELETE FROM abcfold_item_removals');
  // the site's model parameters folder, as set in Setup (most tests need it)
  await pool.query("REPLACE INTO abcfold_site_settings (setting_key, setting_value) VALUES ('model_params', ?)", [MODELS]);
  await pool.end();
}

test.before(async () => { if (haveMariadb) await startDatabase(); });
test.after(async () => {
  if (server) { server.kill(); await new Promise(r => setTimeout(r, 300)); }
  if (tmp) await fs.rm(tmp, { recursive: true, force: true });
});

const opts = { skip: !haveMariadb && 'needs Node >= 20 and a mariadbd on this machine' };

test('the schema has the queue columns and they can be added to a table that already has rows', opts, async () => {
  const pool = newPool();
  const cols = await pool.query(
    "SELECT COLUMN_NAME, IS_NULLABLE, COLUMN_DEFAULT FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'abcfold_jobs' AND COLUMN_NAME IN ('queued_at', 'run_params', 'run_name', 'failure_reason', 'exit_code')", [DB]);
  await pool.end();
  assert.strictEqual(cols.length, 5);
  cols.forEach(c => assert.strictEqual(c.IS_NULLABLE, 'YES', `${c.COLUMN_NAME} must be nullable for schema diffing's ADD COLUMN`));
});

test('one job at a time per user: the first is sent at once, the rest queue first in first out', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  const backend = await startBackend(slurm);
  try {
    const first = await backend.call(1, 'POST', '/jobs', jobBody('first'));
    assert.strictEqual(first.status, 201);
    assert.strictEqual(first.body.status, 'SUBMITTED');
    assert.ok(first.body.slurm_job_id);

    const second = await backend.call(1, 'POST', '/jobs', jobBody('second'));
    const third = await backend.call(1, 'POST', '/jobs', jobBody('third'));
    assert.strictEqual(second.status, 201);
    assert.strictEqual(second.body.status, 'queued');
    assert.strictEqual(second.body.queue_position, 1);
    assert.strictEqual(third.body.status, 'queued');
    assert.strictEqual(third.body.queue_position, 2);
    assert.strictEqual(slurm.submissions.length, 1, 'only one job reached Slurm');

    // (the poll also re-reads the running job from Slurm, so it reads RUNNING by now)
    const list = await listOf(backend, 1);
    assert.deepStrictEqual(list.map(j => [j.name, j.status === 'SUBMITTED' ? 'RUNNING' : j.status, j.queue_position]).sort(),
      [['first', 'RUNNING', null], ['second', 'queued', 1], ['third', 'queued', 2]]);

    // The running job ends; the next poll sends the next job - only that one.
    slurm.finish(first.body.slurm_job_id, 'COMPLETED');
    await backend.call(1, 'GET', `/jobs/${first.body.id}/status`);
    await eventually(async () => statusOf(await listOf(backend, 1), 'second') === 'SUBMITTED', 'second sent');
    const after = await listOf(backend, 1);
    assert.strictEqual(statusOf(after, 'third'), 'queued');
    assert.strictEqual(after.find(j => j.name === 'third').queue_position, 1);
    assert.strictEqual(slurm.submissions.length, 2);
    assert.deepStrictEqual(slurm.violations, []);
  } finally { await backend.stop(); }
});

test('several jobs at a time: as many as the site allows go to Slurm, 4 when it does not say', opts, async () => {
  for (const [config, atOnce] of [[{ JOBS_AT_ONCE: '3' }, 3], [{}, 4], [{ JOBS_AT_ONCE: 'lots' }, 4]]) {
    await resetTables();
    const slurm = fakeSlurm();
    const backend = await startBackend(slurm);
    backend.coreApi.getModuleConfig = () => config;
    try {
      const made = [];
      for (let n = 1; n <= atOnce + 3; n++) made.push((await backend.call(1, 'POST', '/jobs', jobBody(`j${n}`))).body);
      assert.deepStrictEqual(made.map(j => j.status),
        made.map((j, i) => (i < atOnce ? 'SUBMITTED' : 'queued')), JSON.stringify(config));
      assert.deepStrictEqual(made.slice(atOnce).map(j => j.queue_position), [1, 2, 3]);

      // two end: the timer fills both places in one pass, oldest first
      slurm.finish(made[0].slurm_job_id);
      slurm.finish(made[1].slurm_job_id, 'FAILED', '1:0');
      await backend.ticker.tick();
      const rows = await backend.rows();
      assert.deepStrictEqual([1, 2, 3].map(n => byName(rows, `j${atOnce + n}`).status), ['SUBMITTED', 'SUBMITTED', 'queued']);
      assert.strictEqual(slurm.activeOf('Bearer u1').length, atOnce);
    } finally { await backend.stop(); }
  }
});

test('copies on every protein: each gets its own chains, and the job says so', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  const backend = await startBackend(slurm);
  try {
    const body = {
      ...jobBody('hetero'),
      sequences: [{ id: 'A', type: 'protein', sequence: 'MKTAYIAKQR', copies: 2 }, { id: 'B', type: 'protein', sequence: 'GGGG', copies: '3' }]
    };
    const made = await backend.call(1, 'POST', '/jobs', body);
    assert.strictEqual(made.status, 201, JSON.stringify(made.body));
    assert.strictEqual(made.body.homo_copies, 2);
    assert.strictEqual(made.body.chain_copies, 'A \u00d72, B \u00d73');
    // a name typed by the user is a label, never a chain id (AlphaFold 3 refuses it)
    const named = await backend.call(1, 'POST', '/jobs', { ...body, name: 'named', sequences: [{ ...body.sequences[0], id: 'CdQ' }, { ...body.sequences[1], id: 'my second protein' }] });
    assert.strictEqual(named.status, 201, JSON.stringify(named.body));
    assert.deepStrictEqual(JSON.parse(named.body.input_json).sequences.map(e => e.protein.id), [['A', 'B'], ['C', 'D', 'E']]);
    assert.strictEqual(named.body.chain_copies, 'CdQ \u00d72, my second protein \u00d73');
    assert.deepStrictEqual(JSON.parse(made.body.input_json).sequences.map(e => e.protein.id), [['A', 'B'], ['C', 'D', 'E']]);
    const listed = (await listOf(backend, 1))[0];
    assert.strictEqual(listed.chain_copies, 'A \u00d72, B \u00d73');
    assert.strictEqual(listed.run_params, undefined, 'the list does not carry the sequences');

    const ligand = { id: 'L', type: 'ligand', smiles: 'CCO', copies: 2 };
    for (const [bad, message] of [
      [{ ...body, sequences: [body.sequences[0], ligand] }, /protein entries only/],
      [{ ...body, copies: 3 }, /two different numbers/],
      [{ ...body, sequences: [body.sequences[0], { ...body.sequences[1], copies: 51 }] }, /1 to 50/]
    ]) {
      const res = await backend.call(1, 'POST', '/jobs', bad);
      assert.strictEqual(res.status, 400, JSON.stringify(res.body));
      assert.match(res.body.error, message);
    }
    assert.strictEqual((await listOf(backend, 1)).length, 2, 'the refused ones created nothing');
  } finally { await backend.stop(); }
});

test('a failed or cancelled running job also frees the slot, and a failure keeps its reason', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  const backend = await startBackend(slurm);
  try {
    const a = (await backend.call(1, 'POST', '/jobs', jobBody('a'))).body;
    await backend.call(1, 'POST', '/jobs', jobBody('b'));
    await backend.call(1, 'POST', '/jobs', jobBody('c'));
    await fs.mkdir(a.output_dir, { recursive: true });
    await fs.writeFile(path.join(a.output_dir, 'slurm.err'), 'Traceback\nValueError: boom\n');

    slurm.finish(a.slurm_job_id, 'FAILED', '1:0');
    const st = await backend.call(1, 'GET', `/jobs/${a.id}/status`);
    assert.strictEqual(st.body.state, 'FAILED');
    assert.match(st.body.failureReason, /ValueError: boom/);
    await eventually(async () => statusOf(await listOf(backend, 1), 'b') === 'SUBMITTED', 'b sent after a failed');

    const b = (await listOf(backend, 1)).find(j => j.name === 'b');
    slurm.finish(b.slurm_job_id, 'CANCELLED', '0:15');
    await backend.call(1, 'GET', `/jobs/${b.id}/status`);
    await eventually(async () => statusOf(await listOf(backend, 1), 'c') === 'SUBMITTED', 'c sent after b cancelled');
    assert.deepStrictEqual(slurm.violations, []);
    const failed = (await backend.call(1, 'GET', `/jobs/${a.id}`)).body;
    assert.match(failed.failure_reason, /ValueError: boom/);
    assert.strictEqual(failed.exit_code, '1:0');
  } finally { await backend.stop(); }
});

test('users do not block each other', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  const backend = await startBackend(slurm);
  try {
    const u1 = await backend.call(1, 'POST', '/jobs', jobBody('u1-a'));
    await backend.call(1, 'POST', '/jobs', jobBody('u1-b'));
    const u2 = await backend.call(2, 'POST', '/jobs', jobBody('u2-a'));
    assert.strictEqual(u1.body.status, 'SUBMITTED');
    assert.strictEqual(u2.body.status, 'SUBMITTED', 'user 2 is not held up by user 1\'s running job');
    assert.strictEqual(slurm.submissions.length, 2);
    // user 2 sees user 1's jobs in the project they share, and cannot touch them
    assert.deepStrictEqual((await listOf(backend, 2)).map(j => [j.name, j.mine]).sort(), [['u1-a', false], ['u1-b', false], ['u2-a', undefined]]);
    const u1b = (await listOf(backend, 1)).find(j => j.name === 'u1-b');
    assert.strictEqual((await backend.call(2, 'POST', `/jobs/${u1b.id}/cancel`)).status, 404);
    assert.strictEqual((await backend.call(2, 'POST', `/jobs/${u1b.id}/submit`, jobBody('hijack'))).status, 404);
    // user 2's job ending does not send user 1's
    slurm.finish(u2.body.slurm_job_id);
    await backend.call(2, 'GET', `/jobs/${u2.body.id}/status`);
    await new Promise(r => setTimeout(r, 300));
    assert.strictEqual(statusOf(await listOf(backend, 1), 'u1-b'), 'queued');
  } finally { await backend.stop(); }
});

test('a queued job can be cancelled (the ones behind move up) and edited (it keeps its place)', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  const backend = await startBackend(slurm);
  try {
    await backend.call(1, 'POST', '/jobs', jobBody('running'));
    const q1 = (await backend.call(1, 'POST', '/jobs', jobBody('q1'))).body;
    const q2 = (await backend.call(1, 'POST', '/jobs', jobBody('q2'))).body;
    const q3 = (await backend.call(1, 'POST', '/jobs', jobBody('q3'))).body;

    // edit q2: new name, still queued, still between q1 and q3
    const edited = await backend.call(1, 'POST', `/jobs/${q2.id}/submit`, jobBody('q2 edited'));
    assert.strictEqual(edited.status, 200);
    assert.strictEqual(edited.body.status, 'queued');
    assert.strictEqual(edited.body.queue_position, 2);
    assert.strictEqual(edited.body.name, 'q2 edited');
    assert.strictEqual(edited.body.run_name, 'q2_edited');
    assert.strictEqual(JSON.parse(edited.body.run_params).name, 'q2 edited');

    // cancel q1: q2 moves up
    const cancelled = await backend.call(1, 'POST', `/jobs/${q1.id}/cancel`);
    assert.strictEqual(cancelled.status, 200);
    assert.strictEqual(cancelled.body.status, 'CANCELLED');
    assert.strictEqual(cancelled.body.queued_at, null);
    const list = await listOf(backend, 1);
    assert.strictEqual(list.find(j => j.id === q2.id).queue_position, 1);
    assert.strictEqual(list.find(j => j.id === q3.id).queue_position, 2);
    assert.strictEqual(slurm.submissions.length, 1, 'cancelling sent nothing');

    // a cancelled job is a finished one: it can be put back at the end
    const requeued = await backend.call(1, 'POST', `/jobs/${q1.id}/submit`, jobBody('q1'));
    assert.strictEqual(requeued.body.status, 'queued');
    assert.strictEqual(requeued.body.queue_position, 3);

    // running -> cannot edit; "Cancel not running" leaves it alone, a plain cancel stops it
    const running = list.find(j => j.name === 'running');
    assert.strictEqual((await backend.call(1, 'POST', `/jobs/${running.id}/submit`, jobBody('x'))).status, 409);
    const kept = await backend.call(1, 'POST', `/jobs/${running.id}/cancel`, { pendingOnly: true });
    assert.strictEqual(kept.status, 200, JSON.stringify(kept.body));
    assert.strictEqual(kept.body.cancelled, false);
    assert.strictEqual(kept.body.started, true);
    assert.notStrictEqual(kept.body.status, 'CANCELLED');
    assert.deepStrictEqual(slurm.cancels.map(c => c.pendingOnly), [true]);
    const stopped = await backend.call(1, 'POST', `/jobs/${running.id}/cancel`);
    assert.strictEqual(stopped.status, 200, JSON.stringify(stopped.body));
    assert.strictEqual(stopped.body.cancelled, true);
    assert.strictEqual(stopped.body.status, 'CANCELLED');
    assert.deepStrictEqual(slurm.cancels.map(c => c.pendingOnly), [true, false]);
    // finished now: nothing left to cancel
    assert.strictEqual((await backend.call(1, 'POST', `/jobs/${running.id}/cancel`)).status, 409);
  } finally { await backend.stop(); }
});

test('a job sent later (by another request) is written out from the stored parameters', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  const backend = await startBackend(slurm);
  try {
    const first = (await backend.call(1, 'POST', '/jobs', jobBody('first'))).body;
    const queued = (await backend.call(1, 'POST', '/jobs', jobBody('my test'))).body;
    assert.strictEqual(queued.status, 'queued');
    slurm.finish(first.slurm_job_id);
    await backend.call(1, 'GET', `/jobs/${first.id}/status`);
    await eventually(async () => statusOf(await listOf(backend, 1), 'my test') === 'SUBMITTED', 'queued job sent');
    const sent = (await backend.call(1, 'GET', `/jobs/${queued.id}`)).body;
    const params = JSON.parse(await fs.readFile(path.join(sent.output_dir, 'job.json'), 'utf8'));
    assert.strictEqual(params.name, 'my test');
    assert.deepStrictEqual(params.models, ['alphafold3']);
    assert.ok(fsSync.existsSync(path.join(sent.output_dir, 'submit.sh')));
    const input = JSON.parse(await fs.readFile(path.join(sent.output_dir, sent.input_json_filename), 'utf8'));
    assert.strictEqual(input.name, 'my_test');
    assert.strictEqual(slurm.submissions.at(-1).jobName, 'my_test');
    assert.strictEqual(sent.queued_at, null);
  } finally { await backend.stop(); }
});

test('the queue survives a backend restart', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  let backend = await startBackend(slurm);
  const first = (await backend.call(1, 'POST', '/jobs', jobBody('first'))).body;
  await backend.call(1, 'POST', '/jobs', jobBody('second'));
  await backend.call(1, 'POST', '/jobs', jobBody('third'));
  await backend.stop(); // "restart": every in-memory thing is gone, only the database remains

  backend = await startBackend(slurm);
  try {
    let list = await listOf(backend, 1);
    assert.deepStrictEqual(list.map(j => [j.name, j.queue_position]).sort(), [['first', null], ['second', 1], ['third', 2]]);
    // still running: nothing is sent, however often it is polled
    await Promise.all([1, 2, 3].map(() => listOf(backend, 1)));
    await new Promise(r => setTimeout(r, 200));
    assert.strictEqual(slurm.submissions.length, 1);
    // it ended while the backend was down: the first poll afterwards notices and sends the next
    slurm.finish(first.slurm_job_id);
    await listOf(backend, 1);
    await backend.call(1, 'GET', `/jobs/${first.id}/status`);
    await eventually(async () => statusOf(await listOf(backend, 1), 'second') === 'SUBMITTED', 'second sent after restart');
    list = await listOf(backend, 1);
    assert.strictEqual(statusOf(list, 'third'), 'queued');
    assert.deepStrictEqual(slurm.violations, []);
  } finally { await backend.stop(); }
});

test('many simultaneous requests send the next job exactly once', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  const backend = await startBackend(slurm);
  try {
    const first = (await backend.call(1, 'POST', '/jobs', jobBody('first'))).body;
    for (const n of ['a', 'b', 'c']) await backend.call(1, 'POST', '/jobs', jobBody(n));
    slurm.finish(first.slurm_job_id);
    await Promise.all(Array.from({ length: 12 }, (_, i) => (i % 2 ? backend.call(1, 'GET', `/jobs/${first.id}/status`) : backend.call(1, 'GET', '/jobs'))));
    await eventually(async () => slurm.submissions.length >= 2, 'a sent');
    await new Promise(r => setTimeout(r, 500));
    assert.strictEqual(slurm.submissions.length, 2, 'exactly one more job was sent');
    assert.deepStrictEqual(slurm.violations, []);
    const list = await listOf(backend, 1);
    assert.strictEqual(list.filter(j => j.status === 'queued').length, 2);
  } finally { await backend.stop(); }
});

test('Slurm down: the job stays queued, first in line, with the reason - and goes out once Slurm is back', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  const backend = await startBackend(slurm);
  try {
    slurm.mode = 'down';
    const job = await backend.call(1, 'POST', '/jobs', jobBody('waits'));
    assert.strictEqual(job.status, 201);
    assert.strictEqual(job.body.status, 'queued');
    assert.match(job.body.failure_reason, /Waiting to be sent to Slurm/);
    await listOf(backend, 1);
    await new Promise(r => setTimeout(r, 300));
    const stillQueued = (await backend.call(1, 'GET', `/jobs/${job.body.id}`)).body;
    assert.strictEqual(stillQueued.status, 'queued');
    assert.match(stillQueued.failure_reason, /not installed/);
    slurm.mode = 'up';
    await backend.call(1, 'GET', `/jobs/${job.body.id}`);
    await eventually(async () => (await backend.call(1, 'GET', `/jobs/${job.body.id}`)).body.status === 'SUBMITTED', 'sent once slurm is back');
    const sent = (await backend.call(1, 'GET', `/jobs/${job.body.id}`)).body;
    assert.strictEqual(sent.failure_reason, null);
  } finally { await backend.stop(); }
});

test('Slurm refusing the person or the job: it fails at once with that reason and is never offered again', opts, async () => {
  for (const [mode, text] of [['noaccess', /No Slurm access/], ['bad', /workDir is not a directory/]]) {
    await resetTables();
    const slurm = fakeSlurm();
    const backend = await startBackend(slurm);
    try {
      slurm.mode = mode;
      const created = await backend.call(1, 'POST', '/jobs', jobBody('refused'));
      assert.strictEqual(created.status, 502);
      assert.match(created.body.message, /^Failed to submit to Slurm: /);
      const job = (await backend.call(1, 'GET', `/jobs/${created.body.job.id}`)).body;
      assert.strictEqual(job.status, 'draft', mode);
      assert.match(job.failure_reason, /^Failed to submit to Slurm: /);
      assert.match(job.failure_reason, text);
      const tries = slurm.attempts;
      assert.strictEqual(tries, 1, mode);
      await backend.ticker.tick();
      await backend.ticker.tick();
      await listOf(backend, 1);
      assert.strictEqual(slurm.attempts, tries, 'a refusal is not tried again');
    } finally { await backend.stop(); }
  }
});

test('Slurm not answering for an hour: the job is given up, with the reason', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  const backend = await startBackend(slurm);
  const realNow = Date.now;
  try {
    slurm.mode = 'down';
    const created = (await backend.call(1, 'POST', '/jobs', jobBody('waits long'))).body;
    assert.strictEqual(created.status, 'queued');
    await backend.ticker.tick();
    assert.strictEqual((await backend.rows())[0].status, 'queued');
    Date.now = () => realNow() + 61 * 60 * 1000;
    await backend.ticker.tick();
    const row = (await backend.rows())[0];
    assert.strictEqual(row.status, 'draft');
    assert.match(row.failure_reason, /Failed to submit to Slurm: Slurm has not taken the job for 60 minutes/);
    const tries = slurm.attempts;
    await backend.ticker.tick();
    assert.strictEqual(slurm.attempts, tries);
  } finally { Date.now = realNow; await backend.stop(); }
});

test('access levels: nothing is sent for someone who may only read, and it goes once they may write again', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  const backend = await startBackend(slurm);
  try {
    // access levels
    let level = 'read';
    backend.coreApi.pageLevel = async () => level;
    const job = await backend.call(1, 'POST', '/jobs', jobBody('waits'));
    assert.strictEqual(job.body.status, 'queued');
    assert.match(job.body.failure_reason, /no write access to ABCFold/);
    assert.ok((await backend.rows()).every(row => !row.slurm_job_id));
    level = 'write';
    await eventually(async () => (await backend.call(1, 'GET', `/jobs/${job.body.id}`)).body.status === 'SUBMITTED', 'sent once they may write');
  } finally { await backend.stop(); }
});

test('Slurm unreachable while checking the running job: nothing is sent', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  const backend = await startBackend(slurm);
  try {
    const first = (await backend.call(1, 'POST', '/jobs', jobBody('first'))).body;
    await backend.call(1, 'POST', '/jobs', jobBody('second'));
    slurm.finish(first.slurm_job_id);
    slurm.mode = 'down';
    await listOf(backend, 1);
    await new Promise(r => setTimeout(r, 400));
    slurm.mode = 'up';
    assert.strictEqual(slurm.submissions.length, 1);
    assert.strictEqual(statusOf(await listOf(backend, 1), 'second'), 'queued');
  } finally { await backend.stop(); }
});

test('a job Slurm rejects as invalid becomes a failed draft and does not block the ones behind it', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  const backend = await startBackend(slurm);
  try {
    slurm.mode = 'bad';
    const bad = await backend.call(1, 'POST', '/jobs', jobBody('bad one'));
    assert.strictEqual(bad.status, 502);
    assert.strictEqual(bad.body.job.status, 'draft');
    assert.match(bad.body.job.failure_reason, /workDir is not a directory/);
    slurm.mode = 'up';
    const next = await backend.call(1, 'POST', '/jobs', jobBody('good one'));
    assert.strictEqual(next.body.status, 'SUBMITTED', 'a draft does not hold the slot');
    // and the draft can be put back in the queue
    const again = await backend.call(1, 'POST', `/jobs/${bad.body.job.id}/submit`, jobBody('bad one'));
    assert.strictEqual(again.body.status, 'queued');
  } finally { await backend.stop(); }
});

// ---- the queue moves on with no browser open (queueTicker.js) ---------------

const byName = (rows, name) => rows.find(r => r.name === name);

test('background: the next job is sent when the running one ends, with no request at all', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  const backend = await startBackend(slurm);
  try {
    const first = (await backend.call(1, 'POST', '/jobs', jobBody('first'))).body;
    await backend.call(1, 'POST', '/jobs', jobBody('second'));
    await backend.call(1, 'POST', '/jobs', jobBody('third'));
    const requestsBefore = backend.requests;

    // still running: a tick sends nothing
    assert.deepStrictEqual((await backend.ticker.tick()).outcomes, { blocked: 1 });
    assert.strictEqual(slurm.submissions.length, 1);

    // it ends; nobody opens anything; one tick later the second is with Slurm
    slurm.finish(first.slurm_job_id);
    assert.deepStrictEqual((await backend.ticker.tick()).outcomes, { sent: 1 });
    let rows = await backend.rows();
    assert.strictEqual(byName(rows, 'first').status, 'COMPLETED');
    assert.strictEqual(byName(rows, 'second').status, 'SUBMITTED');
    assert.strictEqual(byName(rows, 'third').status, 'queued');

    // one at a time: the third waits for the second, however many ticks pass
    await backend.ticker.tick(); await backend.ticker.tick();
    assert.strictEqual(slurm.submissions.length, 2);
    slurm.finish(byName(rows, 'second').slurm_job_id);
    await backend.ticker.tick();
    rows = await backend.rows();
    assert.strictEqual(byName(rows, 'third').status, 'SUBMITTED');
    assert.deepStrictEqual(slurm.violations, []);
    assert.strictEqual(backend.requests, requestsBefore, 'no HTTP request was needed');
    // and with nothing left queued a tick has nothing to do
    assert.deepStrictEqual((await backend.ticker.tick()).users, 0);
  } finally { await backend.stop(); }
});

test('background: it also runs on its own timer', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  const backend = await startBackend(slurm);
  try {
    const first = (await backend.call(1, 'POST', '/jobs', jobBody('first'))).body;
    await backend.call(1, 'POST', '/jobs', jobBody('second'));
    backend.ticker.start();
    slurm.finish(first.slurm_job_id);
    await eventually(async () => byName(await backend.rows(), 'second').status === 'SUBMITTED', 'second sent by the timer');
  } finally { await backend.stop(); }
});

test('background: a failed running job frees the slot too, and its reason is kept', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  const backend = await startBackend(slurm);
  try {
    const first = (await backend.call(1, 'POST', '/jobs', jobBody('first'))).body;
    await backend.call(1, 'POST', '/jobs', jobBody('second'));
    slurm.finish(first.slurm_job_id, 'FAILED', '1:0');
    await backend.ticker.tick();
    const rows = await backend.rows();
    assert.strictEqual(byName(rows, 'second').status, 'SUBMITTED');
    assert.strictEqual(byName(rows, 'first').status, 'FAILED');
    assert.strictEqual(byName(rows, 'first').exit_code, '1:0');
    assert.match(byName(rows, 'first').failure_reason, /FAILED/);
  } finally { await backend.stop(); }
});

test('background: users do not block each other, each keeps to one job', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  const backend = await startBackend(slurm);
  try {
    const a1 = (await backend.call(1, 'POST', '/jobs', jobBody('a1'))).body;
    await backend.call(1, 'POST', '/jobs', jobBody('a2'));
    await backend.call(2, 'POST', '/jobs', jobBody('b1'));
    const b2 = (await backend.call(2, 'POST', '/jobs', jobBody('b2'))).body;
    assert.strictEqual(b2.status, 'queued');
    slurm.finish(a1.slurm_job_id);
    await backend.ticker.tick();
    let rows = await backend.rows();
    assert.strictEqual(byName(rows, 'a2').status, 'SUBMITTED');
    assert.strictEqual(byName(rows, 'b2').status, 'queued', 'user 2 is still running b1');
    slurm.finish(byName(rows, 'b1').slurm_job_id);
    await backend.ticker.tick();
    rows = await backend.rows();
    assert.strictEqual(byName(rows, 'b2').status, 'SUBMITTED');
    assert.deepStrictEqual(slurm.violations, []);
  } finally { await backend.stop(); }
});

test('background: a user core refuses (disabled, lost access) is skipped and the others still move; they go on when allowed again', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  const backend = await startBackend(slurm);
  try {
    const a1 = (await backend.call(1, 'POST', '/jobs', jobBody('a1'))).body;
    await backend.call(1, 'POST', '/jobs', jobBody('a2'));
    const b1 = (await backend.call(2, 'POST', '/jobs', jobBody('b1'))).body;
    await backend.call(2, 'POST', '/jobs', jobBody('b2'));
    slurm.finish(a1.slurm_job_id);
    slurm.finish(b1.slurm_job_id);
    slurm.refused.set(1, 'no_access');
    await backend.ticker.tick();
    let rows = await backend.rows();
    assert.strictEqual(byName(rows, 'b2').status, 'SUBMITTED', 'the other user is not held up');
    assert.strictEqual(byName(rows, 'a2').status, 'queued', 'the refused user keeps their place');
    slurm.refused.delete(1);
    await backend.ticker.tick();
    rows = await backend.rows();
    assert.strictEqual(byName(rows, 'a2').status, 'SUBMITTED');
  } finally { await backend.stop(); }
});

test('background: a user refused only when sending (workspace) keeps the job queued, not failed', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  const backend = await startBackend(slurm);
  try {
    const first = (await backend.call(1, 'POST', '/jobs', jobBody('first'))).body;
    await backend.call(1, 'POST', '/jobs', jobBody('second'));
    slurm.finish(first.slurm_job_id);
    // the status check goes through, then core refuses the workspace lookup
    const original = backend.coreApi.getUserWorkspacePathForUserId;
    backend.coreApi.getUserWorkspacePathForUserId = async () => ({ active: false, path: null, reason: 'forbidden' });
    await backend.ticker.tick();
    let rows = await backend.rows();
    assert.strictEqual(byName(rows, 'second').status, 'queued');
    assert.match(byName(rows, 'second').failure_reason, /Waiting to be sent/);
    backend.coreApi.getUserWorkspacePathForUserId = original;
    await backend.ticker.tick();
    rows = await backend.rows();
    assert.strictEqual(byName(rows, 'second').status, 'SUBMITTED');
  } finally { await backend.stop(); }
});

test('background: Slurm down just waits for the next tick', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  const backend = await startBackend(slurm);
  try {
    const first = (await backend.call(1, 'POST', '/jobs', jobBody('first'))).body;
    await backend.call(1, 'POST', '/jobs', jobBody('second'));
    slurm.finish(first.slurm_job_id);
    slurm.mode = 'down';
    await backend.ticker.tick();
    assert.strictEqual(byName(await backend.rows(), 'second').status, 'queued');
    slurm.mode = 'up';
    await backend.ticker.tick();
    assert.strictEqual(byName(await backend.rows(), 'second').status, 'SUBMITTED');
  } finally { await backend.stop(); }
});

test('background: ticks never overlap, and two backend processes send a job once', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  const one = await startBackend(slurm);
  const two = await startBackend(slurm);
  try {
    const first = (await one.call(1, 'POST', '/jobs', jobBody('first'))).body;
    for (const n of ['a', 'b', 'c']) await one.call(1, 'POST', '/jobs', jobBody(n));
    slurm.finish(first.slurm_job_id);
    const results = await Promise.all([one.ticker.tick(), one.ticker.tick(), two.ticker.tick(), two.ticker.tick()]);
    assert.strictEqual(results.filter(r => r.skipped === 'busy').length, 2, 'a tick that finds another running steps aside');
    await one.ticker.tick();
    assert.strictEqual(slurm.submissions.length, 2, 'exactly one more job was sent');
    assert.deepStrictEqual(slurm.violations, []);
  } finally { await one.stop(); await two.stop(); }
});

test('background: restart - the queue is picked up from the database by the new process', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  let backend = await startBackend(slurm);
  const first = (await backend.call(1, 'POST', '/jobs', jobBody('first'))).body;
  await backend.call(1, 'POST', '/jobs', jobBody('second'));
  await backend.stop();
  slurm.finish(first.slurm_job_id); // ended while the backend was down
  backend = await startBackend(slurm);
  try {
    await backend.ticker.tick();
    assert.strictEqual(byName(await backend.rows(), 'second').status, 'SUBMITTED');
  } finally { await backend.stop(); }
});

// ---- columns added by the module itself (ensureSchema.js) --------------------

test('ensureSchema: parses every column of the real schema.sql, commas inside defaults and types included', () => {
  const { parseSchema, safeToAdd } = require('../backend/services/ensureSchema'); // eslint-disable-line global-require
  const tables = parseSchema(fsSync.readFileSync(SCHEMA, 'utf8'));
  assert.deepStrictEqual(tables.map(t => t.table), ['abcfold_settings', 'abcfold_site_settings', 'abcfold_jobs', 'abcfold_item_removals']);
  const jobs = tables[2].columns;
  for (const name of ['id', 'owner_id', 'job_number', 'name', 'run_name', 'status', 'slurm_job_id', 'failure_reason', 'exit_code', 'queued_at', 'run_params', 'created_at']) {
    assert.ok(jobs.find(c => c.name === name), `column ${name} found`);
  }
  assert.strictEqual(jobs.find(c => c.name === 'queued_at').definition, 'DATETIME(3) NULL');
  assert.ok(!jobs.find(c => /^(KEY|UNIQUE)$/i.test(c.name)), 'keys are not columns');
  const settings = tables[0].columns;
  assert.strictEqual(settings.find(c => c.name === 'slurm_mail_type').definition, "VARCHAR(50) NOT NULL DEFAULT 'BEGIN,END,FAIL'");
  assert.strictEqual(safeToAdd('DATETIME(3) NULL'), true);
  assert.strictEqual(safeToAdd("VARCHAR(50) NOT NULL DEFAULT 'x'"), true);
  assert.strictEqual(safeToAdd('VARCHAR(50) NOT NULL'), false);
  assert.strictEqual(safeToAdd('BIGINT AUTO_INCREMENT PRIMARY KEY'), false);
});

test('ensureSchema: a table created before the newer columns got them added, rows intact, and the queue works', opts, async () => {
  const { ensureSchema } = require('../backend/services/ensureSchema'); // eslint-disable-line global-require
  const quiet = { log() {}, warn() {}, error() {} };
  const admin = newPool();
  await admin.query('DROP DATABASE IF EXISTS abcfold_old');
  await admin.query('CREATE DATABASE abcfold_old');
  await admin.end();
  const mariadb = require('mariadb'); // eslint-disable-line global-require
  const pool = mariadb.createPool({ socketPath: socket, user: 'root', database: 'abcfold_old', connectionLimit: 4, bigIntAsNumber: true, insertIdAsNumber: true });
  try {
    // the table as it was before run_name / failure_reason / exit_code / queued_at / run_params existed
    const newer = ['run_name', 'failure_reason', 'exit_code', 'queued_at', 'run_params'];
    const oldSql = fsSync.readFileSync(SCHEMA, 'utf8').split('\n')
      .filter(line => !newer.some(c => line.startsWith(`  ${c} `)))
      .join('\n');
    execFileSync(BIN.client, ['--no-defaults', '-S', socket, '-uroot', 'abcfold_old'], { input: oldSql });
    await pool.query(
      "INSERT INTO abcfold_jobs (owner_id, job_number, name, status, models_selected, output_dir, input_json_filename, input_json, abcfold_command, sbatch_script) VALUES (1, 1, 'old job', 'COMPLETED', 'alphafold3', '/w', 'in.json', '{}', 'abcfold', '#!/bin/bash')"
    );
    const columns = async () => (await pool.query("SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = 'abcfold_old' AND TABLE_NAME = 'abcfold_jobs'")).map(r => r.c);
    assert.ok(!(await columns()).includes('queued_at'), 'precondition: the old table has no queued_at');
    await assert.rejects(pool.query("INSERT INTO abcfold_jobs (owner_id, job_number, name, queued_at, models_selected, output_dir, input_json_filename, input_json, abcfold_command, sbatch_script) VALUES (1, 2, 'x', NOW(3), 'a', '/w', 'i', '{}', 'a', 'b')"), /Unknown column 'queued_at'/);

    const first = await ensureSchema(pool, { log: quiet });
    assert.deepStrictEqual(first.added.sort(), newer.map(c => `abcfold_jobs.${c}`).sort());
    assert.deepStrictEqual(first.skipped, []);
    assert.strictEqual(first.error, null);
    for (const c of newer) assert.ok((await columns()).includes(c), `${c} now exists`);

    // existing data untouched, new columns empty
    const [row] = await pool.query("SELECT name, status, queued_at, run_params FROM abcfold_jobs WHERE name = 'old job'");
    assert.deepStrictEqual([row.name, row.status, row.queued_at, row.run_params], ['old job', 'COMPLETED', null, null]);
    // the insert that failed in production now works
    await pool.query("INSERT INTO abcfold_jobs (owner_id, job_number, name, run_name, status, queued_at, run_params, models_selected, output_dir, input_json_filename, input_json, abcfold_command, sbatch_script) VALUES (1, 2, 'new', 'new', 'queued', NOW(3), '{}', 'a', '/w', 'i', '{}', 'a', 'b')");

    // running it again (or two processes at once) changes nothing and does not fail
    const again = await Promise.all([ensureSchema(pool, { log: quiet }), ensureSchema(pool, { log: quiet })]);
    for (const r of again) assert.deepStrictEqual([r.added, r.skipped, r.error], [[], [], null]);
  } finally {
    await pool.end();
    const cleanup = newPool();
    await cleanup.query('DROP DATABASE IF EXISTS abcfold_old');
    await cleanup.end();
  }
});

test('ensureSchema: a database that is not reachable is reported, never thrown', opts, async () => {
  const { ensureSchema } = require('../backend/services/ensureSchema'); // eslint-disable-line global-require
  const r = await ensureSchema({ getConnection: async () => { throw new Error('no database'); } }, { log: { log() {}, warn() {}, error() {} } });
  assert.strictEqual(r.error, 'no database');
});

test('ensureSchema: the exact production shape - queued_at missing, the other new columns carrying core\'s literal \'NULL\' default and text - is repaired', opts, async () => {
  const { ensureSchema } = require('../backend/services/ensureSchema'); // eslint-disable-line global-require
  const quiet = { log() {}, warn() {}, error() {} };
  const admin = newPool();
  await admin.query('DROP DATABASE IF EXISTS abcfold_prod');
  await admin.query('CREATE DATABASE abcfold_prod');
  await admin.end();
  const mariadb = require('mariadb'); // eslint-disable-line global-require
  const pool = mariadb.createPool({ socketPath: socket, user: 'root', database: 'abcfold_prod', connectionLimit: 4, bigIntAsNumber: true, insertIdAsNumber: true });
  try {
    const newer = ['run_name', 'failure_reason', 'exit_code', 'queued_at', 'run_params'];
    const oldSql = fsSync.readFileSync(SCHEMA, 'utf8').split('\n')
      .filter(line => !newer.some(c => line.startsWith(`  ${c} `)))
      .join('\n');
    execFileSync(BIN.client, ['--no-defaults', '-S', socket, '-uroot', 'abcfold_prod'], { input: oldSql });
    const base = "owner_id, job_number, name, status, models_selected, output_dir, input_json_filename, input_json, abcfold_command, sbatch_script";
    const rest = "'alphafold3', '/w', 'in.json', '{}', 'abcfold', '#!/bin/bash'";
    await pool.query(`INSERT INTO abcfold_jobs (${base}) VALUES (1, 1, 'job one', 'COMPLETED', ${rest}), (1, 2, 'job two', 'FAILED', ${rest})`);
    // what core's schema sync left behind: ADD COLUMN ... DEFAULT 'NULL' (the datetime one failed)
    await pool.query("ALTER TABLE abcfold_jobs ADD COLUMN run_name VARCHAR(255) NULL DEFAULT 'NULL', ADD COLUMN failure_reason TEXT NULL DEFAULT 'NULL', ADD COLUMN exit_code VARCHAR(20) NULL DEFAULT 'NULL', ADD COLUMN run_params LONGTEXT NULL DEFAULT 'NULL'");
    await pool.query("UPDATE abcfold_jobs SET failure_reason = 'real reason' WHERE name = 'job two'");

    const r = await ensureSchema(pool, { log: quiet });
    assert.deepStrictEqual(r.added, ['abcfold_jobs.queued_at']);
    assert.deepStrictEqual(r.repaired.sort(), ['abcfold_jobs.exit_code', 'abcfold_jobs.failure_reason', 'abcfold_jobs.run_name', 'abcfold_jobs.run_params']);
    const rows = await pool.query('SELECT name, run_name, failure_reason, exit_code, run_params FROM abcfold_jobs ORDER BY id');
    assert.deepStrictEqual([rows[0].run_name, rows[0].failure_reason, rows[0].exit_code, rows[0].run_params], [null, null, null, null]);
    assert.strictEqual(rows[1].failure_reason, 'real reason', 'a real value is kept');
    // a row inserted without those columns now gets real NULLs, not the text
    await pool.query(`INSERT INTO abcfold_jobs (${base}) VALUES (1, 3, 'job three', 'draft', ${rest})`);
    const [three] = await pool.query("SELECT run_name, failure_reason, exit_code, run_params FROM abcfold_jobs WHERE name = 'job three'");
    assert.deepStrictEqual(Object.values(three), [null, null, null, null]);
    // a second start finds nothing left to do
    const again = await ensureSchema(pool, { log: quiet });
    assert.deepStrictEqual([again.added, again.repaired, again.skipped, again.error], [[], [], [], null]);
  } finally {
    await pool.end();
    const cleanup = newPool();
    await cleanup.query('DROP DATABASE IF EXISTS abcfold_prod');
    await cleanup.end();
  }
});

// ---- jobs run in Science projects --------------------------------------------

async function sql(statement, values) {
  const pool = newPool();
  try { return await pool.query(statement, values); } finally { await pool.end(); }
}
const items = slurm => Object.fromEntries([...slurm.science.items.entries()].map(([k, v]) => [k, `${v.title} | ${v.status}`]));
const dueNow = () => sql('UPDATE abcfold_jobs SET project_item_retry_at = NULL').then(() => sql('UPDATE abcfold_item_removals SET retry_at = NULL'));

test('projects: a job needs a project the user can write that is not archived; nothing is created otherwise', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  const backend = await startBackend(slurm);
  try {
    const attempt = async (user, projectId) => backend.call(user, 'POST', '/jobs', { ...jobBody('x'), projectId });
    for (const [user, projectId, status, message] of [
      [1, undefined, 400, /Choose a project/],
      [1, 'abc', 400, /Choose a project/],
      [2, 2, 403, /only read/],
      [1, 3, 409, /archived/],
      [1, 42, 403, /do not have access/],
      [1, TEMPLATE_ID, 409, /template only holds older work/]
    ]) {
      const res = await attempt(user, projectId);
      assert.strictEqual(res.status, status, `user ${user}, project ${projectId}`);
      assert.match(res.body.error, message);
    }
    // administrators and developers have write on the template too: still no new jobs in it
    slurm.science.projects.get(TEMPLATE_ID).grants[1] = 'write';
    const asAdmin = await attempt(1, TEMPLATE_ID);
    assert.strictEqual(asAdmin.status, 409);
    assert.match(asAdmin.body.error, /template only holds older work/);
    slurm.science.mode = 'unavailable';
    assert.strictEqual((await attempt(1, 1)).status, 503);
    assert.strictEqual((await backend.rows()).length, 0);
    assert.strictEqual(slurm.submissions.length, 0);
  } finally { await backend.stop(); }
});

test('projects: a job is registered as an item of its project, and its status follows - also with no browser', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  const backend = await startBackend(slurm);
  try {
    const job = (await backend.call(1, 'POST', '/jobs', jobBody('my fold'))).body;
    assert.strictEqual(job.project_id, 1);
    await eventually(async () => items(slurm)[`1:${job.id}`] === 'J1 my fold | SUBMITTED', 'registered');
    const sent = slurm.science.items.get(`1:${job.id}`);
    assert.deepStrictEqual([sent.item_type, sent.item_id, sent.link], ['job', String(job.id), '/dashboard?tab=abcfold']);
    assert.strictEqual(JSON.parse((await sql('SELECT run_params FROM abcfold_jobs'))[0].run_params).projectId, 1, 'kept for Clone/Resubmit');

    // nothing queued behind it: the timer still re-reads running project jobs now and then
    slurm.finish(job.slurm_job_id);
    for (let i = 0; i < 10; i++) await backend.ticker.tick();
    assert.strictEqual(items(slurm)[`1:${job.id}`], 'J1 my fold | COMPLETED');
    // up to date: further ticks send Science nothing
    const calls = slurm.science.calls.length;
    await backend.ticker.tick();
    assert.strictEqual(slurm.science.calls.length, calls);
  } finally { await backend.stop(); }
});

test('projects: Science being down never stops a job; the item is registered later, retries spaced out', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  const backend = await startBackend(slurm);
  try {
    slurm.science.mode = 'down';
    const job = (await backend.call(1, 'POST', '/jobs', jobBody('a'))).body;
    assert.strictEqual(job.status, 'SUBMITTED');
    await eventually(async () => (await sql('SELECT project_item_retry_at FROM abcfold_jobs'))[0].project_item_retry_at !== null, 'retry noted');
    const calls = slurm.science.calls.length;
    await backend.ticker.tick();
    assert.strictEqual(slurm.science.calls.length, calls, 'not retried before it is due');
    slurm.science.mode = 'up';
    await dueNow();
    await backend.ticker.tick();
    assert.strictEqual(items(slurm)[`1:${job.id}`], 'J1 a | SUBMITTED');
  } finally { await backend.stop(); }
});

test('projects: write access is checked again when a queued job is sent', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  const backend = await startBackend(slurm);
  try {
    const first = (await backend.call(2, 'POST', '/jobs', jobBody('first'))).body;
    await backend.call(2, 'POST', '/jobs', jobBody('second'));
    slurm.finish(first.slurm_job_id);
    slurm.science.mode = 'unavailable';
    await backend.ticker.tick();
    assert.strictEqual(byName(await backend.rows(), 'second').status, 'queued', 'core cannot decide: wait');
    slurm.science.mode = 'up';
    slurm.science.projects.get(1).grants[2] = 'read';
    await backend.ticker.tick();
    const second = byName(await backend.rows(), 'second');
    assert.strictEqual(second.status, 'draft', 'really refused: not sent');
    assert.match(second.failure_reason, /only read/);
    assert.strictEqual(slurm.submissions.length, 1);
  } finally { await backend.stop(); }
});

test('projects: old jobs move into the Project template under a neutral title; queued ones without a project still run', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  const backend = await startBackend(slurm);
  try {
    const old = `INSERT INTO abcfold_jobs (owner_id, job_number, name, status, queued_at, models_selected, output_dir, input_json_filename, input_json, abcfold_command, sbatch_script, script_built) VALUES (?, ?, ?, ?, ?, 'alphafold3', ?, 'i.json', '{}', 'abcfold i.json output -a --model_params ${MODELS}', '#!/bin/bash', 1)`;
    const dir = n => path.join(tmp, 'ws', 'old', String(n));
    await sql(old, [1, 1, 'secret protein name', 'COMPLETED', null, dir(1)]);
    await sql(old, [1, 2, 'waiting', 'queued', new Date(), dir(2)]);
    await sql(old, [2, 1, 'other users', 'FAILED', null, dir(3)]);

    // Science without the template routes yet: nothing is lost, tried again later
    slurm.science.templateMissing = true;
    await backend.ticker.tick();
    assert.deepStrictEqual((await sql('SELECT project_id FROM abcfold_jobs')).map(r => r.project_id), [null, null, null]);
    assert.strictEqual(byName(await backend.rows(), 'waiting').status, 'SUBMITTED', 'a queued job without a project still runs');

    slurm.science.templateMissing = false;
    await dueNow();
    await backend.ticker.tick();
    const rows = await sql('SELECT id, project_id, in_template FROM abcfold_jobs ORDER BY id');
    assert.deepStrictEqual(rows.map(r => [r.project_id, r.in_template]), [[99, 1], [99, 1], [99, 1]]);
    assert.strictEqual(slurm.science.items.size, 3);
    for (const item of slurm.science.items.values()) {
      assert.match(item.title, /^ABCFold job \d+$/, 'no private job name in the template');
    }
    assert.deepStrictEqual([...slurm.science.items.values()].map(i => i.created_by).sort(), [1, 1, 2]);

    // still the owner's own jobs, labelled with the template
    const list = await listOf(backend, 2);
    assert.deepStrictEqual(list.map(j => [j.name, j.project.title]), [['other users', 'Project template']]);

    // nobody can write the template: running one again needs a real project
    const id = rows[0].id;
    const refused = await backend.call(1, 'POST', `/jobs/${id}/submit`, { ...jobBody('again'), projectId: undefined });
    assert.strictEqual(refused.status, 400);
    const moved = await backend.call(1, 'POST', `/jobs/${id}/submit`, { ...jobBody('again'), projectId: 2 });
    assert.strictEqual(moved.status, 200);
    await eventually(async () => slurm.science.items.has(`2:${id}`) && !slurm.science.items.has(`99:${id}`), 'moved out of the template');
  } finally { await backend.stop(); }
});

test('projects: moving or deleting a job removes its old item, retried if Science is down', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  const backend = await startBackend(slurm);
  try {
    const job = (await backend.call(1, 'POST', '/jobs', jobBody('a'))).body;
    await eventually(async () => slurm.science.items.has(`1:${job.id}`), 'registered');
    slurm.finish(job.slurm_job_id);
    await backend.call(1, 'GET', `/jobs/${job.id}/status`);
    const again = await backend.call(1, 'POST', `/jobs/${job.id}/submit`, { ...jobBody('a'), projectId: 2 });
    assert.strictEqual(again.status, 200);
    await eventually(async () => slurm.science.items.has(`2:${job.id}`) && !slurm.science.items.has(`1:${job.id}`), 'moved');

    slurm.finish(again.body.slurm_job_id);
    await backend.call(1, 'GET', `/jobs/${job.id}/status`);
    await eventually(async () => (await sql('SELECT project_item_state FROM abcfold_jobs'))[0].project_item_state === '2:COMPLETED', 'status sent');
    slurm.science.mode = 'down';
    assert.strictEqual((await backend.call(1, 'DELETE', `/jobs/${job.id}`)).status, 200);
    await eventually(async () => (await sql('SELECT retry_at FROM abcfold_item_removals')).some(r => r.retry_at !== null), 'removal pending');
    slurm.science.mode = 'up';
    await dueNow();
    await backend.ticker.tick();
    assert.strictEqual(slurm.science.items.size, 0);
    assert.strictEqual((await sql('SELECT * FROM abcfold_item_removals')).length, 0);
  } finally { await backend.stop(); }
});

test('projects: a job in a project the user can no longer read is not shown; "cannot tell" is an error, not an empty list', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  const backend = await startBackend(slurm);
  try {
    const kept = (await backend.call(2, 'POST', '/jobs', jobBody('kept'))).body;
    assert.deepStrictEqual((await listOf(backend, 2))[0].project, { id: 1, number: 'P-0001', title: 'Shared' });
    delete slurm.science.projects.get(1).grants[2];
    assert.deepStrictEqual(await listOf(backend, 2), []);
    for (const [method, route] of [['GET', ''], ['GET', '/status'], ['GET', '/files'], ['GET', '/download?file=submit.sh'], ['POST', '/download-ticket'], ['POST', '/report-ticket']]) {
      assert.strictEqual((await backend.call(2, method, `/jobs/${kept.id}${route}`)).status, 404, `${method} ${route}`);
    }
    slurm.science.mode = 'unavailable';
    assert.strictEqual((await backend.call(2, 'GET', '/jobs')).status, 503);
    assert.strictEqual((await backend.call(2, 'GET', `/jobs/${kept.id}`)).status, 503);
  } finally { await backend.stop(); }
});

test('the script and the input file name are the server\'s own: what a caller sends for them is ignored', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  const backend = await startBackend(slurm);
  const sent = { scriptContent: '#!/bin/bash\necho from-the-caller', inputJsonFilename: '../../../../escaped.json' };
  const scriptOf = async id => (await backend.call(1, 'GET', `/jobs/${id}`)).body;
  try {
    const made = await backend.call(1, 'POST', '/jobs', { ...jobBody('own'), ...sent });
    assert.strictEqual(made.status, 201, JSON.stringify(made.body));
    const queued = await backend.call(1, 'POST', '/jobs', jobBody('waits'));
    const again = await backend.call(1, 'POST', `/jobs/${queued.body.id}/submit`, { ...jobBody('waits'), ...sent });
    assert.strictEqual(again.status, 200, JSON.stringify(again.body));
    for (const id of [made.body.id, queued.body.id]) {
      const job = await scriptOf(id);
      assert.ok(!job.sbatch_script.includes('from-the-caller'), job.sbatch_script);
      assert.match(job.input_json_filename, /^(own|waits)-\d+\.input\.json$/);
      assert.ok(job.sbatch_script.includes(job.input_json_filename));
    }
    assert.strictEqual(fsSync.existsSync(path.join(tmp, 'escaped.json')), false);
  } finally {
    await backend.stop();
  }
});

test('a field that is not what a script can take is refused, and nothing is created', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  const backend = await startBackend(slurm);
  try {
    for (const extra of [{ ligandCcd: 'ATP; id' }, { ligandSmiles: '$(id)\n' }, { ligandChain: 'A B' }, { customTemplatePath: '/etc/hostname' }, { models: ['toString'] }]) {
      const res = await backend.call(1, 'POST', '/jobs', { ...jobBody('bad'), ...extra });
      assert.strictEqual(res.status, 400, `${JSON.stringify(extra)}: ${JSON.stringify(res.body)}`);
    }
    // no local database set up on this server
    assert.strictEqual((await backend.call(1, 'POST', '/jobs', { ...jobBody('bad'), mmseqs2: false })).status, 400);
    for (const bad of [{ env_name: 'x; id' }, { default_partition: 'gpu\n#SBATCH --uid=0' }, { default_mem: '$(id)' }, { default_time: '1 2' }, { slurm_mail_type: 'END\nid' }]) {
      const res = await backend.call(1, 'PUT', '/settings', bad);
      assert.strictEqual(res.status, 400, `${JSON.stringify(bad)}: ${JSON.stringify(res.body)}`);
    }
    assert.deepStrictEqual(await backend.rows(), []);
    assert.strictEqual(slurm.submissions.length, 0);
  } finally {
    await backend.stop();
  }
});

test('a job queued before the server built the scripts is not sent', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  const backend = await startBackend(slurm);
  try {
    const first = await backend.call(1, 'POST', '/jobs', jobBody('first'));
    const old = await backend.call(1, 'POST', '/jobs', jobBody('old'));
    const pool = newPool();
    await pool.query('UPDATE abcfold_jobs SET script_built = 0 WHERE id = ?', [old.body.id]);
    await pool.end();
    slurm.finish(first.body.slurm_job_id, 'COMPLETED');
    await backend.call(1, 'GET', `/jobs/${first.body.id}/status`);
    await eventually(async () => statusOf(await listOf(backend, 1), 'old') === 'draft', 'old job refused');
    assert.strictEqual(slurm.submissions.length, 1);
  } finally {
    await backend.stop();
  }
});

test('a job is never written, or deleted, through a linked folder', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  const backend = await startBackend(slurm);
  const workspace = path.join(tmp, 'ws', '1');
  const victim = path.join(tmp, 'victim');
  try {
    await fs.rm(workspace, { recursive: true, force: true });
    await fs.mkdir(path.join(victim, 'J1'), { recursive: true });
    await fs.writeFile(path.join(victim, 'J1', 'keep.txt'), 'keep');
    await fs.mkdir(workspace, { recursive: true });
    await fs.symlink(victim, path.join(workspace, 'module-ABCFold'));

    const res = await backend.call(1, 'POST', '/jobs', jobBody('linked'));
    assert.strictEqual(res.status, 502, JSON.stringify(res.body));
    assert.strictEqual(slurm.submissions.length, 0);
    assert.deepStrictEqual(await fs.readdir(path.join(victim, 'J1')), ['keep.txt']);

    const gone = await backend.call(1, 'DELETE', `/jobs/${res.body.job.id}`);
    assert.strictEqual(gone.status, 502, JSON.stringify(gone.body));
    assert.deepStrictEqual(await fs.readdir(path.join(victim, 'J1')), ['keep.txt']);

    // once the folder is a real one again, both work
    await fs.rm(path.join(workspace, 'module-ABCFold'));
    assert.strictEqual((await backend.call(1, 'DELETE', `/jobs/${res.body.job.id}`)).status, 200);
  } finally {
    await backend.stop();
    await fs.rm(workspace, { recursive: true, force: true });
  }
});

test('homo-oligomer: the copies are in the input, the job record, job.json and the list; wrong counts create nothing', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  const backend = await startBackend(slurm);
  try {
    const body = {
      ...jobBody('oligomer'),
      sequences: [{ id: 'A', type: 'protein', sequence: 'MKTAYIAKQR' }, { id: 'B', type: 'ligand', smiles: 'CCO' }, { id: 'C', type: 'protein', sequence: 'GGGG' }],
      models: ['alphafold3', 'boltz', 'chai1', 'protenix'],
      copies: 4
    };

    // refused: nothing is created, and the preview refuses the same
    for (const bad of [0, 51, -1, 2.5, 'many', '1e1']) {
      for (const [route, payload] of [['/jobs', { ...body, copies: bad }], ['/jobs/preview', { ...body, copies: bad }]]) {
        const res = await backend.call(1, 'POST', route, payload);
        assert.strictEqual(res.status, 400, `${route} copies ${JSON.stringify(bad)}: ${JSON.stringify(res.body)}`);
        assert.match(res.body.error, /1 to 50/);
      }
    }
    const noProtein = await backend.call(1, 'POST', '/jobs', { ...body, sequences: [{ id: 'B', type: 'ligand', smiles: 'CCO' }], copies: 2 });
    assert.strictEqual(noProtein.status, 400);
    assert.deepStrictEqual(await listOf(backend, 1), []);

    const preview = await backend.call(1, 'POST', '/jobs/preview', body);
    assert.strictEqual(preview.status, 200);
    assert.deepStrictEqual(JSON.parse(preview.body.inputJson).sequences[0].protein.id, ['A', 'B', 'C', 'D']);

    const made = await backend.call(1, 'POST', '/jobs', body);
    assert.strictEqual(made.status, 201, JSON.stringify(made.body));
    assert.strictEqual(made.body.homo_copies, 4);
    const sent = (await backend.call(1, 'GET', `/jobs/${made.body.id}`)).body;
    const input = JSON.parse(sent.input_json);
    assert.deepStrictEqual(input.sequences.map(e => (e.protein || e.ligand).id), [['A', 'B', 'C', 'D'], 'E', 'F']);
    assert.deepStrictEqual(JSON.parse(await fs.readFile(path.join(sent.output_dir, sent.input_json_filename), 'utf8')), input, 'the file the engines read');
    assert.strictEqual(JSON.parse(await fs.readFile(path.join(sent.output_dir, 'job.json'), 'utf8')).copies, 4);
    assert.strictEqual((await listOf(backend, 1))[0].homo_copies, 4);

    // an ordinary job is one copy; a resubmit changes the number
    const plain = await backend.call(1, 'POST', '/jobs', jobBody('plain'));
    assert.strictEqual(plain.body.homo_copies, 1);
    const again = await backend.call(1, 'POST', `/jobs/${plain.body.id}/submit`, { ...jobBody('plain'), copies: '3' });
    assert.strictEqual(again.status, 200, JSON.stringify(again.body));
    assert.strictEqual(again.body.homo_copies, 3);
    assert.deepStrictEqual(JSON.parse(again.body.input_json).sequences[0].protein.id, ['A', 'B', 'C']);
    const refused = await backend.call(1, 'POST', `/jobs/${plain.body.id}/submit`, { ...jobBody('plain'), copies: 99 });
    assert.strictEqual(refused.status, 400);
    assert.strictEqual((await backend.call(1, 'GET', `/jobs/${plain.body.id}`)).body.homo_copies, 3, 'a refused change leaves the job alone');
  } finally {
    await backend.stop();
  }
});

test('shared MSA library: only a site that sets it up gets it, and the job\'s report is kept on the job', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  const backend = await startBackend(slurm);
  try {
    const plain = (await backend.call(1, 'POST', '/jobs', { ...jobBody('plain'), mmseqs2: true })).body;
    const without = (await backend.call(1, 'GET', `/jobs/${plain.id}`)).body;
    assert.strictEqual(without.msa_config, null);
    assert.ok(!without.sbatch_script.includes('msa_library'));
    assert.deepStrictEqual((await backend.call(1, 'GET', `/jobs/${plain.id}/msa`)).body, { usesLibrary: false, report: null, method: 'mmseqs2' });
    slurm.finish(plain.slurm_job_id);
    await backend.call(1, 'GET', `/jobs/${plain.id}/status`);

    const library = path.join(tmp, 'library');
    await fs.mkdir(library, { recursive: true });
    backend.coreApi.getModuleConfig = () => ({ LIBRARY_DIR: library });
    const made = await backend.call(1, 'POST', '/jobs', { ...jobBody('shared'), mmseqs2: true });
    assert.strictEqual(made.status, 201, JSON.stringify(made.body));
    const job = (await backend.call(1, 'GET', `/jobs/${made.body.id}`)).body;
    const stem = job.input_json_filename.replace(/\.input\.json$/, '');
    assert.ok(job.sbatch_script.includes(`  abcfold ${stem}.msa.json output -a`), job.sbatch_script);
    assert.ok(job.sbatch_script.includes(`  abcfold ${stem}.input.json output -a --mmseqs2`), job.sbatch_script);
    // ABCFold makes output/ itself and refuses one that exists
    assert.ok(!/mkdir/.test(job.sbatch_script), job.sbatch_script);
    // the folder is on every abcfold line the script can run, the library branch included
    const abcfoldLines = job.sbatch_script.split('\n').filter(line => /^\s+abcfold /.test(line));
    assert.strictEqual(abcfoldLines.length, 2);
    for (const line of abcfoldLines) assert.match(line, inModels());
    const config = JSON.parse(await fs.readFile(path.join(job.output_dir, 'msa_config.json'), 'utf8'));
    assert.deepStrictEqual([config.library, config.search, config.prepared], [library, 'mmseqs2', `${stem}.msa.json`]);
    assert.match(await fs.readFile(path.join(job.output_dir, 'msa_library.py'), 'utf8'), /def prepare/);

    // the job says what it reused; the app keeps it
    await fs.writeFile(path.join(job.output_dir, 'msa_sources.json'),
      JSON.stringify({ used: true, search: 'mmseqs2', chains: [{ ids: ['A'], length: 10, source: 'library', set: 'UP1', extra: 1 }] }));
    slurm.finish(job.slurm_job_id);
    await backend.call(1, 'GET', `/jobs/${job.id}/status`);
    const seen = (await backend.call(1, 'GET', `/jobs/${job.id}/msa`)).body;
    assert.deepStrictEqual([seen.usesLibrary, seen.report.chains[0].source, seen.report.chains[0].extra], [true, 'library', undefined]);
    await fs.rm(path.join(job.output_dir, 'msa_sources.json'));
    assert.strictEqual((await backend.call(1, 'GET', `/jobs/${job.id}/msa`)).body.report.chains[0].set, 'UP1', 'the stored copy');
    assert.strictEqual((await backend.call(3, 'GET', `/jobs/${job.id}/msa`)).status, 404, 'not in the project');

    // running it again starts a fresh record
    const again = await backend.call(1, 'POST', `/jobs/${job.id}/submit`, { ...jobBody('shared'), mmseqs2: true });
    assert.strictEqual(again.status, 200, JSON.stringify(again.body));
    assert.strictEqual(again.body.msa_sources, null);

    // a file outside the user's folders is refused
    const outside = path.join(tmp, 'outside.a3m');
    await fs.writeFile(outside, '>q\nMKTAYIAKQR\n');
    const withMsa = file => ({ ...jobBody('given'), sequences: [{ id: 'A', type: 'protein', sequence: 'MKTAYIAKQR', unpairedMsaPath: file }] });
    const refused = await backend.call(1, 'POST', '/jobs', withMsa(outside));
    assert.strictEqual(refused.status, 400, JSON.stringify(refused.body));
    assert.match(refused.body.error, /inside your own workspace/);
    const own = path.join(tmp, 'ws', '1', 'features.a3m');
    await fs.writeFile(own, '>q\nMKTAYIAKQR\n');
    const taken = await backend.call(1, 'POST', '/jobs', withMsa(own));
    assert.ok(taken.status === 201, JSON.stringify(taken.body));
    assert.match(taken.body.msa_config, /unpairedMsaPath/);
  } finally {
    await backend.stop();
  }
});

test('shutting down: no queued job is sent and nothing is written; it goes out after the restart', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  const backend = await startBackend(slurm);
  try {
    const first = (await backend.call(1, 'POST', '/jobs', jobBody('first'))).body;
    await backend.call(1, 'POST', '/jobs', jobBody('second'));
    slurm.finish(first.slurm_job_id);
    backend.coreApi.isShuttingDown = () => true;
    assert.deepStrictEqual(await backend.ticker.tick(), { skipped: 'shutting down' });
    await backend.call(1, 'POST', '/jobs', jobBody('third')); // a request advances the queue too
    const second = byName(await backend.rows(), 'second');
    assert.strictEqual(second.status, 'queued');
    assert.strictEqual(second.failure_reason, null);
    assert.strictEqual(slurm.submissions.length, 1);

    backend.coreApi.isShuttingDown = () => false;
    await backend.ticker.tick();
    assert.strictEqual(byName(await backend.rows(), 'second').status, 'SUBMITTED');
  } finally { await backend.stop(); }
});

test('shutting down: core\'s handler waits for the pass under way, then no timer is left', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  const backend = await startBackend(slurm);
  try {
    const first = (await backend.call(1, 'POST', '/jobs', jobBody('first'))).body;
    await backend.call(1, 'POST', '/jobs', jobBody('second'));
    slurm.finish(first.slurm_job_id);
    const handlers = [];
    backend.coreApi.onShutdown = fn => handlers.push(fn);
    backend.ticker.start();
    assert.strictEqual(handlers.length, 1);
    const pass = backend.ticker.tick();
    await handlers[0]({ reason: 'test' });
    assert.strictEqual(byName(await backend.rows(), 'second').status, 'SUBMITTED');
    await pass;
  } finally { await backend.stop(); }
});

test('diagnosis: a failed job shows its settings, state and log tails, without server paths, and changes nothing', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  const backend = await startBackend(slurm);
  try {
    const job = (await backend.call(1, 'POST', '/jobs', jobBody('broken'))).body;
    const [row] = await backend.coreApi.pool.query('SELECT output_dir FROM abcfold_jobs WHERE id = ?', [job.id]);
    await fs.mkdir(row.output_dir, { recursive: true });
    await fs.writeFile(path.join(row.output_dir, 'slurm.err'), `INFO start\nERROR - Model parameters directory not found: None\nlooked in ${row.output_dir}/output\n`);
    await fs.writeFile(path.join(row.output_dir, 'slurm.out'), 'SUBMIT\nPENDING\nRUNNING\n');
    slurm.finish(job.slurm_job_id, 'FAILED', '1:0');

    const res = await backend.call(1, 'GET', `/jobs/${job.id}/diagnosis`);
    assert.strictEqual(res.status, 200);
    const d = res.body;
    assert.strictEqual(d.job.name, 'broken');
    assert.strictEqual(d.slurm.state, 'FAILED');
    assert.strictEqual(d.slurm.exitCode, '1:0');
    assert.match(d.logs.stderr, /Model parameters directory not found: None/);
    assert.match(d.logs.stderr, /looked in <job folder>\/output/);
    assert.match(d.logs.stdout, /RUNNING/);
    assert.ok(Array.isArray(d.settings.models) && d.settings.models.length > 0);
    assert.ok(d.settings.sequences.length > 0);
    assert.match(d.command, /^abcfold /);
    // nothing of this server's folders, and no script, in the answer
    const text = JSON.stringify(d);
    assert.ok(!text.includes(tmp), 'no server path');
    assert.ok(!text.includes('#!/bin/bash'), 'no script');
    // read-only: the saved state was not touched by asking
    const [after] = await backend.coreApi.pool.query('SELECT status, failure_reason, exit_code FROM abcfold_jobs WHERE id = ?', [job.id]);
    assert.strictEqual(after.status, 'SUBMITTED');
    assert.strictEqual(after.failure_reason, null);
  } finally { await backend.stop(); }
});

test('diagnosis: the owner, the project\'s readers and administrators may ask about a job', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  const backend = await startBackend(slurm);
  try {
    const job = (await backend.call(1, 'POST', '/jobs', jobBody('mine'))).body;
    assert.strictEqual((await backend.call(3, 'GET', `/jobs/${job.id}/diagnosis`)).status, 404);
    assert.strictEqual((await backend.call(2, 'GET', `/jobs/${job.id}/diagnosis`)).status, 200);
    assert.strictEqual((await backend.call(9, 'GET', `/jobs/${job.id}/diagnosis`)).status, 200);
    assert.strictEqual((await backend.call(1, 'GET', `/jobs/${job.id}/diagnosis`)).status, 200);
    assert.strictEqual((await backend.call(1, 'GET', '/jobs/99999/diagnosis')).status, 404);
  } finally { await backend.stop(); }
});

test('administrators and developers see every user\'s jobs, with the owner\'s name; someone outside the project none', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  const backend = await startBackend(slurm);
  try {
    slurm.science.projects.get(1).grants[9] = 'write';
    const one = (await backend.call(1, 'POST', '/jobs', jobBody('ada-job'))).body;
    const twoId = (await backend.call(2, 'POST', '/jobs', jobBody('other-job'))).body.id;
    const nine = await backend.call(9, 'POST', '/jobs', jobBody('admin-job'));
    assert.ok(nine.status < 300, JSON.stringify(nine.body));

    // someone who is in no project: nothing of anybody else's
    assert.deepStrictEqual(await listOf(backend, 3), []);
    assert.strictEqual((await backend.call(3, 'GET', `/jobs/${twoId}`)).status, 404);

    // an administrator: everyone's, each with its owner
    const all = await listOf(backend, 9);
    assert.deepStrictEqual(all.map(j => j.name).sort(), ['ada-job', 'admin-job', 'other-job']);
    const byName = name => all.find(j => j.name === name);
    assert.strictEqual(byName('ada-job').owner_name, 'Ada Lovelace (user1)');
    assert.strictEqual(byName('other-job').owner_name, 'user2');
    assert.strictEqual(byName('ada-job').mine, false);
    assert.strictEqual(byName('admin-job').mine, true);

    // every read of another user's job works for them, and not for an outsider
    const detail = await backend.call(9, 'GET', `/jobs/${one.id}`);
    assert.strictEqual(detail.status, 200);
    assert.strictEqual(detail.body.owner_name, 'Ada Lovelace (user1)');
    assert.strictEqual(detail.body.mine, false);
    for (const [method, route] of [['GET', '/status'], ['GET', '/files'], ['GET', '/msa'], ['GET', '/scores'], ['GET', '/diagnosis'], ['POST', '/download-ticket'], ['POST', '/report-ticket']]) {
      const res = await backend.call(9, method, `/jobs/${one.id}${route}`);
      // (a job with no report says so with a 404 of its own)
      assert.notStrictEqual(res.body && res.body.error, 'Job not found', `administrator ${method} ${route}: ${JSON.stringify(res.body)}`);
      assert.strictEqual((await backend.call(3, method, `/jobs/${one.id}${route}`)).body.error, 'Job not found', `user 3 ${method} ${route}`);
    }
    assert.strictEqual((await backend.call(9, 'GET', `/jobs/${one.id}/status`)).status, 200);

    // and they change it too: the job stays its owner's, built in their workspace
    const rows = async id => (await backend.rows()).find(r => r.id === id);
    slurm.finish((await rows(one.id)).slurm_job_id);
    await backend.call(9, 'GET', `/jobs/${one.id}/status`);
    const again = await backend.call(9, 'POST', `/jobs/${one.id}/submit`, jobBody('ada-job'));
    assert.strictEqual(again.status, 200, JSON.stringify(again.body));
    assert.strictEqual(again.body.owner_id, 1);
    assert.strictEqual(again.body.owner_name, 'Ada Lovelace (user1)');
    assert.strictEqual(again.body.mine, false);
    assert.ok(again.body.output_dir.startsWith(path.join(tmp, 'ws', '1') + path.sep), again.body.output_dir);
    // the script carries the owner's address, not the administrator's
    const script = (await backend.call(9, 'GET', `/jobs/${one.id}`)).body.sbatch_script;
    assert.match(script, /--mail-user=u1@example\.org/);
    // a job waiting in the owner's queue: staff can take it out, then delete it
    const waiting = (await backend.call(1, 'POST', '/jobs', jobBody('waiting-job'))).body;
    assert.strictEqual(waiting.status, 'queued');
    const cancelled = await backend.call(9, 'POST', `/jobs/${waiting.id}/cancel`);
    assert.strictEqual(cancelled.status, 200, JSON.stringify(cancelled.body));
    assert.strictEqual(cancelled.body.status, 'CANCELLED');
    // a third user still cannot touch any of them
    for (const [method, route] of [['POST', '/submit'], ['POST', '/cancel'], ['DELETE', '']]) {
      assert.strictEqual((await backend.call(2, method, `/jobs/${waiting.id}${route}`, jobBody('x'))).status, 404, `${method} ${route}`);
    }
    assert.strictEqual((await backend.call(9, 'DELETE', `/jobs/${waiting.id}`)).status, 200);
    assert.strictEqual(await rows(waiting.id), undefined);
    // a job still waiting in the queue can be deleted straight away
    const queued = (await backend.call(1, 'POST', '/jobs', jobBody('queued-job'))).body;
    assert.strictEqual(queued.status, 'queued');
    assert.strictEqual((await backend.call(9, 'DELETE', `/jobs/${queued.id}`)).status, 200);
    assert.strictEqual(await rows(queued.id), undefined);
    // an owner who may no longer write in the project is not made to run there
    slurm.finish((await rows(one.id)).slurm_job_id);
    await backend.call(9, 'GET', `/jobs/${one.id}/status`);
    slurm.science.projects.get(1).grants[1] = 'read';
    const refused = await backend.call(9, 'POST', `/jobs/${one.id}/submit`, jobBody('ada-job'));
    assert.strictEqual(refused.status, 403, JSON.stringify(refused.body));
    assert.match(refused.body.error, /owner/);
  } finally { await backend.stop(); }
});

// the project owner's folder, for someone who may write there
const ownerStorage = (slurm, coreApi, owners, state = {}) => {
  coreApi.getProjectWorkspace = async (userOrId, projectId) => {
    const userId = typeof userOrId === 'object' ? userOrId.id : userOrId;
    const ownerId = owners[projectId];
    const no = reason => ({ active: false, path: null, reason, owner_id: ownerId, owner_label: 'Ada Lovelace', can_write: reason !== 'no_access' });
    if (state.reason) return no(state.reason);
    if (!slurm.science.access(userId, projectId).can_write) return no('no_access');
    return { active: true, path: path.join(tmp, 'ws', String(ownerId)), reason: null, owner_id: ownerId, owner_label: 'Ada Lovelace', can_write: true };
  };
};

test('a job in a project is written to the project owner\'s folder; a member needs no storage', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  const backend = await startBackend(slurm);
  try {
    slurm.science.projects.get(1).grants[2] = 'write';
    ownerStorage(slurm, backend.coreApi, { 1: 1 });
    // the member has no storage of their own
    const own = backend.coreApi.getUserWorkspacePath;
    backend.coreApi.getUserWorkspacePath = async user => (user.id === 2 ? { active: false, path: null, reason: 'forbidden' } : own(user));

    const made = await backend.call(2, 'POST', '/jobs', jobBody('member-job'));
    assert.strictEqual(made.status, 201, JSON.stringify(made.body));
    assert.strictEqual(made.body.output_dir, path.join(tmp, 'ws', '1', 'module-ABCFold', 'project-1-U2-J1'));
    await fs.access(path.join(made.body.output_dir, 'submit.sh'));
    assert.strictEqual(slurm.submissions[slurm.submissions.length - 1].projectId, 1);

    // the owner's own job keeps the plain folder
    const mine = await backend.call(1, 'POST', '/jobs', jobBody('owner-job'));
    assert.strictEqual(mine.body.output_dir, path.join(tmp, 'ws', '1', 'module-ABCFold', 'J1'));

    // a custom template is a file of one's own: none without storage
    const custom = await backend.call(2, 'POST', '/jobs', { ...jobBody('custom'), templates: true, customTemplatePath: 'x.cif' });
    assert.strictEqual(custom.status, 400, JSON.stringify(custom.body));
  } finally { await backend.stop(); }
});

test('project storage: the owner without storage, or core unable to say, is told plainly; no owner sent keeps one\'s own folder', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  const backend = await startBackend(slurm);
  try {
    const state = { reason: 'forbidden' };
    ownerStorage(slurm, backend.coreApi, { 1: 1 }, state);
    const refused = await backend.call(1, 'POST', '/jobs', jobBody('a'));
    assert.strictEqual(refused.status, 503, JSON.stringify(refused.body));
    assert.match(refused.body.error, /project owner \(Ada Lovelace\) has no storage/);
    state.reason = 'unavailable';
    assert.strictEqual((await backend.call(1, 'POST', '/jobs', jobBody('b'))).status, 503);
    state.reason = 'no_owner';
    const made = await backend.call(1, 'POST', '/jobs', jobBody('c'));
    assert.strictEqual(made.status, 201, JSON.stringify(made.body));
    assert.strictEqual(made.body.output_dir, path.join(tmp, 'ws', '1', 'module-ABCFold', 'J1'));
  } finally { await backend.stop(); }
});

test('a job made before is moved to the project owner\'s folder when it is resubmitted', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  const backend = await startBackend(slurm);
  try {
    slurm.science.projects.get(1).grants[2] = 'write';
    const before = (await backend.call(2, 'POST', '/jobs', jobBody('old'))).body;
    assert.strictEqual(before.output_dir, path.join(tmp, 'ws', '2', 'module-ABCFold', 'J1'));
    slurm.finish(before.slurm_job_id);
    await backend.call(2, 'GET', `/jobs/${before.id}/status`);
    ownerStorage(slurm, backend.coreApi, { 1: 1 });
    const again = await backend.call(2, 'POST', `/jobs/${before.id}/submit`, jobBody('old'));
    assert.strictEqual(again.status, 200, JSON.stringify(again.body));
    assert.strictEqual(again.body.output_dir, path.join(tmp, 'ws', '1', 'module-ABCFold', 'project-1-U2-J1'));
    await assert.rejects(fs.access(before.output_dir));
  } finally { await backend.stop(); }
});

test('everyone who can read a project sees its jobs and results, read members included, and changes none', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  const backend = await startBackend(slurm);
  try {
    slurm.science.projects.get(1).grants[2] = 'read';
    const job = (await backend.call(1, 'POST', '/jobs', jobBody('shared'))).body;
    await fs.mkdir(path.join(job.output_dir, 'output'), { recursive: true });
    await fs.writeFile(path.join(job.output_dir, 'output', 'model.cif'), 'data_model');

    const seen = await listOf(backend, 2);
    assert.deepStrictEqual(seen.map(j => [j.name, j.owner_name, j.mine]), [['shared', 'Ada Lovelace (user1)', false]]);
    const detail = await backend.call(2, 'GET', `/jobs/${job.id}`);
    assert.deepStrictEqual([detail.status, detail.body.mine], [200, false]);
    // the files come from the folder recorded on the job, not the reader's own
    const files = await backend.call(2, 'GET', `/jobs/${job.id}/files`);
    assert.ok(files.body.includes('output/model.cif'), JSON.stringify(files.body));
    assert.strictEqual((await backend.call(2, 'GET', `/jobs/${job.id}/download?file=output/model.cif`)).status, 200);
    for (const route of ['/status', '/msa', '/scores', '/diagnosis']) {
      assert.strictEqual((await backend.call(2, 'GET', `/jobs/${job.id}${route}`)).status, 200, route);
    }
    assert.strictEqual((await backend.call(2, 'POST', `/jobs/${job.id}/download-ticket`)).status, 200);
    assert.strictEqual((await backend.call(2, 'POST', `/jobs/${job.id}/report-ticket`)).body.error, 'No report for this job');
    for (const [method, route] of [['POST', '/submit'], ['POST', '/cancel'], ['DELETE', '']]) {
      assert.strictEqual((await backend.call(2, method, `/jobs/${job.id}${route}`, jobBody('x'))).status, 404, `${method} ${route}`);
    }

    // a job with no project is its maker's alone
    await backend.coreApi.pool.query('UPDATE abcfold_jobs SET project_id = NULL WHERE id = ?', [job.id]);
    assert.deepStrictEqual(await listOf(backend, 2), []);
    assert.strictEqual((await backend.call(2, 'GET', `/jobs/${job.id}`)).status, 404);
    // and no longer a member, no longer seen
    await backend.coreApi.pool.query('UPDATE abcfold_jobs SET project_id = 1 WHERE id = ?', [job.id]);
    delete slurm.science.projects.get(1).grants[2];
    assert.deepStrictEqual(await listOf(backend, 2), []);
    assert.strictEqual((await backend.call(2, 'GET', `/jobs/${job.id}/files`)).status, 404);
  } finally { await backend.stop(); }
});

test('diagnosis: a job that is still queued says so', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  const backend = await startBackend(slurm);
  try {
    await backend.call(1, 'POST', '/jobs', jobBody('first'));
    const second = (await backend.call(1, 'POST', '/jobs', jobBody('second'))).body;
    const d = (await backend.call(1, 'GET', `/jobs/${second.id}/diagnosis`)).body;
    assert.strictEqual(d.job.status, 'queued');
    assert.match(d.job.stage, /^queued/);
    assert.strictEqual(d.slurm, null);
    assert.strictEqual(d.logs.stderrEmpty, true);
  } finally { await backend.stop(); }
});

// ---- the model parameters folder is a setting in Setup ------------------------

const commandOf = async (backend, id) => (await backend.coreApi.pool.query('SELECT abcfold_command FROM abcfold_jobs WHERE id = ?', [id]))[0].abcfold_command;

test('model parameters: every job uses the folder set in Setup', opts, async () => {
  await resetTables();
  const backend = await startBackend(fakeSlurm());
  try {
    const job = (await backend.call(1, 'POST', '/jobs', jobBody('with folder'))).body;
    assert.match(await commandOf(backend, job.id), inModels());
    assert.ok(!/mkdir/.test((await backend.rows())[0].sbatch_script));
    // the Setup preview shows it too
    const settings = (await backend.call(1, 'GET', '/settings')).body;
    assert.match(settings.sbatchPreview, inModels());
  } finally { await backend.stop(); }
});

test('model parameters: the older server setting is used only while Setup has none', opts, async () => {
  await resetTables();
  const backend = await startBackend(fakeSlurm());
  try {
    await backend.coreApi.pool.query('DELETE FROM abcfold_site_settings');
    const oldFolder = path.join(tmp, 'old-env-folder');
    await fs.mkdir(oldFolder, { recursive: true });
    await fs.writeFile(path.join(oldFolder, 'af3.bin'), 'x');
    backend.coreApi.getModuleConfig = () => ({ MODEL_PARAMS: oldFolder });
    const job = (await backend.call(1, 'POST', '/jobs', jobBody('from server'))).body;
    assert.match(await commandOf(backend, job.id), new RegExp(`--model_params '${oldFolder}'`));
    await backend.coreApi.pool.query("REPLACE INTO abcfold_site_settings (setting_key, setting_value) VALUES ('model_params', ?)", [MODELS]);
    const next = (await backend.call(1, 'POST', '/jobs', jobBody('from setup'))).body;
    assert.match(await commandOf(backend, next.id), inModels());
  } finally { await backend.stop(); }
});

test('model parameters: with no folder anywhere an AlphaFold 3 job is refused before it is created or sent', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  const backend = await startBackend(slurm);
  try {
    await backend.coreApi.pool.query('DELETE FROM abcfold_site_settings');
    backend.coreApi.getModuleConfig = () => ({ DATABASE_DIR: '/databases' });
    // searching the local database (no --mmseqs2): ABCFold wants the folder
    const refused = await backend.call(1, 'POST', '/jobs', { ...jobBody('no folder'), mmseqs2: false });
    assert.strictEqual(refused.status, 503);
    assert.strictEqual(refused.body.error, 'The model parameters folder is not set in Setup; ask an administrator.');
    assert.deepStrictEqual(await backend.rows(), []);
    assert.strictEqual(slurm.submissions.length, 0);
    // so is a job using the MSA library: its script runs ABCFold without --mmseqs2 too
    const library = path.join(tmp, 'library-needs-folder');
    await fs.mkdir(library, { recursive: true });
    backend.coreApi.getModuleConfig = () => ({ LIBRARY_DIR: library });
    assert.strictEqual((await backend.call(1, 'POST', '/jobs', { ...jobBody('library'), mmseqs2: true })).status, 503);
    // a plain --mmseqs2 job never needed it
    backend.coreApi.getModuleConfig = () => ({});
    const plain = await backend.call(1, 'POST', '/jobs', { ...jobBody('plain'), mmseqs2: true });
    assert.strictEqual(plain.status, 201, JSON.stringify(plain.body));
    // a job without AlphaFold 3 does not need it
    backend.coreApi.getModuleConfig = () => ({ DATABASE_DIR: '/databases' });
    const other = await backend.call(1, 'POST', '/jobs', { ...jobBody('boltz only'), models: ['boltz'], mmseqs2: false });
    assert.strictEqual(other.status, 201);
    // the preview still shows the script
    assert.strictEqual((await backend.call(1, 'POST', '/jobs/preview', jobBody('look'))).status, 200);
  } finally { await backend.stop(); }
});

test('model parameters: a queued job made without the folder is not sent, and says what to do', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  const backend = await startBackend(slurm);
  try {
    await backend.call(1, 'POST', '/jobs', jobBody('first'));
    const second = (await backend.call(1, 'POST', '/jobs', jobBody('second'))).body;
    const third = (await backend.call(1, 'POST', '/jobs', jobBody('third'))).body;
    const setCommand = (id, command) => backend.coreApi.pool.query('UPDATE abcfold_jobs SET abcfold_command = ? WHERE id = ?', [command, id]);
    // second: searches without --mmseqs2 and has no folder; third: plain --mmseqs2, which never needed it
    await setCommand(second.id, 'abcfold in.json output -a --database /databases');
    await setCommand(third.id, 'abcfold in.json output -a --mmseqs2');
    slurm.finish([...slurm.jobs.keys()][0]);
    await backend.ticker.tick();
    const row = (await backend.rows()).find(r => r.id === second.id);
    assert.strictEqual(row.status, 'draft');
    assert.match(row.failure_reason, /model parameters folder was set in Setup\. Use Resubmit or Rerun/);
    assert.strictEqual(slurm.submissions.length, 1);
    await backend.ticker.tick();
    assert.strictEqual((await backend.rows()).find(r => r.id === third.id).status, 'SUBMITTED');
  } finally { await backend.stop(); }
});

test('model parameters: a folder with no model file (or gone) is refused before sending, and Setup says so', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  const backend = await startBackend(slurm);
  try {
    backend.coreApi.getModuleConfig = () => ({ DATABASE_DIR: '/databases' });
    const empty = path.join(tmp, 'empty-models');
    await fs.mkdir(empty, { recursive: true });
    for (const [folder, text] of [[empty, /does not hold the AlphaFold 3 model file/], [path.join(tmp, 'gone'), /does not exist on the server/]]) {
      await backend.coreApi.pool.query("REPLACE INTO abcfold_site_settings (setting_key, setting_value) VALUES ('model_params', ?)", [folder]);
      const refused = await backend.call(1, 'POST', '/jobs', { ...jobBody('no model'), mmseqs2: false });
      assert.strictEqual(refused.status, 503);
      assert.match(refused.body.error, text);
      assert.strictEqual(slurm.submissions.length, 0);
      assert.match((await backend.call(9, 'GET', '/settings')).body.modelParams.problem, text);
      assert.match((await backend.call(1, 'GET', '/settings')).body.modelParams.problem, text);
    }
    assert.deepStrictEqual(await backend.rows(), []);
    // a plain --mmseqs2 job never needed it
    assert.strictEqual((await backend.call(1, 'POST', '/jobs', { ...jobBody('plain'), mmseqs2: true })).status, 201);
    // the folder put right: jobs go again
    await backend.coreApi.pool.query("REPLACE INTO abcfold_site_settings (setting_key, setting_value) VALUES ('model_params', ?)", [MODELS]);
    assert.strictEqual((await backend.call(1, 'POST', '/jobs', { ...jobBody('fine'), mmseqs2: false })).status, 201);
    assert.strictEqual((await backend.call(9, 'GET', '/settings')).body.modelParams.problem, null);
  } finally { await backend.stop(); }
});

test('model parameters: a queued job waits, with the reason, while its folder holds no model', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  const backend = await startBackend(slurm);
  try {
    await backend.call(1, 'POST', '/jobs', jobBody('first'));
    const second = (await backend.call(1, 'POST', '/jobs', jobBody('second'))).body;
    await backend.coreApi.pool.query('UPDATE abcfold_jobs SET abcfold_command = ? WHERE id = ?',
      [`abcfold in.json output -a --database /databases --model_params '${MODELS}'`, second.id]);
    const moved = path.join(tmp, 'models-moved');
    await fs.rename(MODELS, moved);
    try {
      slurm.finish([...slurm.jobs.keys()][0]);
      await backend.ticker.tick();
      let row = (await backend.rows()).find(r => r.id === second.id);
      assert.strictEqual(row.status, 'queued');
      assert.match(row.failure_reason, /^Waiting to be sent to Slurm: The model parameters folder set in Setup does not exist/);
      assert.strictEqual(slurm.submissions.length, 1);
    } finally { await fs.rename(moved, MODELS); }
    await backend.ticker.tick();
    assert.strictEqual((await backend.rows()).find(r => r.id === second.id).status, 'SUBMITTED');
  } finally { await backend.stop(); }
});

test('model parameters: only administrators and developers change it, and it must be a full path', opts, async () => {
  await resetTables();
  const backend = await startBackend(fakeSlurm());
  try {
    assert.strictEqual((await backend.call(1, 'PUT', '/site-settings', { modelParams: '/x/y' })).status, 403);
    for (const bad of ['relative/path', 'models', '/a\nb', `/${'x'.repeat(600)}`]) {
      const res = await backend.call(9, 'PUT', '/site-settings', { modelParams: bad });
      assert.strictEqual(res.status, 400, bad);
    }
    const saved = await backend.call(9, 'PUT', '/site-settings', { modelParams: `  ${MODELS}/  ` });
    assert.strictEqual(saved.status, 200);
    assert.strictEqual(saved.body.modelParams.value, MODELS);
    // an ordinary user learns only that it is set, never the folder
    const asUser = (await backend.call(1, 'GET', '/settings')).body.modelParams;
    assert.deepStrictEqual(asUser, { problem: null, set: true, source: 'setup', canEdit: false, value: null, serverValue: null });
    const asAdmin = (await backend.call(9, 'GET', '/settings')).body.modelParams;
    assert.strictEqual(asAdmin.canEdit, true);
    assert.strictEqual(asAdmin.value, MODELS);
    // empty clears it
    const cleared = await backend.call(9, 'PUT', '/site-settings', { modelParams: '' });
    assert.strictEqual(cleared.body.modelParams.set, false);
  } finally { await backend.stop(); }
});

// ---- the daily report (coreApi.registerDailyReport) ----

const { dailyReport, GRAPH_DAYS } = require('../backend/services/dailyReport');
const { refreshJobStatus, backgroundActor } = require('../backend/services/queueWorker');

// The day `back` days ago, as core hands it over.
function reportPeriod(back = 0) {
  const from = new Date();
  from.setHours(0, 0, 0, 0);
  from.setDate(from.getDate() - back);
  const to = new Date(from);
  to.setDate(to.getDate() + 1);
  const two = n => String(n).padStart(2, '0');
  return { day: `${from.getFullYear()}-${two(from.getMonth() + 1)}-${two(from.getDate())}`, from, to };
}

test('daily report: finished, failed and waiting, failed ones listed, predictions per day', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  const backend = await startBackend(slurm);
  try {
    assert.strictEqual(await dailyReport(backend.coreApi, reportPeriod()), null, 'nothing to say');

    const first = (await backend.call(1, 'POST', '/jobs', jobBody('first'))).body;
    await backend.call(1, 'POST', '/jobs', jobBody('second'));
    await backend.call(1, 'POST', '/jobs', jobBody('third'));
    slurm.finish(first.slurm_job_id, 'FAILED', '1:0');
    await backend.ticker.tick();
    const second = (await backend.rows()).find(r => r.name === 'second');
    slurm.finish(second.slurm_job_id);
    await backend.ticker.tick();

    const report = await dailyReport(backend.coreApi, reportPeriod());
    const day = reportPeriod().day.split('-').reverse().join('/');
    assert.strictEqual(report.sentence, `ABCFold on ${day}: 1 prediction finished, 1 failed; 1 waiting now.`);
    assert.strictEqual(report.light, 'watch');
    assert.deepStrictEqual(report.needs, [{
      text: 'Prediction J1 failed (FAILED)',
      link: { label: 'Open the job', path: `/dashboard?tab=abcfold&job=${first.id}` }
    }]);
    assert.strictEqual(report.graph.labels.length, GRAPH_DAYS);
    assert.strictEqual(report.graph.labels[GRAPH_DAYS - 1], reportPeriod().day);
    assert.strictEqual(report.graph.series[0].values[GRAPH_DAYS - 1], 3);

    // the day before: nothing ended then
    const before = await dailyReport(backend.coreApi, reportPeriod(1));
    assert.match(before.sentence, /: 0 predictions finished, 0 failed; 1 waiting now\.$/);
    assert.strictEqual(before.light, 'ok');
    assert.deepStrictEqual(before.needs, []);
  } finally { await backend.stop(); }
});

test('daily report: Slurm\'s own end time counts, a requeued job is no failure, an old ended job is not dated today', opts, async () => {
  await resetTables();
  const slurm = fakeSlurm();
  const backend = await startBackend(slurm);
  try {
    const created = (await backend.call(1, 'POST', '/jobs', jobBody('only'))).body;
    const conn = await backend.coreApi.pool.getConnection();
    try {
      const job = async () => (await conn.query('SELECT * FROM abcfold_jobs WHERE id = ?', [created.id]))[0];
      const refresh = async answer => {
        const actor = { ...backgroundActor(backend.coreApi, 1), slurm: async () => ({ ok: true, status: 200, data: answer }) };
        await refreshJobStatus(actor, conn, await job());
      };
      const threeDaysAgo = Math.floor(reportPeriod(3).from.getTime() / 1000) + 3600;

      await refresh({ state: 'NODE_FAIL', endedAt: threeDaysAgo });
      assert.strictEqual((await dailyReport(backend.coreApi, reportPeriod(3))).needs.length, 1);
      assert.strictEqual(await dailyReport(backend.coreApi, reportPeriod()), null);

      // Slurm runs it again: no longer ended
      await refresh({ state: 'PENDING', endedAt: null });
      assert.strictEqual((await job()).ended_at, null);
      assert.match((await dailyReport(backend.coreApi, reportPeriod(3))).sentence, /0 failed; 1 waiting now/);

      // a job that had ended before end times were kept, looked at again today
      await conn.query("UPDATE abcfold_jobs SET status = 'FAILED', ended_at = NULL WHERE id = ?", [created.id]);
      await refresh({ state: 'FAILED' });
      assert.strictEqual((await job()).ended_at, null);
    } finally { conn.release(); }
  } finally { await backend.stop(); }
});
