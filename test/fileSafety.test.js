// Nothing outside a job's own folder may be served through ABCFold. A job's
// owner chooses what their job script does, so the folder can hold links to
// any file the backend can read - and the folder itself, or output/, can be
// swapped for such a link. Also: the report is the job's own HTML, so it must
// never run with the application's origin.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFileSync, spawnSync } = require('child_process');
const express = require('express');
const buildRouter = require('../backend/routes/abcfoldRoutes');
const { describeFailure } = require('../backend/services/failureReason');
const { mintDownloadTicket } = require('../backend/services/downloadTickets');

const SECRET = 'TOP-SECRET-VALUE';

async function setup() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'abcfold-safety-'));
  // what must never be reachable: a folder outside every job
  const secret = path.join(dir, 'backend');
  await fs.mkdir(path.join(secret, 'J4', 'output'), { recursive: true });
  for (const file of ['.env', 'J4/.env', 'J4/output/.env']) await fs.writeFile(path.join(secret, file), `${SECRET}\n`);
  await fs.writeFile(path.join(secret, 'index.html'), `ABCFold ${SECRET}`);

  const root = path.join(dir, 'ws', 'module-ABCFold');
  const make = async n => {
    const job = path.join(root, `J${n}`);
    await fs.mkdir(path.join(job, 'output', '.plots'), { recursive: true });
    await fs.writeFile(path.join(job, 'output', 'index.html'), '<html>ABCFold report</html>');
    await fs.writeFile(path.join(job, 'output', '.plots', 'p.js'), 'plot()');
    await fs.writeFile(path.join(job, 'submit.sh'), 'sbatch');
    return job;
  };
  // J1: links inside an ordinary job folder
  const one = await make(1);
  await fs.symlink(path.join(secret, '.env'), path.join(one, 'leak'));
  await fs.symlink(secret, path.join(one, 'dirleak'));
  await fs.symlink(path.join(secret, '.env'), path.join(one, 'output', 'leak'));
  await fs.symlink('submit.sh', path.join(one, 'inside'));
  // J2: output/ gets swapped for a link later
  const two = await make(2);
  // J4: the job folder itself is a link
  await fs.symlink(path.join(secret, 'J4'), path.join(root, 'J4'));
  // J5: the folder holding the job folders is a link
  const otherRoot = path.join(dir, 'ws2', 'module-ABCFold');
  await fs.mkdir(path.dirname(otherRoot), { recursive: true });
  await fs.symlink(secret, otherRoot);

  const jobs = [
    { id: 1, folder: one },
    { id: 2, folder: two },
    { id: 4, folder: path.join(root, 'J4') },
    { id: 5, folder: path.join(otherRoot, 'J4') }
  ].map(j => ({ id: j.id, owner_id: 1, job_number: j.id, name: `job ${j.id}`, output_dir: j.folder }));
  const coreApi = {
    authenticateToken: (req, res, next) => { req.user = { id: 1 }; next(); },
    requirePage: () => (req, res, next) => next(),
    pool: {
      getConnection: async () => ({
        query: async (sql, params) => jobs.filter(j => String(j.id) === String(params[0])),
        release: () => {}
      })
    }
  };
  const app = express();
  // stands in for the headers an application sets on all its responses
  app.use((req, res, next) => {
    res.setHeader('Content-Security-Policy', "default-src 'self'");
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    next();
  });
  app.use('/api/abcfold', buildRouter(coreApi));
  const server = await new Promise(resolve => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api/abcfold`;
  const done = async () => { server.close(); await fs.rm(dir, { recursive: true, force: true }); };
  return { dir, secret, root, base, done, one, two };
}

function request(method, url) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('latin1') }));
    });
    req.on('error', reject);
    req.end();
  });
}

const download = (base, id, file) => request('GET', `${base}/jobs/${id}/download?file=${encodeURIComponent(file)}`);

async function refused(promise, what) {
  const res = await promise;
  assert.ok(!res.body.includes(SECRET), `${what} gave away the outside file (status ${res.status})`);
  assert.ok(res.status >= 400, `${what}: expected a refusal, got ${res.status}`);
}

async function reportTicket(base, id) {
  const res = await request('POST', `${base}/jobs/${id}/report-ticket`);
  assert.strictEqual(res.status, 200, res.body);
  return JSON.parse(res.body).ticket;
}

test('single downloads never follow a link out of the job folder', async () => {
  const s = await setup();
  try {
    await refused(download(s.base, 1, 'leak'), 'a linked file');
    await refused(download(s.base, 1, 'dirleak/.env'), 'a file under a linked folder');
    await refused(download(s.base, 4, '.env'), 'a job folder that is a link');
    await refused(download(s.base, 5, '.env'), 'a linked folder above the job folder');
    const ok = await download(s.base, 1, 'submit.sh');
    assert.strictEqual(ok.body, 'sbatch');
    assert.match(ok.headers['content-disposition'], /^attachment; filename="submit.sh"$/);
    assert.strictEqual(ok.headers['x-content-type-options'], 'nosniff');
    assert.strictEqual((await download(s.base, 1, 'inside')).body, 'sbatch', 'a link that stays inside still works');
    assert.strictEqual((await download(s.base, 1, 'output')).status, 404, 'a folder is not a file');
  } finally {
    await s.done();
  }
});

test('the file list and "Download all" show nothing from outside the job folder', async () => {
  const s = await setup();
  try {
    const list = JSON.parse((await request('GET', `${s.base}/jobs/1/files`)).body);
    assert.deepStrictEqual(list, ['output/.plots/p.js', 'output/index.html', 'submit.sh']);
    for (const id of [4, 5]) {
      const res = await request('GET', `${s.base}/jobs/${id}/files`);
      assert.ok(!res.body.includes('.env'), `job ${id} listed outside files: ${res.body}`);
      await refused(request('GET', `${s.base}/jobs/${id}/download-all/${mintDownloadTicket(id)}`), `the zip of job ${id}`);
    }
  } finally {
    await s.done();
  }
});

test('the report serves only real files of output/', async () => {
  const s = await setup();
  try {
    const one = await reportTicket(s.base, 1);
    await refused(request('GET', `${s.base}/jobs/1/report/${one}/leak`), 'a linked report file');
    await refused(request('GET', `${s.base}/jobs/1/report/${one}/..%2Fsubmit.sh`), 'an encoded slash');
    await refused(request('GET', `${s.base}/jobs/1/report/${one}/..%2F..%2F..%2F..%2Fbackend%2F.env`), 'encoded slashes');
    const asset = await request('GET', `${s.base}/jobs/1/report/${one}/.plots/p.js`);
    assert.strictEqual(asset.body, 'plot()');
    assert.match(asset.headers['content-type'], /javascript/);

    // output/ swapped for a link after the ticket was made
    const two = await reportTicket(s.base, 2);
    await fs.rm(path.join(s.two, 'output'), { recursive: true });
    await fs.symlink(s.secret, path.join(s.two, 'output'));
    await refused(request('GET', `${s.base}/jobs/2/report/${two}/.env`), 'a linked output/');
    await refused(request('POST', `${s.base}/jobs/2/report-ticket`), 'a ticket for a linked output/');
  } finally {
    await s.done();
  }
});

test('the report page is sandboxed: it never gets the application\'s origin', async () => {
  const s = await setup();
  try {
    const ticket = await reportTicket(s.base, 1);
    const res = await request('GET', `${s.base}/jobs/1/report/${ticket}/index.html`);
    assert.strictEqual(res.status, 200);
    assert.match(res.headers['content-type'], /^text\/html/);
    const csp = res.headers['content-security-policy'];
    assert.match(csp, /^sandbox /);
    assert.match(csp, /allow-scripts/);
    assert.ok(!/allow-same-origin|allow-popups-to-escape-sandbox|allow-top-navigation|allow-forms/.test(csp), csp);
    assert.strictEqual(res.headers['x-content-type-options'], 'nosniff');
    assert.strictEqual(res.headers['referrer-policy'], 'no-referrer');
    // a sandboxed page is "cross-origin" to its own files
    assert.strictEqual(res.headers['cross-origin-resource-policy'], 'cross-origin');
    assert.strictEqual(res.headers['access-control-allow-origin'], '*');
    assert.strictEqual(res.headers['access-control-allow-credentials'], undefined);
    const head = await request('HEAD', `${s.base}/jobs/1/report/${ticket}/index.html`);
    assert.strictEqual(head.status, 200);
    assert.strictEqual(head.body, '');
    const frame = await fs.readFile(path.join(__dirname, '..', 'frontend', 'components', 'ResultsTab.js'), 'utf8');
    const sandbox = /<iframe[^>]* sandbox="([^"]*)"/.exec(frame)[1];
    assert.ok(!/allow-same-origin|allow-popups-to-escape-sandbox/.test(sandbox), sandbox);
  } finally {
    await s.done();
  }
});

test('a linked slurm.err is never quoted as the reason a job failed', async () => {
  const s = await setup();
  try {
    await fs.symlink(path.join(s.secret, '.env'), path.join(s.one, 'slurm.err'));
    const linked = await describeFailure(s.one, { state: 'FAILED', exitCode: '1:0' });
    assert.ok(!linked.reason.includes(SECRET), linked.reason);
    const viaFolder = await describeFailure(path.join(s.root, 'J4'), { state: 'FAILED' });
    assert.ok(!viaFolder.reason.includes(SECRET), viaFolder.reason);
  } finally {
    await s.done();
  }
});

test('a named pipe in a job folder is refused, not waited on', { skip: spawnSync('mkfifo', ['--version']).status !== 0 && 'needs mkfifo', timeout: 5000 }, async () => {
  const s = await setup();
  try {
    execFileSync('mkfifo', [path.join(s.one, 'slurm.err')]);
    assert.match((await describeFailure(s.one, { state: 'FAILED' })).reason, /empty or missing/);
    assert.strictEqual((await download(s.base, 1, 'slurm.err')).status, 404);
  } finally {
    await s.done();
  }
});
