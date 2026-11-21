// The storage behind every page's remembered state (frontend/pageStateStore.js):
// per user, survives "reload" (a new store over the same storage), and never
// throws. The file is browser ES-module code with no imports, so it is loaded
// here by turning its `export`s into CommonJS.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function load() {
  const source = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'pageStateStore.js'), 'utf8').replace(/^export /gm, '');
  const sandbox = { module: { exports: {} } };
  vm.runInNewContext(`${source}\nmodule.exports = { storageKey, createPageStateStore };`, sandbox);
  return sandbox.module.exports;
}
const { storageKey, createPageStateStore } = load();
// results come from another vm realm: compare them as plain data
const plain = v => JSON.parse(JSON.stringify(v));

function fakeStorage() {
  const data = new Map();
  return {
    data,
    getItem: k => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => data.set(k, String(v)),
    removeItem: k => data.delete(k)
  };
}

test('a saved value comes back after a reload (a new store over the same storage)', () => {
  const storage = fakeStorage();
  createPageStateStore(() => storage).write(7, 'results.view', { jobId: 12, tab: 'stderr' });
  const afterReload = createPageStateStore(() => storage);
  assert.deepStrictEqual(plain(afterReload.read(7, 'results.view')), { found: true, value: { jobId: 12, tab: 'stderr' } });
});

test('state is per user and per page key', () => {
  const storage = fakeStorage();
  const store = createPageStateStore(() => storage);
  store.write(1, 'tab', 'run');
  store.write(2, 'tab', 'setup');
  store.write(1, 'run.draft', { jobName: 'x' });
  assert.strictEqual(store.read(1, 'tab').value, 'run');
  assert.strictEqual(store.read(2, 'tab').value, 'setup');
  assert.deepStrictEqual(plain(store.read(3, 'tab')), { found: false });
  assert.strictEqual(store.read(1, 'run.draft').value.jobName, 'x');
});

test('values of every kind used by the pages round-trip, including a null that was saved on purpose', () => {
  const storage = fakeStorage();
  const store = createPageStateStore(() => storage);
  const draft = { jobName: 'a b', entries: [{ key: 3, type: 'protein', id: 'A', sequence: 'MKT' }], models: { boltz: false }, gpuCount: 2, previewEdited: true, scriptPreview: '#!/bin/bash\n# é "quoted"' };
  store.write(1, 'run.draft', draft);
  assert.deepStrictEqual(plain(store.read(1, 'run.draft').value), draft);
  store.write(1, 'run.editingJobId', null);
  assert.deepStrictEqual(plain(store.read(1, 'run.editingJobId')), { found: true, value: null });
});

test('writing undefined forgets the entry', () => {
  const storage = fakeStorage();
  const store = createPageStateStore(() => storage);
  store.write(1, 'setup.draft', { fields: {} });
  store.write(1, 'setup.draft', undefined);
  assert.deepStrictEqual(plain(store.read(1, 'setup.draft')), { found: false });
  assert.strictEqual(storage.data.size, 0);
});

test('damaged or blocked storage never throws: reads find nothing, writes are ignored', () => {
  const storage = fakeStorage();
  storage.data.set(storageKey(1, 'tab'), '{not json');
  assert.deepStrictEqual(plain(createPageStateStore(() => storage).read(1, 'tab')), { found: false });

  const blocked = createPageStateStore(() => { throw new Error('SecurityError'); });
  assert.deepStrictEqual(plain(blocked.read(1, 'tab')), { found: false });
  assert.doesNotThrow(() => blocked.write(1, 'tab', 'run'));

  const full = createPageStateStore(() => ({ getItem: () => null, setItem: () => { throw new Error('QuotaExceededError'); }, removeItem: () => {} }));
  assert.doesNotThrow(() => full.write(1, 'tab', 'run'));
  assert.deepStrictEqual(plain(createPageStateStore(() => null).read(1, 'tab')), { found: false });
});

test('nothing is saved or read without a signed-in user', () => {
  const storage = fakeStorage();
  const store = createPageStateStore(() => storage);
  store.write(null, 'tab', 'run');
  store.write(undefined, 'tab', 'run');
  assert.strictEqual(storage.data.size, 0);
  assert.deepStrictEqual(plain(store.read(null, 'tab')), { found: false });
});
