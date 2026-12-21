// The shared MSA library, seen from the server. The library itself is read and
// written by the job (backend/jobscripts/msa_library.py, run as the user);
// the server only decides whether a job uses it, checks any MSA file a caller
// names, and reads back the job's report of what was reused or computed.
const crypto = require('crypto');
const fs = require('fs/promises');
const path = require('path');
const { JobFieldError } = require('./jobFields');
const { openJobFile } = require('./jobFiles');

const HELPER_FILE = 'msa_library.py';
const CONFIG_FILE = 'msa_config.json';
const REPORT_FILE = 'msa_sources.json';
const HELPER_PATH = path.join(__dirname, '..', 'jobscripts', HELPER_FILE);
// Redoes templates alone, in the environment that holds AlphaPulldown.
const TEMPLATE_FILE = 'redo_templates.py';
const TEMPLATE_PATH = path.join(__dirname, '..', 'jobscripts', TEMPLATE_FILE);
// Sets the search thread counts of the programs above (see the file).
const THREADS_FILE = 'search_threads.py';
const THREADS_PATH = path.join(__dirname, '..', 'jobscripts', THREADS_FILE);
// CPUs for the searches of one protein: four searches run at once, so one thread each.
const SEARCH_CPUS = 4;
const DEFAULT_TEMPLATE_ENV = 'alphafold3_alphapulldown';
const ENV_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;
const MAX_REPORT_BYTES = 2 * 1024 * 1024;

// A caller may name a per-chain MSA: a feature file or a plain A3M.
const GIVEN = [
  { field: 'featuresPath', ending: '.json.xz' },
  { field: 'unpairedMsaPath', ending: '.a3m' }
];

const absolute = value => (typeof value === 'string' && path.isAbsolute(value) && !/[\0-\x1f]/.test(value) ? value : null); // eslint-disable-line no-control-regex

// The same key the job uses for a chain.
const sequenceKey = sequence => crypto.createHash('sha256').update(String(sequence).trim().toUpperCase()).digest('hex');

// Is `value` a file inside one of `roots`? Its real path; null when there is
// no such file (the job then simply searches). Anything outside is refused.
async function allowedFile(value, ending, roots) {
  const message = 'A given MSA file must be inside your own workspace or the shared MSA library.';
  if (!absolute(value) || value.length > 1000 || !value.endsWith(ending)) throw new JobFieldError(message);
  let real;
  try {
    real = await fs.realpath(value);
    if (!(await fs.stat(real)).isFile()) return null;
  } catch (err) {
    return null;
  }
  const realRoots = await Promise.all(roots.filter(Boolean).map(root => fs.realpath(root).catch(() => null)));
  if (!realRoots.some(root => root && real.startsWith(root + path.sep))) throw new JobFieldError(message);
  return real;
}

// { <sequence key>: { featuresPath | unpairedMsaPath } } for the protein
// entries that name a file.
async function givenMsas(sequences, roots) {
  const given = {};
  for (const entry of sequences || []) {
    if (!entry || entry.type !== 'protein') continue;
    for (const { field, ending } of GIVEN) {
      if (!entry[field]) continue;
      const real = await allowedFile(entry[field], ending, roots);
      if (!real) continue;
      given[sequenceKey(entry.sequence)] = { [field]: real };
      break;
    }
  }
  return given;
}

// A feature file given with the job that sits in one of the library's stores
// must be from the store of the job's own MSA method: a job never reads the
// other method's set. Notes the store on the given entry.
async function checkGivenStores(provided, library, method) {
  if (!library) return;
  const features = await fs.realpath(path.join(library, 'features')).catch(() => null);
  if (!features) return;
  const { methodOfStore } = require('./msaSets'); // loaded here: msaSets needs this file
  for (const given of Object.values(provided)) {
    if (!given.featuresPath || !given.featuresPath.startsWith(features + path.sep)) continue;
    const store = given.featuresPath.slice(features.length + 1).split(path.sep)[0];
    const found = await methodOfStore(features, store);
    if (found !== method) {
      throw new JobFieldError(`A given MSA is from a ${found} set (${store}), but this job's MSA method is ${method}.`);
    }
    given.store = store;
  }
}

// What a job needs to use the library: the content of its msa_config.json, or
// null when it has nothing to do with the library.
async function jobMsaConfig({ site, workspacePath, sequences, mmseqs2, mmseqs2Server = null, userId = null, templates, models, customTemplate, inputJsonFilename, preparedFilename, outputDir, moduleFolder = null }) {
  // A custom template only takes effect through abcfold's own search.
  if (customTemplate) return null;
  const library = absolute(site.LIBRARY_DIR);
  const provided = await givenMsas(sequences, [workspacePath, library, moduleFolder]);
  if (!library && Object.keys(provided).length === 0) return null;
  await checkGivenStores(provided, library, mmseqs2 ? 'mmseqs2' : 'jackhmmer');
  return {
    schema: 1,
    input: inputJsonFilename,
    prepared: preparedFilename,
    report: REPORT_FILE,
    outputDir,
    library,
    databases: absolute(site.DATABASE_DIR),
    search: mmseqs2 ? 'mmseqs2' : 'database',
    // the same, by its name in the feature store, and where MMseqs2 runs
    method: mmseqs2 ? 'mmseqs2' : 'jackhmmer',
    mmseqs2Server: mmseqs2 ? mmseqs2Server : null,
    // written into the provenance of what the job adds to the library
    userId: Number.isSafeInteger(userId) ? userId : null,
    templates: !!templates,
    searchCpus: SEARCH_CPUS,
    templateEnv: ENV_NAME.test(site.TEMPLATE_ENV || '') ? site.TEMPLATE_ENV : DEFAULT_TEMPLATE_ENV,
    models,
    provided
  };
}

// The files a job using the library gets besides its own.
async function jobFilesFor(configText) {
  if (!configText) return [];
  return [[HELPER_FILE, await fs.readFile(HELPER_PATH, 'utf8')], [CONFIG_FILE, configText],
    [TEMPLATE_FILE, await fs.readFile(TEMPLATE_PATH, 'utf8')], [THREADS_FILE, await fs.readFile(THREADS_PATH, 'utf8')]];
}

const SOURCES = ['library', 'library-fragment', 'provided', 'computed', 'none'];
const SEARCHES = ['mmseqs2', 'database'];
const METHOD_NAMES = ['jackhmmer', 'mmseqs2'];
const text = (value, max = 200) => (typeof value === 'string' ? value.slice(0, max) : null);
const count = value => (Number.isSafeInteger(value) && value >= 0 ? value : null);
const oneOf = (value, list) => (list.includes(value) ? value : null);
const objects = (value, max) => (Array.isArray(value) ? value.slice(0, max).filter(v => v && typeof v === 'object') : []);

function software(value) {
  if (!value || typeof value !== 'object') return {};
  return Object.fromEntries(['abcfold', 'alphafold3', 'alphapulldown', 'python']
    .filter(name => typeof value[name] === 'string').map(name => [name, value[name].slice(0, 60)]));
}

const databases = value => objects(value, 40).map(d => ({ name: text(d.name), bytes: count(d.bytes), modified: text(d.modified, 10) }));

// The job wrote the report, so only known fields of known shapes are kept.
function cleanReport(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.chains)) return null;
  return {
    search: oneOf(raw.search, SEARCHES),
    method: oneOf(raw.method, METHOD_NAMES),
    mmseqs2Server: oneOf(raw.mmseqs2Server, ['public', 'local']),
    templates: raw.templates === true,
    used: raw.used === true,
    note: text(raw.note, 500),
    checkedAt: text(raw.checkedAt, 40),
    software: software(raw.software),
    databases: databases(raw.databases),
    chains: objects(raw.chains, 100).map(chain => ({
      ids: (Array.isArray(chain.ids) ? chain.ids : []).slice(0, 60).map(id => String(id).slice(0, 8)),
      length: count(chain.length),
      source: oneOf(chain.source, SOURCES),
      set: text(chain.set),
      file: text(chain.file),
      range: Array.isArray(chain.range) && chain.range.length === 2 ? chain.range.map(count) : null,
      computedWith: oneOf(chain.computedWith, SEARCHES),
      method: oneOf(chain.method, METHOD_NAMES),
      store: text(chain.store),
      provenance: chain.provenance && typeof chain.provenance === 'object'
        ? { legacy: chain.provenance.legacy === true, sha256: /^[0-9a-f]{64}$/.test(chain.provenance.sha256) ? chain.provenance.sha256 : null }
        : null,
      computedAt: text(chain.computedAt, 40),
      maxTemplateDate: text(chain.maxTemplateDate, 10),
      writtenTo: text(chain.writtenTo),
      templatesRedone: chain.templatesRedone === true,
      databases: databases(chain.databases),
      software: software(chain.software)
    }))
  };
}

// The report in a job's folder, cleaned; null when there is none to read.
async function readReport(jobDir) {
  let handle;
  try {
    const opened = await openJobFile(jobDir, REPORT_FILE);
    handle = opened.handle;
    if (opened.stat.size > MAX_REPORT_BYTES) return null;
    return cleanReport(JSON.parse(await handle.readFile('utf8')));
  } catch (err) {
    return null;
  } finally {
    if (handle) await handle.close();
  }
}

// Keeps the job row's copy of the report up to date.
async function recordReport(conn, job) {
  if (!job.msa_config) return;
  const report = await readReport(job.output_dir);
  if (!report) return;
  const stored = JSON.stringify(report);
  if (stored !== job.msa_sources) {
    await conn.query('UPDATE abcfold_jobs SET msa_sources = ? WHERE id = ?', [stored, job.id]);
  }
}

module.exports = {
  sequenceKey, jobMsaConfig, jobFilesFor,
  cleanReport, readReport, recordReport
};
