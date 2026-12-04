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
  assert.strictEqual((results.match(/\{onEditJob && \(\n\s+<button[^\n]*handleResubmit/g) || []).length, 2, 'Edit and Resubmit');
  assert.match(results, /\{onCloneJob && \(\n\s+<button[^\n]*handleClone/);
  assert.match(results, /onGoToSetup && \(/);
});

test('the server routes behind them ask for the same pages', () => {
  const routes = read('backend/routes/abcfoldRoutes.js');
  assert.match(routes, /router\.post\('\/jobs', coreApi\.authenticateToken, coreApi\.requirePage\('run'\)/);
  assert.match(routes, /router\.put\('\/settings', coreApi\.authenticateToken, coreApi\.requirePage\('setup'\)/);
});
