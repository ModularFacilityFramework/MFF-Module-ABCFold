// "Download all" through the real router, with a fake coreApi and database:
// who may mint a ticket, what the ticketed link serves, and that the link
// refuses everything else. The archive is checked with Python's zipfile.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { execFileSync, spawnSync } = require('child_process');
const express = require('express');
const buildRouter = require('../backend/routes/abcfoldRoutes');
const { mintDownloadTicket } = require('../backend/services/downloadTickets');

const havePython = spawnSync('python3', ['--version']).status === 0;

// Two users, two jobs. user 1 owns job 11 (a real folder), user 2 owns job 22.
async function setup() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'abcfold-route-'));
  const job11 = path.join(dir, 'J1');
  await fs.mkdir(path.join(job11, 'output', 'seed-1'), { recursive: true });
  await fs.writeFile(path.join(job11, 'submit.sh'), 'sbatch');
  await fs.writeFile(path.join(job11, 'output', 'seed-1', 'model.cif'), 'data_x\n'.repeat(2000));
  await fs.writeFile(path.join(job11, 'output', 'big.bin'), crypto.randomBytes(200000));
  await fs.symlink('/etc/hostname', path.join(job11, 'escape'));
  const job22 = path.join(dir, 'J2');
  await fs.mkdir(job22);
  await fs.writeFile(path.join(job22, 'secret.txt'), 'other user');
  const job33 = path.join(dir, 'J3');
  await fs.mkdir(job33);
  await fs.writeFile(path.join(job33, 'submit.sh'), 'sbatch');
  const jobs = [
    { id: 11, owner_id: 1, job_number: 1, name: 'my test', run_name: 'my_test', output_dir: job11 },
    { id: 22, owner_id: 2, job_number: 1, name: 'other', run_name: 'other', output_dir: job22 },
    // created before run_name existed: run_name is NULL
    { id: 33, owner_id: 1, job_number: 3, name: 'my test', run_name: null, output_dir: job33 },
    { id: 44, owner_id: 1, job_number: 4, name: null, run_name: null, output_dir: job33 }
  ];
  const pagesDenied = new Set();
  const coreApi = {
    authenticateToken: (req, res, next) => {
      const user = { 'Bearer one': { id: 1 }, 'Bearer two': { id: 2 } }[req.headers.authorization];
      if (!user) return res.status(401).json({ error: 'no token' });
      req.user = user;
      next();
    },
    isAdministrator: () => false,
    requirePage: page => (req, res, next) => (pagesDenied.has(page) ? res.status(403).json({ error: 'page' }) : next()),
    pool: {
      getConnection: async () => ({
        query: async (sql, params) => {
          assert.match(sql, /FROM abcfold_jobs/);
          const owned = sql.includes('owner_id = ?');
          const rows = jobs.filter(j => String(j.id) === String(params[0]) && (!owned || j.owner_id === params[1]));
          return rows;
        },
        release: () => {}
      })
    }
  };
  const app = express();
  app.use('/api/abcfold', buildRouter(coreApi));
  const server = await new Promise(resolve => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api/abcfold`;
  return { dir, base, server, pagesDenied };
}

function request(method, url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('mint a ticket as the owner, then download the whole folder as one zip', async () => {
  const { dir, base, server } = await setup();
  try {
    const minted = await request('POST', `${base}/jobs/11/download-ticket`, { Authorization: 'Bearer one' });
    assert.strictEqual(minted.status, 200);
    const { ticket } = JSON.parse(minted.body);
    assert.match(ticket, /^[0-9a-f]{48}$/);

    // No login header on the archive link - the ticket is the credential.
    const head = await request('HEAD', `${base}/jobs/11/download-all/${ticket}`);
    assert.strictEqual(head.status, 200);
    assert.strictEqual(head.headers['content-type'], 'application/zip');
    assert.strictEqual(head.headers['content-disposition'], 'attachment; filename="J1-my_test.zip"');

    const got = await request('GET', `${base}/jobs/11/download-all/${ticket}`);
    assert.strictEqual(got.status, 200);
    assert.strictEqual(got.headers['content-length'], undefined, 'streamed, not buffered to a known length');
    assert.match(got.headers['transfer-encoding'], /chunked/);

    if (havePython) {
      const file = path.join(dir, 'got.zip');
      await fs.writeFile(file, got.body);
      const listing = JSON.parse(execFileSync('python3', ['-c', `
import sys, zipfile, json
z = zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None
print(json.dumps(sorted(z.namelist())))`, file], { encoding: 'utf8' }));
      assert.deepStrictEqual(listing, [
        'J1-my_test/output/big.bin',
        'J1-my_test/output/seed-1/model.cif',
        'J1-my_test/submit.sh'
      ]); // folder structure kept; the symlink "escape" is not in it
    }
  } finally {
    server.close();
    await fs.rm(dir, { recursive: true });
  }
});

test('same access checks as the single downloads when minting', async () => {
  const { dir, base, server, pagesDenied } = await setup();
  try {
    // not logged in
    assert.strictEqual((await request('POST', `${base}/jobs/11/download-ticket`)).status, 401);
    // someone else's job is "not found", never revealed
    assert.strictEqual((await request('POST', `${base}/jobs/11/download-ticket`, { Authorization: 'Bearer two' })).status, 404);
    assert.strictEqual((await request('POST', `${base}/jobs/22/download-ticket`, { Authorization: 'Bearer one' })).status, 404);
    // the Results page is required
    pagesDenied.add('results');
    assert.strictEqual((await request('POST', `${base}/jobs/11/download-ticket`, { Authorization: 'Bearer one' })).status, 403);
  } finally {
    server.close();
    await fs.rm(dir, { recursive: true });
  }
});

test('the archive link refuses unknown tickets, another job\'s ticket, and expired tickets', async () => {
  const { dir, base, server } = await setup();
  try {
    assert.strictEqual((await request('GET', `${base}/jobs/11/download-all/${'0'.repeat(48)}`)).status, 401);
    const ticketForJob22 = mintDownloadTicket(22);
    assert.strictEqual((await request('GET', `${base}/jobs/11/download-all/${ticketForJob22}`)).status, 401);
    const expired = mintDownloadTicket(11, Date.now() - 10 * 60 * 1000);
    assert.strictEqual((await request('GET', `${base}/jobs/11/download-all/${expired}`)).status, 401);
    const fine = mintDownloadTicket(22);
    const got = await request('GET', `${base}/jobs/22/download-all/${fine}`);
    assert.strictEqual(got.status, 200); // a valid ticket for ITS job works; the owner check is at minting
  } finally {
    server.close();
    await fs.rm(dir, { recursive: true });
  }
});

test('a job with no files yet is a clear 404, not an empty archive', async () => {
  const { dir, base, server } = await setup();
  try {
    await fs.rm(path.join(dir, 'J2'), { recursive: true });
    const res = await request('GET', `${base}/jobs/22/download-all/${mintDownloadTicket(22)}`);
    assert.strictEqual(res.status, 404);
  } finally {
    server.close();
    await fs.rm(dir, { recursive: true });
  }
});

test('a job whose run_name is NULL still downloads as J<number>-<its own name>.zip, and J<number> when it has no name', async () => {
  const { dir, base, server } = await setup();
  try {
    const old = await request('HEAD', `${base}/jobs/33/download-all/${mintDownloadTicket(33)}`);
    assert.strictEqual(old.status, 200);
    assert.strictEqual(old.headers['content-disposition'], 'attachment; filename="J3-my_test.zip"');
    const nameless = await request('HEAD', `${base}/jobs/44/download-all/${mintDownloadTicket(44)}`);
    assert.strictEqual(nameless.headers['content-disposition'], 'attachment; filename="J4.zip"');
    // and the top folder inside the archive carries the same name
    if (havePython) {
      const got = await request('GET', `${base}/jobs/33/download-all/${mintDownloadTicket(33)}`);
      const file = path.join(dir, 'old.zip');
      await fs.writeFile(file, got.body);
      const names = JSON.parse(execFileSync('python3', ['-c', 'import sys,zipfile,json; print(json.dumps(zipfile.ZipFile(sys.argv[1]).namelist()))', file], { encoding: 'utf8' }));
      assert.deepStrictEqual(names, ['J3-my_test/submit.sh']);
    }
  } finally {
    server.close();
    await fs.rm(dir, { recursive: true });
  }
});
