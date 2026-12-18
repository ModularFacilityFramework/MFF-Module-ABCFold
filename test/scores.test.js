// One shape of scores for all five engines, read from files laid out and named
// as ABCFold leaves them (the layout and keys were checked on a real output;
// the numbers and sequences here are made up).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const express = require('express');
const { jobScores, chainsOfCif, readNpz } = require('../backend/services/scores');

// A model of two chains: A (two atoms, pLDDT 90 and 80) and B (one, 40).
const CIF = ['data_x', 'loop_', '_atom_site.group_PDB', '_atom_site.label_atom_id', '_atom_site.label_asym_id',
  '_atom_site.auth_asym_id', '_atom_site.B_iso_or_equiv',
  'ATOM CA A A 90.0', 'ATOM "C1\'" A A 80.0', 'HETATM O1 B B 40.0', '#', 'loop_', '_other.value', 'ATOM x y z 1'].join('\n');

function npy(descr, shape, values) {
  const dims = shape.length === 1 ? `${shape[0]},` : shape.join(', ');
  let header = `{'descr': '${descr}', 'fortran_order': False, 'shape': (${dims}), }`;
  header += ' '.repeat(63 - ((10 + header.length) % 64)) + '\n';
  const size = descr === '|b1' ? 1 : 4;
  const data = Buffer.alloc(values.length * size);
  values.forEach((v, i) => (descr === '|b1' ? data.writeUInt8(v ? 1 : 0, i) : data.writeFloatLE(v, i * size)));
  const head = Buffer.alloc(10);
  head.write('\x93NUMPY', 'latin1');
  head[6] = 1;
  head.writeUInt16LE(header.length, 8);
  return Buffer.concat([head, Buffer.from(header, 'latin1'), data]);
}

function npz(arrays) {
  const files = [];
  const directory = [];
  let offset = 0;
  for (const [name, bytes] of Object.entries(arrays)) {
    const label = Buffer.from(`${name}.npy`);
    const packed = zlib.deflateRawSync(bytes);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(bytes.length, 22);
    local.writeUInt16LE(label.length, 26);
    files.push(local, label, packed);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(packed.length, 20);
    entry.writeUInt32LE(bytes.length, 24);
    entry.writeUInt16LE(label.length, 28);
    entry.writeUInt32LE(offset, 42);
    directory.push(entry, label);
    offset += 30 + label.length + packed.length;
  }
  const central = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(arrays).length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...files, central, end]);
}

const PAIRS = [[0.9, 0.7], [0.6, 0.8]];

function sampleFiles() {
  const files = {};
  const af3 = 'alphafold3_job/seed-1_sample-';
  [0.4, 0.8].forEach((ranking, k) => {
    files[`${af3}${k}/job_seed-1_sample-${k}_summary_confidences.json`] = JSON.stringify({
      iptm: 0.7, ptm: 0.75, ranking_score: ranking, has_clash: 0, chain_pair_iptm: PAIRS });
    files[`${af3}${k}/job_seed-1_sample-${k}_model.cif`] = CIF;
    files[`${af3}${k}/job_seed-1_sample-${k}_confidences.json`] = '{}';
    files[`${af3}${k}/job_seed-1_sample-${k}_model_ipsae.csv`] = 'x';
  });
  const boltz = 'boltz_job/boltz_results_job_data_seed-1/predictions/job_data_seed-1';
  files[`${boltz}/confidence_job_data_seed-1_model_0.json`] = JSON.stringify({
    iptm: 0.65, ptm: 0.7, confidence_score: 0.9, pair_chains_iptm: { 0: { 0: 0.9, 1: 0.7 }, 1: { 0: 0.6, 1: 0.8 } } });
  files[`${boltz}/job_data_seed-1_model_0.cif`] = CIF;
  files[`${boltz}/pae_job_data_seed-1_model_0.npz`] = '{}';
  const chai = 'chai1_job/chai_output_seed-1';
  files[`${chai}/scores.model_idx_0.npz`] = npz({
    aggregate_score: npy('<f4', [1], [0.5]), ptm: npy('<f4', [1], [0.25]), iptm: npy('<f4', [1], [0.125]),
    per_chain_pair_iptm: npy('<f4', [1, 2, 2], [0.5, 0.25, 0.125, 0.75]), has_inter_chain_clashes: npy('|b1', [1], [true]) });
  files[`${chai}/pred.model_idx_0.cif`] = CIF;
  files[`${chai}/pae_scores_model_0.npy`] = '{}';
  const of = 'openfold_job/openfold_results_seed-1/job/seed_1/job_seed_1_sample_1';
  files[`${of}_confidences_aggregated.json`] = JSON.stringify({
    iptm: 0.55, ptm: 0.6, sample_ranking_score: 0.57, has_clash: 1, chain_pair_iptm: { '(A, B)': 0.55 } });
  files[`${of}_model.cif`] = CIF;
  files[`${of}_model_fixed.cif`] = CIF;
  files[`${of}_confidences.json`] = '{}';
  const protenix = 'protenix_job/protenix_results_seed-1/job/seed_1/predictions/job';
  files[`${protenix}_summary_confidence_sample_0.json`] = JSON.stringify({
    iptm: 0.45, ptm: 0.5, ranking_score: 0.47, has_clash: false, chain_pair_iptm: PAIRS });
  files[`${protenix}_sample_0.cif`] = CIF;
  files[`${protenix}_full_data_sample_0.json`] = '{}';
  return files;
}

async function jobFolder(files) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'abcfold-scores-'));
  const dir = path.join(base, 'module-ABCFold', 'J1');
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, 'output', name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
  }
  return { base, dir, remove: () => fs.rm(base, { recursive: true, force: true }) };
}

test('the model file gives the chains in order and their mean pLDDT', () => {
  assert.deepStrictEqual(chainsOfCif(CIF), { chains: ['A', 'B'], plddt: { A: 85, B: 40 }, mean: 70 });
  assert.strictEqual(chainsOfCif('data_x\n'), null);
});

test('every engine gives the same shape, with its best model by its own ranking score', async () => {
  const job = await jobFolder(sampleFiles());
  try {
    const { engines } = await jobScores(job.dir, ['alphafold3', 'boltz', 'chai1', 'openfold3', 'protenix']);
    assert.deepStrictEqual(engines.map(e => [e.engine, e.version, e.rankingScoreName, e.models.length]), [
      ['alphafold3', null, 'ranking_score', 2], ['boltz', null, 'confidence_score', 1], ['chai1', null, 'aggregate_score', 1],
      ['openfold3', null, 'sample_ranking_score', 1], ['protenix', null, 'ranking_score', 1]]);
    const [af3, boltz, chai, openfold, protenix] = engines.map(e => e.models[0]);
    assert.deepStrictEqual(engines[0].best, {
      seed: 1, sample: 1, modelFile: 'output/alphafold3_job/seed-1_sample-1/job_seed-1_sample-1_model.cif' });
    for (const m of [af3, boltz, chai, openfold, protenix]) {
      assert.deepStrictEqual(m.chains, ['A', 'B']);
      assert.deepStrictEqual(m.chainPlddt, { A: 85, B: 40 });
      assert.strictEqual(m.plddt, 70);
      assert.ok(m.modelFile && m.paeFile && m.scoresFile, JSON.stringify(m));
    }
    assert.deepStrictEqual([af3.iptm, boltz.iptm, chai.iptm, openfold.iptm, protenix.iptm], [0.7, 0.65, 0.125, 0.55, 0.45]);
    assert.deepStrictEqual([af3.ptm, boltz.ptm, chai.ptm, openfold.ptm, protenix.ptm], [0.75, 0.7, 0.25, 0.6, 0.5]);
    assert.deepStrictEqual([af3.rankingScore, boltz.rankingScore, chai.rankingScore, openfold.rankingScore, protenix.rankingScore],
      [0.4, 0.9, 0.5, 0.57, 0.47]);
    assert.deepStrictEqual([af3.clash, boltz.clash, chai.clash, openfold.clash, protenix.clash], [false, null, true, true, false]);
    assert.deepStrictEqual(af3.chainPairIptm, PAIRS);
    assert.deepStrictEqual(boltz.chainPairIptm, PAIRS);
    assert.deepStrictEqual(chai.chainPairIptm, [[0.5, 0.25], [0.125, 0.75]]);
    assert.deepStrictEqual(openfold.chainPairIptm, [[null, 0.55], [0.55, null]]);
    assert.ok(openfold.modelFile.endsWith('_model_fixed.cif'));
    assert.ok(af3.ipsaeFile.endsWith('_model_ipsae.csv'));
    assert.strictEqual(boltz.ipsaeFile, null);
  } finally {
    await job.remove();
  }
});

test('a single chain has no ipTM; damaged or missing files give null, never an error', async () => {
  const files = sampleFiles();
  const one = CIF.replace('HETATM O1 B B 40.0\n', '');
  for (const name of Object.keys(files)) if (name.endsWith('.cif')) files[name] = one;
  files['chai1_job/chai_output_seed-1/scores.model_idx_0.npz'] = 'not a zip';
  files['protenix_job/protenix_results_seed-1/job/seed_1/predictions/job_summary_confidence_sample_0.json'] = '{"iptm": "high"';
  delete files['boltz_job/boltz_results_job_data_seed-1/predictions/job_data_seed-1/job_data_seed-1_model_0.cif'];
  const job = await jobFolder(files);
  try {
    // a link out of the job folder is not read
    const outside = path.join(job.base, 'elsewhere.json');
    await fs.writeFile(outside, JSON.stringify({ ptm: 0.99, ranking_score: 9 }));
    await fs.symlink(outside, path.join(job.dir, 'output', 'alphafold3_job', 'seed-1_sample-0', 'x_summary_confidences.json'));
    const { engines } = await jobScores(job.dir, ['boltz']);
    const by = Object.fromEntries(engines.map(e => [e.engine, e]));
    assert.strictEqual(by.alphafold3.models.length, 2);
    assert.strictEqual(by.alphafold3.models[0].iptm, null);
    assert.strictEqual(by.alphafold3.models[0].ptm, 0.75);
    assert.strictEqual(by.chai1.models[0].ptm, null);
    assert.strictEqual(by.chai1.best, null);
    assert.strictEqual(by.protenix.models[0].rankingScore, null);
    assert.deepStrictEqual([by.boltz.models[0].modelFile, by.boltz.models[0].chains, by.boltz.models[0].plddt], [null, [], null]);
  } finally {
    await job.remove();
  }
});

test('an engine that was asked for and left nothing is listed with no models', async () => {
  const job = await jobFolder({ 'af3_run.log': 'x' });
  try {
    const { engines } = await jobScores(job.dir, ['boltz', 'chai1']);
    assert.deepStrictEqual(engines.map(e => [e.engine, e.models.length, e.best]), [['boltz', 0, null], ['chai1', 0, null]]);
    assert.deepStrictEqual((await jobScores(path.join(job.base, 'module-ABCFold', 'J2'), ['boltz'])).engines[0].models, []);
  } finally {
    await job.remove();
  }
});

test('a zip that unpacks to far more than a score file is refused', () => {
  const bomb = npz({ big: npy('<f4', [1], [1]), more: Buffer.alloc(5 * 1024 * 1024) });
  assert.throws(() => readNpz(bomb));
});

test('GET /jobs/:id/scores: a job with no project is its owner\'s only; empty while it has not been sent', async () => {
  const job = await jobFolder(sampleFiles());
  const rows = {
    1: { id: 1, job_number: 1, owner_id: 1, status: 'COMPLETED', models_selected: 'boltz', output_dir: job.dir },
    2: { id: 2, job_number: 2, owner_id: 1, status: 'queued', models_selected: 'boltz', output_dir: job.dir }
  };
  const buildRouter = require('../backend/routes/abcfoldRoutes');
  const app = express();
  app.use(buildRouter({
    authenticateToken: (req, res, next) => { req.user = { id: Number(req.headers['x-user']) }; next(); },
    isAdministrator: () => false,
    requirePage: () => (req, res, next) => next(),
    pool: {
      getConnection: async () => ({
        query: async (sql, [id]) => (rows[id] ? [rows[id]] : []),
        release() {}
      })
    }
  }));
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const get = async (id, user) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/jobs/${id}/scores`, { headers: { 'x-user': user } });
    return { status: res.status, body: await res.json() };
  };
  try {
    const done = await get(1, 1);
    assert.strictEqual(done.status, 200, JSON.stringify(done.body));
    assert.deepStrictEqual([done.body.jobId, done.body.status, done.body.engines.length], [1, 'COMPLETED', 5]);
    assert.deepStrictEqual((await get(2, 1)).body.engines, []);
    assert.strictEqual((await get(1, 2)).status, 404);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await job.remove();
  }
});
