// A button that leads to a tab is offered only to someone who has that tab:
// the server refuses the routes behind it otherwise (requirePage).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const read = name => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');

test('Resubmit, Edit, Clone and Go to Setup need the tab they lead to', () => {
  const tabs = read('frontend/components/ABCFoldTab.js');
  assert.match(tabs, /onGoToSetup: has\('setup'\)/);
  assert.match(tabs, /onEditJob: has\('run'\)/);
  assert.match(tabs, /onCloneJob: has\('run'\)/);
  const results = read('frontend/components/ResultsTab.js');
  assert.strictEqual((results.match(/\{mayEdit && \(\n\s+<button[^\n]*handleResubmit/g) || []).length, 2, 'Edit and Resubmit');
  assert.match(results, /\{onCloneJob && \(\n\s+<button[^\n]*handleClone/);
  assert.match(results, /onGoToSetup && \(/);
});

test('the server routes behind them ask for the same pages', () => {
  const routes = read('backend/routes/abcfoldRoutes.js');
  assert.match(routes, /router\.post\('\/jobs', coreApi\.authenticateToken, coreApi\.requirePage\('run'\)/);
  assert.match(routes, /router\.put\('\/settings', coreApi\.authenticateToken, coreApi\.requirePage\('setup'\)/);
});

// Core's access levels: it asks for write on anything but a GET, except for the
// manifest's "readRoutes".
test('only the POSTs that only look are readRoutes, and no route asks requirePage for read', () => {
  const manifest = JSON.parse(read('module.manifest.json'));
  assert.strictEqual(manifest.accessLevels, true);
  assert.deepStrictEqual(manifest.readRoutes.map(r => `${r.method} ${r.path}`).sort(), [
    'POST /jobs/:id/download-ticket', 'POST /jobs/:id/report-ticket', 'POST /jobs/preview', 'POST /msa-sets', 'POST /settings/preview'
  ]);
  const routes = read('backend/routes/abcfoldRoutes.js');
  for (const { path: route } of manifest.readRoutes) assert.ok(routes.includes(`router.post('${route}',`), route);
  // core throws on it, and the module would not load
  assert.doesNotMatch(routes + read('backend/routes/databaseRoutes.js'), /requirePage\([^\n]*level:/);
  assert.deepStrictEqual(manifest.pages.filter(p => p.admin).map(p => p.key), ['databases']);
  assert.deepStrictEqual(manifest.pages.filter(p => p.openByDefault).map(p => p.key), ['setup', 'run', 'results']);
});

test('buttons that change something need write access', () => {
  const tabs = read('frontend/components/ABCFoldTab.js');
  assert.match(tabs, /const may = key => access\.canWrite\(key\);/);
  assert.match(tabs, /canDelete: may\('results'\)/);
  assert.match(tabs, /onCloneJob: has\('run'\) && may\('run'\)/);
  assert.match(read('frontend/components/SetupTab.js'), /disabled=\{saving \|\| readOnly\}/);
  assert.match(read('frontend/components/RunTab.js'), /disabled=\{submitting \|\| readOnly\}/);
  const results = read('frontend/components/ResultsTab.js');
  assert.match(results, /\{maySend && cancelButtons\}/);
  assert.match(results, /\{sent && !isTerminal && maySend && cancelButtons\}/);
  assert.match(results, /\{maySend && \([\s\S]{0,200}onClick=\{handleRerun\}/);
  assert.match(results, /\(isDraft \|\| isTerminal\) && mayDelete && \(/);
  const databases = read('frontend/components/DatabasesTab.js');
  for (const flag of ['job.canStop', 'job.canResume', 'database.canUpdate &&', 'database.canCheck']) {
    assert.ok(databases.includes(`!readOnly && ${flag}`), flag);
  }
});
