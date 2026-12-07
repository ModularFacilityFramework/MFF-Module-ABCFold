// The Run tab's "copies" box: 1 to 50, whole numbers (frontend/copies.js).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'copies.js'), 'utf8').replace(/^export /gm, '');
const sandbox = { module: { exports: {} } };
vm.runInNewContext(`${source}\nmodule.exports = { MAX_COPIES, COPIES_MESSAGE, copiesNumber };`, sandbox);
const { MAX_COPIES, COPIES_MESSAGE, copiesNumber } = sandbox.module.exports;

test('the box accepts 1 to 50 and refuses everything else', () => {
  assert.strictEqual(MAX_COPIES, 50);
  for (let n = 1; n <= 50; n++) assert.strictEqual(copiesNumber(String(n)), n);
  assert.strictEqual(copiesNumber(' 7 '), 7);
  assert.strictEqual(copiesNumber(4), 4);
  for (const bad of ['0', '51', '-1', '2.5', '1e1', 'two', '', '  ', undefined, null, '99999']) {
    assert.strictEqual(copiesNumber(bad), null, JSON.stringify(bad));
  }
  assert.match(COPIES_MESSAGE, /1 to 50/);
});

test('the Run tab keeps the copies in its saved draft, sends them, and refuses a bad count before running', () => {
  const run = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'components', 'RunTab.js'), 'utf8');
  assert.match(run, /copies: '1'/, 'part of the fresh form, so of the saved draft');
  assert.match(run, /field\('copies'\)/);
  assert.match(run, /setCopies\(String\(copiesNumber\(prefill\.copies\) > 1 /, 'Resubmit and Clone bring the number back');
  assert.match(run, /if \(copiesValue === null\) return COPIES_MESSAGE;/);
  assert.match(run, />\s*Homo-oligomer\s*</);
});

test('every protein after the first has its own copies box, kept on its entry and brought back', () => {
  const run = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'components', 'RunTab.js'), 'utf8');
  assert.match(run, /copies: otherCopies\(e\)/, 'sent with the entry');
  assert.match(run, /updateEntry\(entry\.key, 'copies'/, 'part of the entry, so of the saved draft');
  assert.match(run, /copies: String\(copiesNumber\(s\.copies\) \|\| 1\)/, 'Resubmit and Clone bring it back');
});
