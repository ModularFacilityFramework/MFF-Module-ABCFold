// The confidence scores of a job's models, in one shape for every engine, read
// from what the engines wrote under output/. Nothing is computed that an engine
// did not say, except the mean pLDDT per chain (from the model file's B-factor
// column, where all of them put it). A value an engine does not give is null.
//
// The files are the job's own, so they are treated as data of unknown quality:
// opened only inside the job folder, size limits, known fields of known types.
//
// ABCFold rewrites every engine's PAE file as AlphaFold 3 style JSON under its
// old name (so Boltz's ".npz" and Chai-1's ".npy" PAE files hold JSON text).
// Chai-1's scores stay a real .npz, read here.
const zlib = require('zlib');
const { openJobFile, realJobDir } = require('./jobFiles');
const { listZipEntries } = require('./zipStream');

const OUTPUT = 'output';
const MAX_SCORE_BYTES = 4 * 1024 * 1024;
const MAX_MODEL_BYTES = 64 * 1024 * 1024;
const MAX_MODELS = 200;          // per engine
const MAX_CHAINS = 200;
const CHAIN_ID = /^[A-Za-z0-9_]{1,8}$/;

const number = value => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const flag = value => (typeof value === 'boolean' ? value : (number(value) === null ? null : value > 0));
const object = value => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});

// ------------------------------------------------------------------ npz

// The arrays of a small .npz file as { name: { shape, data } }.
function readNpz(buffer, limit = MAX_SCORE_BYTES) {
  const end = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0) throw new Error('not an npz file');
  const count = buffer.readUInt16LE(end + 10);
  let at = buffer.readUInt32LE(end + 16);
  const arrays = new Map();
  let total = 0;
  for (let i = 0; i < Math.min(count, 100); i++) {
    if (buffer.readUInt32LE(at) !== 0x02014b50) throw new Error('not an npz file');
    const method = buffer.readUInt16LE(at + 10);
    let packed = buffer.readUInt32LE(at + 20);
    const nameLength = buffer.readUInt16LE(at + 28);
    const extraLength = buffer.readUInt16LE(at + 30);
    const commentLength = buffer.readUInt16LE(at + 32);
    let local = buffer.readUInt32LE(at + 42);
    const name = buffer.toString('utf8', at + 46, at + 46 + nameLength).replace(/\.npy$/, '');
    // numpy writes zip64 records: the real numbers are in the extra field
    if (packed === 0xffffffff || local === 0xffffffff) {
      let extra = at + 46 + nameLength;
      const stop = extra + extraLength;
      while (extra + 4 <= stop) {
        const id = buffer.readUInt16LE(extra);
        const size = buffer.readUInt16LE(extra + 2);
        if (id === 1) {
          let value = extra + 4;
          if (buffer.readUInt32LE(at + 24) === 0xffffffff) value += 8;
          if (packed === 0xffffffff) { packed = Number(buffer.readBigUInt64LE(value)); value += 8; }
          if (local === 0xffffffff) local = Number(buffer.readBigUInt64LE(value));
          break;
        }
        extra += 4 + size;
      }
    }
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    const raw = buffer.subarray(start, start + packed);
    const bytes = method === 8 ? zlib.inflateRawSync(raw, { maxOutputLength: limit }) : raw;
    total += bytes.length;
    if (total > limit) throw new Error('npz file too large');
    arrays.set(name, readNpy(bytes));
    at += 46 + nameLength + extraLength + commentLength;
  }
  return arrays;
}

const TYPES = {
  '<f4': [4, (b, i) => b.readFloatLE(i)],
  '<f8': [8, (b, i) => b.readDoubleLE(i)],
  '<i4': [4, (b, i) => b.readInt32LE(i)],
  '<i8': [8, (b, i) => Number(b.readBigInt64LE(i))],
  '|b1': [1, (b, i) => b[i] !== 0]
};

function readNpy(bytes) {
  if (bytes.length < 10 || bytes.toString('latin1', 0, 6) !== '\x93NUMPY') throw new Error('not an npy array');
  const long = bytes[6] > 1;
  const headerLength = long ? bytes.readUInt32LE(8) : bytes.readUInt16LE(8);
  const start = long ? 12 : 10;
  const header = bytes.toString('latin1', start, start + headerLength);
  const type = TYPES[(/'descr':\s*'([^']+)'/.exec(header) || [])[1]];
  const dims = (/'shape':\s*\(([^)]*)\)/.exec(header) || [])[1];
  if (!type || dims === undefined || /'fortran_order':\s*True/.test(header)) throw new Error('unreadable npy array');
  const shape = dims.split(',').map(s => s.trim()).filter(Boolean).map(Number);
  const length = shape.reduce((a, b) => a * b, 1);
  const [size, read] = type;
  if (!Number.isSafeInteger(length) || start + headerLength + length * size > bytes.length) throw new Error('unreadable npy array');
  return { shape, data: Array.from({ length }, (_, i) => read(bytes, start + headerLength + i * size)) };
}

// ------------------------------------------------------------------ model file

// The chains of an mmCIF model in the order they come, with their mean pLDDT
// (over atoms): { chains: ['A', ...], plddt: { A: 91.2 }, mean }.
function chainsOfCif(text) {
  const columns = [];
  const sums = new Map();
  let reading = false;
  let chainAt = -1;
  let valueAt = -1;
  let total = 0;
  let atoms = 0;
  for (const line of text.split('\n')) {
    if (line.startsWith('_atom_site.')) {
      columns.push(line.slice('_atom_site.'.length).trim());
      continue;
    }
    if (!columns.length) continue;
    if (!reading) {
      reading = true;
      chainAt = columns.indexOf('auth_asym_id');
      if (chainAt < 0) chainAt = columns.indexOf('label_asym_id');
      valueAt = columns.indexOf('B_iso_or_equiv');
      if (chainAt < 0 || valueAt < 0) return null;
    }
    if (!line.startsWith('ATOM') && !line.startsWith('HETATM')) break;
    const fields = line.match(/"[^"]*"|'[^']*'(?=\s|$)|\S+/g);
    if (!fields || fields.length !== columns.length) continue;
    const chain = fields[chainAt];
    const value = Number(fields[valueAt]);
    if (!CHAIN_ID.test(chain) || !Number.isFinite(value)) continue;
    if (!sums.has(chain)) {
      if (sums.size >= MAX_CHAINS) return null;
      sums.set(chain, [0, 0]);
    }
    const sum = sums.get(chain);
    sum[0] += value;
    sum[1] += 1;
    total += value;
    atoms += 1;
  }
  if (!atoms) return null;
  const round = x => Math.round(x * 100) / 100;
  return {
    chains: [...sums.keys()],
    plddt: Object.fromEntries([...sums].map(([chain, [sum, n]]) => [chain, round(sum / n)])),
    mean: round(total / atoms)
  };
}

// ----------------------------------------------------------- chain-pair ipTM

const square = (n, value) => Array.from({ length: n }, (_, i) => Array.from({ length: n }, (__, j) => number(value(i, j))));
const filled = matrix => (matrix && matrix.some(row => row.some(v => v !== null)) ? matrix : null);

// A list of lists, one row and column per chain in the model's order.
function fromLists(value, n) {
  if (!Array.isArray(value) || value.length !== n) return null;
  return filled(square(n, (i, j) => (Array.isArray(value[i]) ? value[i][j] : null)));
}

// { "0": { "1": x } } (Boltz), by position.
function fromNested(value, n) {
  const rows = object(value);
  return filled(square(n, (i, j) => object(rows[i])[j]));
}

// OpenFold3: keys naming two chains, such as "(A, B)", or nested by chain id.
function fromNamedPairs(value, chains) {
  const found = new Map();
  for (const [key, entry] of Object.entries(object(value))) {
    if (typeof entry === 'number') {
      const names = key.match(/[A-Za-z0-9_]+/g) || [];
      if (names.length === 2) found.set(`${names[0]} ${names[1]}`, entry);
    } else {
      for (const [other, v] of Object.entries(object(entry))) found.set(`${key} ${other}`, v);
    }
  }
  return filled(square(chains.length, (i, j) => {
    const direct = found.get(`${chains[i]} ${chains[j]}`);
    return direct === undefined ? found.get(`${chains[j]} ${chains[i]}`) : direct;
  }));
}

// -------------------------------------------------------------------- engines

// `scores` matches an engine's own score file; its groups are seed and sample.
// Every other file of the model is named relative to that one.
const ENGINES = [
  {
    engine: 'alphafold3',
    scores: /^output\/alphafold3_[^/]+\/seed-(\d+)_sample-(\d+)\/[^/]*summary_confidences\.json$/,
    model: file => [file.replace(/summary_confidences\.json$/, 'model.cif')],
    pae: file => file.replace(/summary_confidences\.json$/, 'confidences.json'),
    rankingName: 'ranking_score',
    read: (d, chains) => ({
      iptm: d.iptm, ptm: d.ptm, ranking: d.ranking_score, clash: d.has_clash,
      pairs: fromLists(d.chain_pair_iptm, chains.length)
    })
  },
  {
    engine: 'boltz',
    scores: /^output\/boltz_[^/]+\/boltz_results_[^/]*seed-(\d+)\/predictions\/[^/]+\/confidence_[^/]*_model_(\d+)\.json$/,
    model: file => [file.replace(/confidence_([^/]*)\.json$/, '$1.cif')],
    pae: file => file.replace(/confidence_([^/]*)\.json$/, 'pae_$1.npz'),
    rankingName: 'confidence_score',
    read: (d, chains) => ({
      iptm: d.iptm, ptm: d.ptm, ranking: d.confidence_score, clash: null,
      pairs: fromNested(d.pair_chains_iptm, chains.length)
    })
  },
  {
    engine: 'chai1',
    scores: /^output\/chai1_[^/]+\/chai_output_seed-(\d+)\/scores\.model_idx_(\d+)\.npz$/,
    model: file => [file.replace(/scores\.model_idx_(\d+)\.npz$/, 'pred.model_idx_$1.cif')],
    pae: file => file.replace(/scores\.model_idx_(\d+)\.npz$/, 'pae_scores_model_$1.npy'),
    rankingName: 'aggregate_score',
    npz: true,
    read: (d, chains) => {
      const one = name => (d.get(name) ? d.get(name).data[0] : null);
      const pairs = d.get('per_chain_pair_iptm');
      const n = chains.length;
      return {
        iptm: one('iptm'), ptm: one('ptm'), ranking: one('aggregate_score'), clash: one('has_inter_chain_clashes'),
        pairs: pairs && pairs.data.length === n * n ? filled(square(n, (i, j) => pairs.data[i * n + j])) : null
      };
    }
  },
  {
    engine: 'openfold3',
    scores: /^output\/openfold_[^/]+\/openfold_results[^/]*\/[^/]+\/seed_(\d+)\/[^/]*_sample_(\d+)_confidences_aggregated\.json$/,
    // ABCFold leaves a tidied copy beside the engine's own model file
    model: file => ['_model_fixed.cif', '_model.cif'].map(end => file.replace(/_confidences_aggregated\.json$/, end)),
    pae: file => file.replace(/_confidences_aggregated\.json$/, '_confidences.json'),
    rankingName: 'sample_ranking_score',
    read: (d, chains) => ({
      iptm: d.iptm, ptm: d.ptm, ranking: d.sample_ranking_score, clash: d.has_clash,
      pairs: fromNamedPairs(d.chain_pair_iptm, chains)
    })
  },
  {
    engine: 'protenix',
    scores: /^output\/protenix_[^/]+\/protenix_results_seed-(\d+)\/[^/]+\/seed_\d+\/predictions\/[^/]*summary_confidence_sample_(\d+)\.json$/,
    model: file => [file.replace(/summary_confidence_(sample_\d+)\.json$/, '$1.cif')],
    pae: file => file.replace(/summary_confidence_(sample_\d+)\.json$/, 'full_data_$1.json'),
    rankingName: 'ranking_score',
    read: (d, chains) => ({
      iptm: d.iptm, ptm: d.ptm, ranking: d.ranking_score, clash: d.has_clash,
      pairs: fromLists(d.chain_pair_iptm, chains.length)
    })
  }
];

async function readFileOf(jobDir, file, limit) {
  let handle;
  try {
    const opened = await openJobFile(jobDir, file, OUTPUT);
    handle = opened.handle;
    if (opened.stat.size > limit) return null;
    return await handle.readFile();
  } catch (err) {
    return null;
  } finally {
    if (handle) await handle.close();
  }
}

// ABCFold's ipSAE table for a model, if there is one.
function ipsaeFile(names, model) {
  if (!model) return null;
  const file = `${model.slice(0, -'.cif'.length)}_ipsae.csv`;
  return names.has(file) ? file : null;
}

async function readModel(jobDir, names, engine, file, seed, sample) {
  const model = engine.model(file).find(name => names.has(name)) || null;
  const cif = model ? await readFileOf(jobDir, model, MAX_MODEL_BYTES) : null;
  const structure = (cif && chainsOfCif(cif.toString('utf8'))) || { chains: [], plddt: {}, mean: null };
  const bytes = await readFileOf(jobDir, file, MAX_SCORE_BYTES);
  let values = null;
  try {
    if (bytes) values = engine.read(engine.npz ? readNpz(bytes) : object(JSON.parse(bytes.toString('utf8'))), structure.chains);
  } catch (err) {
    values = null;
  }
  const pae = engine.pae(file);
  return {
    seed,
    sample,
    modelFile: model,
    scoresFile: file,
    paeFile: names.has(pae) ? pae : null,
    ipsaeFile: ipsaeFile(names, model),
    // one chain has no interface: some engines write 0 there
    iptm: values && structure.chains.length !== 1 ? number(values.iptm) : null,
    ptm: values ? number(values.ptm) : null,
    rankingScore: values ? number(values.ranking) : null,
    clash: values ? flag(values.clash) : null,
    chains: structure.chains,
    chainPairIptm: values ? values.pairs : null,
    chainPlddt: structure.plddt,
    plddt: structure.mean
  };
}

// The scores of the engines `asked` for (all five when not given). Each engine:
// its models (seed and sample as in the file names) and the best one by its own
// ranking score. An engine that left nothing has no models.
async function jobScores(jobDir, asked) {
  let names = [];
  try {
    names = (await listZipEntries(await realJobDir(jobDir), '')).map(entry => entry.name);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const present = new Set(names);
  const engines = [];
  for (const engine of ENGINES) {
    const found = names.map(file => ({ file, match: engine.scores.exec(file) })).filter(f => f.match)
      .map(({ file, match }) => ({ file, seed: Number(match[1]), sample: Number(match[2]) }))
      .sort((a, b) => a.seed - b.seed || a.sample - b.sample)
      .slice(0, MAX_MODELS);
    if (asked && asked.length && !asked.includes(engine.engine) && !found.length) continue;
    const models = [];
    for (const { file, seed, sample } of found) {
      models.push(await readModel(jobDir, present, engine, file, seed, sample));
    }
    const best = models.reduce((top, m) => (m.rankingScore !== null && (!top || m.rankingScore > top.rankingScore) ? m : top), null);
    engines.push({
      engine: engine.engine,
      // no engine writes its version into its output files
      version: null,
      rankingScoreName: engine.rankingName,
      best: best ? { seed: best.seed, sample: best.sample, modelFile: best.modelFile } : null,
      models
    });
  }
  return { engines };
}

module.exports = { jobScores, readNpz, chainsOfCif };
