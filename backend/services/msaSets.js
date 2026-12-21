// Which alignment sets the shared library holds for a protein, per MSA method
// (jackhmmer, mmseqs2). Only looks: whether features/<store>/index/<sha256>.json
// exists, and the date and tool in provenance/<sha256>.json beside it (older
// sets have none and count as made by jackhmmer, dated by their file). The
// library is written by jobs of other users, so what is read is data of unknown
// quality: no links followed, small files only, known fields only.
//   <library>/features/msa-stores.json   { schema: 2, stores: { jackhmmer: { dir }, mmseqs2: { dir } } }
//   <library>/features/msa-store.json    the older pointer: the jackhmmer store
const fs = require('fs/promises');
const { constants } = require('fs');
const path = require('path');
const { sequenceKey } = require('./msaLibrary');
const { METHODS } = require('./msaMethod');

const MAX_JSON = 1 << 20;
const MAX_SEQUENCES = 100;
const MAX_LENGTH = 50000;
const STORE_NAME = {
  jackhmmer: /^msa_[0-9A-Za-z]{1,16}_[0-9A-Za-z_-]{1,80}$/,
  mmseqs2: /^mmseqs2_[0-9A-Za-z]{1,16}_[0-9A-Za-z_-]{1,80}$/
};

async function readJson(file) {
  let handle;
  try {
    handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_JSON) return null;
    return JSON.parse(await handle.readFile('utf8'));
  } catch (err) {
    return null;
  } finally {
    if (handle) await handle.close();
  }
}

async function isRealDir(folder) {
  try {
    return (await fs.lstat(folder)).isDirectory();
  } catch (err) {
    return false;
  }
}

// { method: store folder name } for the stores that exist.
async function storeDirs(features) {
  const found = {};
  const pointer = await readJson(path.join(features, 'msa-stores.json'));
  for (const method of METHODS) {
    const dir = pointer && pointer.stores && pointer.stores[method] && pointer.stores[method].dir;
    if (typeof dir === 'string' && STORE_NAME[method].test(dir) && await isRealDir(path.join(features, dir))) found[method] = dir;
  }
  if (!found.jackhmmer) {
    const older = await readJson(path.join(features, 'msa-store.json'));
    if (older && typeof older.dir === 'string' && STORE_NAME.jackhmmer.test(older.dir) && await isRealDir(path.join(features, older.dir))) {
      found.jackhmmer = older.dir;
    }
  }
  return found;
}

// The method of one store folder: by its name, else by its set.json.
async function methodOfStore(features, name) {
  if (name.startsWith('mmseqs2_')) return 'mmseqs2';
  const info = await readJson(path.join(features, name, 'set.json'));
  return info && info.config && info.config.search === 'mmseqs2' ? 'mmseqs2' : 'jackhmmer';
}

// The other sets of the library (AlphaPulldown's, ABCFold's own), by method.
async function otherSets(features, skip) {
  let names;
  try {
    names = await fs.readdir(features);
  } catch (err) {
    return [];
  }
  const sets = [];
  for (const name of names.sort()) {
    if (skip.includes(name) || name.startsWith('.') || !(await isRealDir(path.join(features, name)))) continue;
    const info = await readJson(path.join(features, name, 'set.json'));
    const config = info && info.config && typeof info.config === 'object' ? info.config : {};
    sets.push({ name, method: name.startsWith('mmseqs2_') || config.search === 'mmseqs2' ? 'mmseqs2' : 'jackhmmer' });
  }
  return sets;
}

const iso = value => (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T[\d:.]+Z?$/.test(value) ? value : null);

// What one set says about one protein it holds: { store, madeAt, legacy, tool }.
async function held(features, store, digest) {
  const index = path.join(features, store, 'index', `${digest}.json`);
  let indexStat;
  try {
    indexStat = await fs.lstat(index);
  } catch (err) {
    return null;
  }
  if (!indexStat.isFile()) return null;
  const provenance = await readJson(path.join(features, store, 'provenance', `${digest}.json`));
  if (provenance && typeof provenance === 'object') {
    return {
      store, legacy: false, madeAt: iso(provenance.madeAt),
      tool: provenance.tool && typeof provenance.tool.name === 'string' ? provenance.tool.name.slice(0, 40) : null
    };
  }
  // older sets: dated by the index record, else by its file
  const entry = await readJson(index);
  const computed = entry && iso(entry.computedAt);
  return { store, legacy: true, madeAt: computed || indexStat.mtime.toISOString(), tool: null };
}

// The sets of each given protein sequence, in the order given:
//   [{ sha256, jackhmmer: [{ store, madeAt, legacy, tool }], mmseqs2: [...] }]
// Each method's own store comes first in its list. A sequence that is not a
// plain protein sequence gets empty lists.
async function listSets(library, sequences) {
  const features = path.join(library, 'features');
  const dirs = await storeDirs(features);
  const named = Object.values(dirs);
  const others = await otherSets(features, named);
  const results = [];
  for (const raw of (Array.isArray(sequences) ? sequences : []).slice(0, MAX_SEQUENCES)) {
    const sequence = typeof raw === 'string' ? raw.replace(/\s+/g, '').toUpperCase() : '';
    const result = { sha256: null, jackhmmer: [], mmseqs2: [] };
    if (sequence && sequence.length <= MAX_LENGTH && /^[A-Z]+$/.test(sequence)) {
      result.sha256 = sequenceKey(sequence);
      for (const method of METHODS) {
        const stores = [dirs[method], ...others.filter(set => set.method === method).map(set => set.name)].filter(Boolean);
        for (const store of stores) {
          const found = await held(features, store, result.sha256);
          if (found) result[method].push(found);
        }
      }
    }
    results.push(result);
  }
  return results;
}

module.exports = { listSets, storeDirs, methodOfStore, MAX_SEQUENCES };
