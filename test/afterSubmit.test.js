// What Results shows right after a submit (frontend/afterSubmit.js): saved
// state must never hide the job that was just submitted.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'afterSubmit.js'), 'utf8').replace(/^export /gm, '');
const sandbox = { module: { exports: {} } };
vm.runInNewContext(`${source}\nmodule.exports = { resultsStateAfterSubmit };`, sandbox);
// results come from another vm realm: compare them as plain data
const after = (...args) => JSON.parse(JSON.stringify(sandbox.module.exports.resultsStateAfterSubmit(...args)));

test('an ordinary visit keeps the saved filter and open job', () => {
  assert.deepStrictEqual(after(5, { jobId: 3, tab: 'stderr' }, null), { filter: 5, view: { jobId: 3, tab: 'stderr' } });
});

test('a filter on another project moves to the submitted job\'s project', () => {
  assert.strictEqual(after(5, null, { projectId: 2, jobId: null }).filter, 2);
});

test('no filter, or a filter on the same project, stays', () => {
  assert.strictEqual(after(null, null, { projectId: 2, jobId: null }).filter, null);
  assert.strictEqual(after(2, null, { projectId: '2', jobId: null }).filter, 2);
});

test('after a new job, another open job gives way to the list', () => {
  assert.strictEqual(after(null, { jobId: 3, tab: null }, { projectId: 2, jobId: null }).view, null);
});

test('a resubmitted job that was open stays open', () => {
  assert.deepStrictEqual(after(null, { jobId: 3, tab: null }, { projectId: 2, jobId: 3 }).view, { jobId: 3, tab: null });
  assert.strictEqual(after(null, { jobId: 4, tab: null }, { projectId: 2, jobId: 3 }).view, null);
});
