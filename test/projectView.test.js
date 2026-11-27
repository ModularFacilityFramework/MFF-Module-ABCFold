// What each project tab shows (frontend/projectView.js).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'projectView.js'), 'utf8').replace(/^export /gm, '');
const sandbox = { module: { exports: {} } };
vm.runInNewContext(`${source}\nmodule.exports = { jobBelongsToTab, viewAfterSubmit };`, sandbox);
const { jobBelongsToTab, viewAfterSubmit } = sandbox.module.exports;
// results come from another vm realm: compare them as plain data
const plain = v => JSON.parse(JSON.stringify(v));

const tab = (projectId, extra = {}) => ({ ready: true, available: true, projectId, isTemplate: false, ...extra });

test('a tab shows only its own project\'s jobs', () => {
  assert.strictEqual(jobBelongsToTab({ project_id: 2 }, tab(2)), true);
  assert.strictEqual(jobBelongsToTab({ project_id: 2 }, tab('2')), true);
  assert.strictEqual(jobBelongsToTab({ project_id: 3 }, tab(2)), false);
});

test('the Project template tab shows old jobs, including ones not moved there yet', () => {
  const template = tab(1, { isTemplate: true });
  assert.strictEqual(jobBelongsToTab({ project_id: 1 }, template), true);
  assert.strictEqual(jobBelongsToTab({ project_id: null }, template), true);
  assert.strictEqual(jobBelongsToTab({ project_id: null }, tab(2)), false);
  assert.strictEqual(jobBelongsToTab({ project_id: 2 }, template), false);
});

test('with no project to select, every job is shown', () => {
  assert.strictEqual(jobBelongsToTab({ project_id: 2 }, null), true);
  assert.strictEqual(jobBelongsToTab({ project_id: 2 }, { ready: true, available: false, projectId: null }), true);
  assert.strictEqual(jobBelongsToTab({ project_id: null }, tab(null)), true);
});

test('an ordinary visit keeps the saved open job', () => {
  assert.deepStrictEqual(plain(viewAfterSubmit({ jobId: 3, tab: 'stderr' }, null, 2)), { jobId: 3, tab: 'stderr' });
});

test('after a new job, another open job gives way to the list', () => {
  assert.strictEqual(viewAfterSubmit({ jobId: 3, tab: null }, { projectId: 2, jobId: null }, 2), null);
});

test('a resubmitted job that was open stays open', () => {
  assert.deepStrictEqual(plain(viewAfterSubmit({ jobId: 3, tab: null }, { projectId: '2', jobId: 3 }, 2)), { jobId: 3, tab: null });
  assert.strictEqual(viewAfterSubmit({ jobId: 4, tab: null }, { projectId: 2, jobId: 3 }, 2), null);
});

test('a submit in another project leaves this project\'s view alone', () => {
  assert.deepStrictEqual(plain(viewAfterSubmit({ jobId: 3, tab: null }, { projectId: 5, jobId: null }, 2)), { jobId: 3, tab: null });
});
