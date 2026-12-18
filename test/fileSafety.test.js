// Only a job's own files are served, and its report is sandboxed.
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
const { createJobFolder, removeJobFolder, OUTSIDE } = require('../backend/services/jobFiles');
const { listZipEntries } = require('../backend/services/zipStream');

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
    isAdministrator: () => false,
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
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    next();
  });
  app.use('/api/abcfold', buildRouter(coreApi));
  const server = await new Promise(resolve => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api/abcfold`;
  const done = async () => { server.close(); await fs.rm(dir, { recursive: true, force: true }); };
  return { dir, secret, root, otherRoot, jobs, base, done, one, two };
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
    // The report frames its own pages and opens others in new tabs, and a
    // sandboxed page has no origin: a framing rule makes the browser refuse
    // the inner frame, an opener policy the new tab.
    assert.ok(!/frame-ancestors/.test(csp), csp);
    const plot = await request('GET', `${s.base}/jobs/1/report/${ticket}/.plots/p.js`);
    const expired = await request('GET', `${s.base}/jobs/1/report/${'0'.repeat(48)}/index.html`);
    assert.strictEqual(expired.status, 401);
    for (const answer of [res, plot, expired]) {
      assert.strictEqual(answer.headers['x-frame-options'], undefined);
      assert.strictEqual(answer.headers['cross-origin-opener-policy'], undefined);
    }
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

test('a PAE page is sent adapted to the sandbox, with its true length', async () => {
  const s = await setup();
  try {
    const file = path.join(s.one, 'output', '.plots', 'm_pae_plot.html');
    const page = '<script defer src=".pae_viewer/standalone/js/setup.js"></script>';
    await fs.writeFile(file, page);
    const ticket = await reportTicket(s.base, 1);
    const url = `${s.base}/jobs/1/report/${ticket}/.plots/m_pae_plot.html`;
    const res = await request('GET', url);
    assert.strictEqual(res.body, page.replace('<script', '<script crossorigin="anonymous"'));
    assert.strictEqual(Number(res.headers['content-length']), res.body.length);
    assert.match(res.headers['content-security-policy'], /^sandbox /);
    const head = await request('HEAD', url);
    assert.strictEqual(head.headers['content-length'], res.headers['content-length']);
    assert.strictEqual(head.body, '');
    assert.strictEqual(await fs.readFile(file, 'utf8'), page, 'the job\'s file is not touched');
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

test('a second name for an outside file is not served either', async () => {
  const s = await setup();
  try {
    // what a hard link looks like: an ordinary file with two names
    await fs.link(path.join(s.secret, '.env'), path.join(s.one, 'output', 'hard'));
    await refused(download(s.base, 1, 'output/hard'), 'a hard link');
    const list = JSON.parse((await request('GET', `${s.base}/jobs/1/files`)).body);
    assert.ok(!list.includes('output/hard'), list.join(', '));
    const report = await reportTicket(s.base, 1);
    await refused(request('GET', `${s.base}/jobs/1/report/${report}/hard`), 'a hard link in the report');
    await fs.link(path.join(s.secret, '.env'), path.join(s.one, 'slurm.err'));
    const failure = await describeFailure(s.one, { state: 'FAILED' });
    assert.ok(!failure.reason.includes(SECRET), failure.reason);
  } finally {
    await s.done();
  }
});

test('names that could be read as a path are left out of the list', async () => {
  const s = await setup();
  try {
    await fs.writeFile(path.join(s.one, '..\\..\\evil'), 'x');
    await fs.writeFile(path.join(s.one, 'two\nlines'), 'x');
    const list = JSON.parse((await request('GET', `${s.base}/jobs/1/files`)).body);
    assert.deepStrictEqual(list, ['output/.plots/p.js', 'output/index.html', 'submit.sh']);
  } finally {
    await s.done();
  }
});

test('downloads are streamed with their size, large or empty', async () => {
  const s = await setup();
  try {
    const big = 'abcdefgh'.repeat(512 * 1024);
    await fs.writeFile(path.join(s.one, 'big.cif'), big);
    await fs.writeFile(path.join(s.one, 'empty'), '');
    const res = await download(s.base, 1, 'big.cif');
    assert.strictEqual(res.headers['content-length'], String(big.length));
    assert.strictEqual(res.headers['content-type'], 'application/octet-stream');
    assert.strictEqual(res.body, big);
    const empty = await download(s.base, 1, 'empty');
    assert.strictEqual(empty.status, 200);
    assert.strictEqual(empty.body, '');
  } finally {
    await s.done();
  }
});

test('job.json comes from the saved run parameters, not from the folder', async () => {
  const s = await setup();
  try {
    await fs.writeFile(path.join(s.one, 'job.json'), '{"name":"rewritten by the job"}');
    // an older job has no saved parameters: its own file is all there is
    assert.match((await download(s.base, 1, 'job.json')).body, /rewritten/);
    s.jobs[0].run_params = '{"name":"as submitted"}';
    assert.strictEqual((await download(s.base, 1, 'job.json')).body, '{"name":"as submitted"}');
  } finally {
    await s.done();
  }
});

test('removing a job folder never follows a link', async () => {
  const s = await setup();
  try {
    await removeJobFolder(s.one);
    await assert.rejects(fs.lstat(s.one), { code: 'ENOENT' });
    // everything its links pointed at is still there
    assert.strictEqual(await fs.readFile(path.join(s.secret, '.env'), 'utf8'), `${SECRET}\n`);
    assert.ok((await fs.stat(path.join(s.secret, 'J4', 'output', '.env'))).isFile());
    // a job folder that is a link: the link goes, not what is behind it
    await removeJobFolder(path.join(s.root, 'J4'));
    assert.ok((await fs.stat(path.join(s.secret, 'J4', '.env'))).isFile());
    await removeJobFolder(path.join(s.root, 'J99'));
    await removeJobFolder(path.join(s.root, '..', '..', 'nowhere', 'module-ABCFold', 'J1'));
    // the folder holding the jobs is a link: refused
    await assert.rejects(removeJobFolder(path.join(s.otherRoot, 'J4')), { code: OUTSIDE });
    assert.ok((await fs.stat(path.join(s.secret, 'J4', '.env'))).isFile());
  } finally {
    await s.done();
  }
});

test('a job folder is only ever made as a new, real folder', async () => {
  const s = await setup();
  try {
    const fresh = path.join(s.root, 'J7');
    await createJobFolder(fresh, [['submit.sh', 'go']]);
    assert.strictEqual(await fs.readFile(path.join(fresh, 'submit.sh'), 'utf8'), 'go');
    await assert.rejects(createJobFolder(fresh, [['submit.sh', 'again']]), { code: 'EEXIST' });
    await assert.rejects(createJobFolder(path.join(s.root, 'J4'), [['submit.sh', 'x']]), { code: 'EEXIST' });
    await assert.rejects(createJobFolder(path.join(s.otherRoot, 'J8'), [['submit.sh', 'x']]), { code: OUTSIDE });
    await assert.rejects(createJobFolder(path.join(s.root, 'J9'), [['../escape', 'x']]), { code: OUTSIDE });
    await assert.rejects(fs.lstat(path.join(s.secret, 'J8')), { code: 'ENOENT' });
    await assert.rejects(fs.lstat(path.join(s.root, 'escape')), { code: 'ENOENT' });
  } finally {
    await s.done();
  }
});

test('a folder with more files than the limit is refused', async () => {
  const s = await setup();
  try {
    await assert.rejects(listZipEntries(s.one, '', { maxFiles: 2 }), /too many files/);
  } finally {
    await s.done();
  }
});

// Permissions are not enforced for root.
const notRoot = { skip: process.getuid && process.getuid() === 0 };

test('what the server may not read is left out of the list and counted', notRoot, async () => {
  const s = await setup();
  const closed = path.join(s.one, 'closed');
  const sealed = path.join(s.one, 'sealed.cif');
  try {
    await fs.mkdir(closed);
    await fs.writeFile(path.join(closed, 'x'), 'x');
    await fs.writeFile(sealed, 'x');
    await fs.chmod(closed, 0o000);
    await fs.chmod(sealed, 0o000);
    const res = await request('GET', `${s.base}/jobs/1/files`);
    assert.strictEqual(res.status, 200, res.body);
    assert.deepStrictEqual(JSON.parse(res.body), ['output/.plots/p.js', 'output/index.html', 'submit.sh']);
    assert.strictEqual(res.headers['x-unreadable-items'], '2');
    const zip = await request('GET', `${s.base}/jobs/1/download-all/${mintDownloadTicket(1)}`);
    assert.strictEqual(zip.status, 200);
    // a folder that cannot be emptied is reported in words, with no inside paths
    await assert.rejects(removeJobFolder(s.one), err => {
      assert.match(err.message, /module-ABCFold\/J1 in your workspace could not be removed completely/);
      assert.ok(!err.message.includes('/proc/'), err.message);
      return true;
    });
  } finally {
    await fs.chmod(closed, 0o700).catch(() => {});
    await s.done();
  }
});
