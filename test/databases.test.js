// The Genetic databases tab: requests passed on to the AlphaPulldown module,
// and the words and numbers the panel shows.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const express = require('express');
const buildDatabaseRouter = require('../backend/routes/databaseRoutes');

async function server(answer, { allowed = true } = {}) {
  const calls = [];
  const coreApi = {
    authenticateToken: (req, res, next) => next(),
    requirePage: key => (req, res, next) => (allowed && key === 'databases' ? next() : res.status(403).json({ message: 'no' })),
    callModule: async (token, target, method, route, opts) => {
      calls.push({ token, target, method, route, opts });
      return answer();
    }
  };
  const app = express();
  app.use(buildDatabaseRouter(coreApi));
  const listening = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const call = async (method, route) => {
    const res = await fetch(`http://127.0.0.1:${listening.address().port}${route}`, { method, headers: { authorization: 'Bearer t' } });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  return { calls, call, close: () => new Promise(resolve => listening.close(resolve)) };
}

test('each request goes to the same route of AlphaPulldown, as the caller', async () => {
  const s = await server(() => ({ ok: true, status: 201, data: { job: { id: 7 } } }));
  try {
    const routes = [['GET', '/genetic-databases'], ['POST', '/genetic-databases/uniref90/update'],
      ['POST', '/genetic-databases/pdb_mmcif/check'], ['GET', '/genetic-database-jobs'],
      ['GET', '/genetic-database-jobs/7/log'], ['POST', '/genetic-database-jobs/7/stop'], ['POST', '/genetic-database-jobs/7/resume']];
    for (const [method, route] of routes) {
      assert.deepStrictEqual(await s.call(method, route), { status: 201, body: { job: { id: 7 } } }, route);
    }
    assert.deepStrictEqual(s.calls.map(c => [c.method, c.route]), routes);
    assert.ok(s.calls.every(c => c.token === 'Bearer t' && c.target === 'alphapulldown'));
  } finally {
    await s.close();
  }
});

test('core is told which page gives the call to AlphaPulldown', () => {
  const manifest = require('../module.manifest.json');
  assert.deepStrictEqual(manifest.optionalCalls, [{ module: 'alphapulldown', page: 'databases' }]);
  assert.ok(manifest.pages.some(p => p.key === 'databases' && !p.openByDefault));
  assert.ok(!manifest.requires.includes('alphapulldown'));
});

test('a badly formed id, or no page right, never reaches AlphaPulldown', async () => {
  const s = await server(() => ({ ok: true, status: 200, data: {} }));
  const closed = await server(() => ({ ok: true, status: 200, data: {} }), { allowed: false });
  try {
    for (const route of ['/genetic-databases/..%2F..%2Fx/update', '/genetic-databases/a%3Fb/check', '/genetic-database-jobs/7x/stop']) {
      assert.strictEqual((await s.call('POST', route)).status, 400, route);
    }
    assert.strictEqual((await closed.call('GET', '/genetic-databases')).status, 403);
    assert.strictEqual(s.calls.length + closed.calls.length, 0);
  } finally {
    await s.close();
    await closed.close();
  }
});

test('refusals and a missing AlphaPulldown are said plainly', async () => {
  const cases = [
    [{ ok: false, status: 0, data: null, error: 'x' }, 503, /did not answer/],
    [{ ok: false, status: 0, data: null, error: 'x', notInstalled: true }, 503, /not installed/],
    [{ ok: false, status: 404, data: { message: 'Not found' }, error: 'Not found' }, 404, /current version/],
    [{ ok: false, status: 409, data: { error: 'An update is already running.' }, error: 'x' }, 409, /already running/],
    [{ ok: false, status: 403, data: null, error: 'Refused' }, 403, /Refused/]
  ];
  for (const [answer, status, message] of cases) {
    const s = await server(() => answer);
    try {
      const res = await s.call('GET', '/genetic-databases');
      assert.strictEqual(res.status, status);
      assert.match(res.body.error, message);
    } finally {
      await s.close();
    }
  }
});

test('the panel\'s words: progress, cards and the question before an update', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'databaseText.js'), 'utf8').replace(/^export /gm, '');
  const sandbox = { module: { exports: {} } };
  vm.runInNewContext(`${source}\nmodule.exports = { formatBytes, formatDay, progressOf, progressLine, jobCards, updateQuestion };`, sandbox);
  const words = sandbox.module.exports;
  assert.strictEqual(JSON.stringify([words.formatBytes(0), words.formatBytes(1536), words.formatBytes(null)]), '["0 B","1.5 KB",null]');
  assert.strictEqual(words.formatDay('2026-03-09T00:00:00Z'), '09/03/2026');
  const job = { id: 1, state: 'running', kind: 'update', bytesDone: 1024, bytesTotal: 4096, filesDone: null, filesTotal: null,
    bytesPerSecond: 1024, elapsedSeconds: 90, secondsLeft: 3600 };
  assert.strictEqual(words.progressOf(job), 0.25);
  assert.strictEqual(words.progressOf({ ...job, bytesTotal: null, filesDone: 1, filesTotal: 2 }), 0.5);
  assert.strictEqual(words.progressLine(job, () => '05/12/2026 14:00', 0),
    '1.0 KB of 4.0 KB · 1.0 KB/s · 1 min so far · this step ends about 05/12/2026 14:00 (1 h 0 min left)');
  const cards = words.jobCards([
    { id: 'pdb_mmcif', group: 'pdb', name: 'mmCIF', job }, { id: 'pdb_seqres', group: 'pdb', name: 'seqres', job },
    { id: 'uniref90', group: 'uniref90', name: 'UniRef90', job: { ...job, state: 'done' } }, { id: 'rfam', name: 'Rfam', job: null }
  ]);
  assert.strictEqual(cards.map(c => c.title).join(), 'Update: PDB structures and sequences');
  assert.match(words.updateQuestion({ id: 'pdb_seqres', group: 'pdb' }), /pdb_seqres is replaced/);
  assert.match(words.updateQuestion({ id: 'uniref90', group: 'uniref90', name: 'UniRef90', bytes: 2 ** 31, status: 'up_to_date' }),
    /UniRef90 again \(about 2\.0 GB once unpacked\).*same release again/);
});
