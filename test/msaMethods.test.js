// The MSA method of a job (jackhmmer or mmseqs2), and which sets the shared
// library holds for a protein per method.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { resolveMsaMethod, methodOfParams, LOCAL_NOT_INSTALLED } = require('../backend/services/msaMethod');
const { listSets, storeDirs } = require('../backend/services/msaSets');
const { sequenceKey, cleanReport } = require('../backend/services/msaLibrary');
const { JobFieldError } = require('../backend/services/jobFields');

const SEQ = 'MKTAYIAKQRQISFVKSHFSRQLEERLGLIEVQAPILSRVGDGTQDNLSG';

test('the method is named, or read from the older field, or the Setup default', () => {
  assert.deepStrictEqual(resolveMsaMethod({ msaMethod: 'jackhmmer' }, true), { method: 'jackhmmer', mmseqs2Server: null });
  assert.deepStrictEqual(resolveMsaMethod({ msaMethod: 'mmseqs2' }, false), { method: 'mmseqs2', mmseqs2Server: 'public' });
  // the older field, when no method is named; a named method wins
  assert.strictEqual(resolveMsaMethod({ mmseqs2: true }, false).method, 'mmseqs2');
  assert.strictEqual(resolveMsaMethod({ mmseqs2: false }, true).method, 'jackhmmer');
  assert.strictEqual(resolveMsaMethod({ msaMethod: 'jackhmmer', mmseqs2: true }, true).method, 'jackhmmer');
  // nothing named: as before, the person's default
  assert.strictEqual(resolveMsaMethod({}, true).method, 'mmseqs2');
  assert.strictEqual(resolveMsaMethod({}, false).method, 'jackhmmer');
  assert.strictEqual(resolveMsaMethod(undefined, false).method, 'jackhmmer');
});

test('other names and the local MMseqs2 service (not installed yet) are refused', () => {
  assert.throws(() => resolveMsaMethod({ msaMethod: 'blast' }), JobFieldError);
  assert.throws(() => resolveMsaMethod({ msaMethod: 'mmseqs2', mmseqs2Server: 'elsewhere' }), JobFieldError);
  assert.throws(() => resolveMsaMethod({ msaMethod: 'mmseqs2', mmseqs2Server: 'local' }), err => err instanceof JobFieldError && err.message === LOCAL_NOT_INSTALLED);
  // a server is only for MMseqs2
  assert.strictEqual(resolveMsaMethod({ msaMethod: 'jackhmmer', mmseqs2Server: 'local' }).mmseqs2Server, null);
});

test('a saved job says its method, newest field first', () => {
  assert.strictEqual(methodOfParams({ msaMethod: 'mmseqs2', mmseqs2: false }), 'mmseqs2');
  assert.strictEqual(methodOfParams({ mmseqs2: true }), 'mmseqs2');
  assert.strictEqual(methodOfParams({ mmseqs2: false }), 'jackhmmer');
  assert.strictEqual(methodOfParams({}), null);
  assert.strictEqual(methodOfParams(null), null);
});

async function library() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'abcfold-sets-'));
  const features = path.join(dir, 'features');
  await fs.mkdir(features, { recursive: true });
  const put = async (store, sequence, provenance) => {
    await fs.mkdir(path.join(features, store, 'index'), { recursive: true });
    await fs.writeFile(path.join(features, store, 'index', `${sequenceKey(sequence)}.json`), JSON.stringify({ sequence, file: 'x', computedAt: '2025-10-12T09:00:00Z' }));
    if (provenance) {
      await fs.mkdir(path.join(features, store, 'provenance'), { recursive: true });
      await fs.writeFile(path.join(features, store, 'provenance', `${sequenceKey(sequence)}.json`), JSON.stringify(provenance));
    }
  };
  return { dir, features, put, done: () => fs.rm(dir, { recursive: true, force: true }) };
}

test('which sets a protein has, per method, with the date from its provenance', async () => {
  const lib = await library();
  try {
    await fs.writeFile(path.join(lib.features, 'msa-stores.json'), JSON.stringify({ schema: 2, stores: { jackhmmer: { dir: 'msa_v1_aaaa' }, mmseqs2: { dir: 'mmseqs2_v1_bbbb' } } }));
    await lib.put('msa_v1_aaaa', SEQ, null);
    await lib.put('mmseqs2_v1_bbbb', SEQ, { madeAt: '2026-12-21T10:00:00Z', tool: { name: 'mmseqs2' }, madeBy: { userId: 7 } });
    const [found, none] = await listSets(lib.dir, [` ${SEQ.toLowerCase()} `, 'GGGGGGGGGGGGGGGG']);
    assert.strictEqual(found.sha256, sequenceKey(SEQ));
    // an older set has no provenance: dated by its index record, read as jackhmmer
    assert.deepStrictEqual(found.jackhmmer, [{ store: 'msa_v1_aaaa', legacy: true, madeAt: '2025-10-12T09:00:00Z', tool: null }]);
    assert.deepStrictEqual(found.mmseqs2, [{ store: 'mmseqs2_v1_bbbb', legacy: false, madeAt: '2026-12-21T10:00:00Z', tool: 'mmseqs2' }]);
    // nobody is named
    assert.ok(!JSON.stringify(found).includes('userId'));
    assert.deepStrictEqual([none.jackhmmer, none.mmseqs2], [[], []]);
  } finally {
    await lib.done();
  }
});

test('the older pointer is the jackhmmer store; other sets are listed under their own method; odd input is ignored', async () => {
  const lib = await library();
  try {
    await fs.writeFile(path.join(lib.features, 'msa-store.json'), JSON.stringify({ dir: 'msa_v1_aaaa', databases: [] }));
    // a store that is not there is not listed
    assert.deepStrictEqual(await storeDirs(lib.features), {});
    await fs.mkdir(path.join(lib.features, 'msa_v1_aaaa'));
    assert.deepStrictEqual(await storeDirs(lib.features), { jackhmmer: 'msa_v1_aaaa' });
    await lib.put('abcfold_mmseqs2_1234abcd', SEQ, null);
    await fs.writeFile(path.join(lib.features, 'abcfold_mmseqs2_1234abcd', 'set.json'), JSON.stringify({ config: { search: 'mmseqs2' } }));
    await lib.put('UP_set', SEQ, null);
    const [found] = await listSets(lib.dir, [SEQ]);
    assert.deepStrictEqual([found.jackhmmer.map(s => s.store), found.mmseqs2.map(s => s.store)], [['UP_set'], ['abcfold_mmseqs2_1234abcd']]);
    // not a protein sequence, or not a list at all
    assert.deepStrictEqual((await listSets(lib.dir, ['../etc', 42]))[0].jackhmmer, []);
    assert.deepStrictEqual(await listSets(lib.dir, 'x'), []);
    // a store name outside the agreed shape is not followed
    await fs.writeFile(path.join(lib.features, 'msa-stores.json'), JSON.stringify({ schema: 2, stores: { mmseqs2: { dir: '../elsewhere' } } }));
    assert.strictEqual((await storeDirs(lib.features)).mmseqs2, undefined);
  } finally {
    await lib.done();
  }
});

test('a job report keeps the method, the set and its provenance, and nothing else', () => {
  const report = cleanReport({
    search: 'mmseqs2', method: 'mmseqs2', mmseqs2Server: 'public', chains: [{
      ids: ['A'], source: 'library', set: 'mmseqs2_v1_bbbb', method: 'mmseqs2', store: 'mmseqs2_v1_bbbb',
      provenance: { legacy: false, sha256: 'a'.repeat(64), extra: 1 }
    }, { ids: ['B'], source: 'library', method: 'blast', provenance: { legacy: true, sha256: 'nope' } }]
  });
  assert.deepStrictEqual([report.method, report.mmseqs2Server], ['mmseqs2', 'public']);
  assert.deepStrictEqual(report.chains[0].provenance, { legacy: false, sha256: 'a'.repeat(64) });
  assert.deepStrictEqual([report.chains[1].method, report.chains[1].provenance], [null, { legacy: true, sha256: null }]);
});
