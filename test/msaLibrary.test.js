// The shared MSA library: the job's helper (run here with python3 on a made-up
// library) and the server's side of it.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { execFileSync, spawn, spawnSync } = require('child_process');
const { buildAbcfoldCommand } = require('../backend/services/abcfoldCommandBuilder');
const { buildSbatchScript } = require('../backend/services/sbatchTemplateBuilder');
const { jobMsaConfig, jobFilesFor, cleanReport, readReport, sequenceKey } = require('../backend/services/msaLibrary');

const HELPER = path.join(__dirname, '..', 'backend', 'jobscripts', 'msa_library.py');
const noPython = { skip: spawnSync('python3', ['-c', 'import lzma, fcntl']).status !== 0 && 'python3 is not available' };

// 60 residues, and a 40-residue piece of it
const LONG = 'MKTAYIAKQRQISFVKSHFSRQLEERLGLIEVQAPILSRVGDGTQDNLSGAEKAVQVKVK';
const PIECE = LONG.slice(10, 50);
const OTHER = 'GSHMSLFDFFKNKGSAATATDRLKLILAKERTLNLPYMEEMRKEIIAVIQKYTKSSD';

// query, a row with an insertion after residue 15, and a row of gaps over PIECE
const a3m = sequence => `>query\n${sequence}\n>ins\n${sequence.slice(0, 15)}gg${sequence.slice(15)}\n>outside\n${sequence.slice(0, 10)}${'-'.repeat(sequence.length - 10)}\n`;
const mmcif = 'data_1abc\n#\n';

const xz = async (file, value) => {
  await fs.writeFile(file.replace(/\.xz$/, ''), typeof value === 'string' ? value : JSON.stringify(value));
  execFileSync('xz', ['-f', file.replace(/\.xz$/, '')]);
};

const featureFile = (sequence, extra = {}) => ({
  dialect: 'alphafold3', version: 4, name: 'P1', modelSeeds: [42],
  sequences: [{ protein: {
    id: 'A', sequence, modifications: [], unpairedMsa: a3m(sequence), pairedMsa: `>query\n${sequence}\n`,
    templates: [{ mmcif, queryIndices: [0, 12, 13, 55], templateIndices: [5, 6, 7, 8] }], ...extra } }]
});

async function makeWorld() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'abcfold-msa-'));
  const library = path.join(dir, 'library');
  const databases = path.join(dir, 'databases');
  await fs.mkdir(path.join(library, 'features'), { recursive: true });
  await fs.mkdir(databases);
  await fs.writeFile(path.join(databases, 'uniref90_2022_05.fa'), 'x'.repeat(100));
  return { dir, library, databases, done: () => fs.rm(dir, { recursive: true, force: true }) };
}

// the index entry a build writes beside its feature file
async function indexEntry(set, sequence, file) {
  await fs.mkdir(path.join(set, 'index'), { recursive: true });
  await fs.writeFile(path.join(set, 'index', `${sequenceKey(sequence)}.json`), JSON.stringify({ sequence, file }));
}

// A set as the AlphaPulldown module makes one.
async function pulldownSet(world, { name = 'UP1_2026_04_all_v1_0123abcd', bytes = 100, files = { P1: featureFile(LONG) } } = {}) {
  const set = path.join(world.library, 'features', name);
  await fs.mkdir(path.join(set, '.locks'), { recursive: true });
  await fs.writeFile(path.join(set, 'set.json'), JSON.stringify({
    schema: 1, key: name, config: { tag: 'v1', format: 'af3_json', maxTemplateDate: '2021-09-30' },
    environment: { software: { alphapulldown: '2.9' }, databases: [{ name: 'uniref90_2022_05.fa', bytes, modified: '2026-01-05' }] }
  }));
  for (const [protein, content] of Object.entries(files)) {
    await xz(path.join(set, `${protein}_af3_input.json.xz`), content);
    const sequence = content.sequences && content.sequences[0].protein.sequence;
    if (sequence) await indexEntry(set, sequence, `${protein}_af3_input.json.xz`);
  }
  return set;
}

// A job folder as ABCFold writes it, and the helper run in it.
async function job(world, name, sequences, { search = 'mmseqs2', templates = false, models = ['alphafold3'], provided = {}, mmseqs, partial = false } = {}) {
  const folder = path.join(world.dir, name);
  await fs.mkdir(folder);
  await fs.writeFile(path.join(folder, 'in.json'), JSON.stringify({
    dialect: 'alphafold3', version: 2, name,
    sequences: sequences.map((sequence, i) => ({ protein: { id: String.fromCharCode(65 + i), sequence } })), modelSeeds: [1]
  }));
  await fs.writeFile(path.join(folder, 'msa_config.json'), JSON.stringify({
    schema: 1, input: 'in.json', prepared: 'in.msa.json', report: 'msa_sources.json', outputDir: 'output',
    library: world.library, databases: world.databases, search, templates, models, provided, templateEnv: 'pulldown', partial
  }));
  // a stand-in for abcfold's mmseqs2msa; none = the tool fails
  const tool = path.join(folder, 'mmseqs2msa');
  await fs.writeFile(tool, mmseqs === false ? '#!/bin/sh\nexit 3\n' : `#!/usr/bin/env python3
import json, sys
args = sys.argv
data = json.load(open(args[args.index('--input_json') + 1]))
for entry in data['sequences']:
    protein = entry['protein']
    protein.update(unpairedMsa='>query\\n' + protein['sequence'] + '\\n', pairedMsa='', templates=[])
json.dump(data, open(args[args.index('--output_json') + 1], 'w'))
open('mmseqs_args', 'w').write(' '.join(args[1:]) + ' ' + ','.join(e['protein']['sequence'] for e in data['sequences']))
`, { mode: 0o755 });
  const run = (step, more = {}) => spawnSync('python3', [HELPER, step, 'msa_config.json'], {
    cwd: folder, encoding: 'utf8',
    env: { ...process.env, MAMBA_EXE: '', CONDA_EXE: '', ABCFOLD_MMSEQS2MSA: tool, PYTHONDONTWRITEBYTECODE: '1', ...more }
  });
  const read = async file => JSON.parse(await fs.readFile(path.join(folder, file), 'utf8'));
  return { folder, run, read };
}

const sources = report => report.chains.map(c => c.source);

test('an exact chain is reused from an AlphaPulldown set whose databases match', noPython, async () => {
  const world = await makeWorld();
  try {
    const set = await pulldownSet(world);
    const j = await job(world, 'one', [LONG], { search: 'database', templates: true });
    const result = j.run('prepare');
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
    const protein = (await j.read('in.msa.json')).sequences[0].protein;
    assert.strictEqual(protein.unpairedMsa, a3m(LONG));
    assert.strictEqual(protein.pairedMsa, `>query\n${LONG}\n`);
    assert.deepStrictEqual(protein.templates[0].queryIndices, [0, 12, 13, 55]);
    const report = await j.read('msa_sources.json');
    assert.strictEqual(report.used, true);
    assert.deepStrictEqual(sources(report), ['library']);
    assert.strictEqual(report.chains[0].set, path.basename(set));
    assert.strictEqual(report.chains[0].databases[0].name, 'uniref90_2022_05.fa');
    assert.strictEqual(report.chains[0].maxTemplateDate, '2021-09-30');
    // nothing is added when everything was found
    assert.deepStrictEqual(await fs.readdir(path.join(world.library, 'features')), [path.basename(set)]);
    // without templates on the job, none are handed on
    const bare = await job(world, 'bare', [LONG]);
    assert.strictEqual(bare.run('prepare').status, 0);
    assert.deepStrictEqual((await bare.read('in.msa.json')).sequences[0].protein.templates, []);
  } finally {
    await world.done();
  }
});

test('a piece of a library protein gets the MSA and templates cut to its range', noPython, async () => {
  const world = await makeWorld();
  try {
    await pulldownSet(world);
    const j = await job(world, 'piece', [PIECE], { search: 'database', templates: true });
    assert.strictEqual(j.run('prepare').status, 0);
    const protein = (await j.read('in.msa.json')).sequences[0].protein;
    // the insertion keeps its place; the row with only gaps there is dropped
    assert.strictEqual(protein.unpairedMsa, `>query\n${PIECE}\n>ins\n${PIECE.slice(0, 5)}gg${PIECE.slice(5)}\n`);
    assert.deepStrictEqual(protein.templates, [{ mmcif, queryIndices: [2, 3], templateIndices: [6, 7] }]);
    const report = await j.read('msa_sources.json');
    assert.deepStrictEqual([report.chains[0].source, report.chains[0].range], ['library-fragment', [11, 50]]);
    // too short to be trusted as a piece
    const short = await job(world, 'short', [LONG.slice(0, 20)], { search: 'database' });
    assert.strictEqual(short.run('prepare').status, 1);
  } finally {
    await world.done();
  }
});

test('other database versions are not used', noPython, async () => {
  const world = await makeWorld();
  try {
    await pulldownSet(world, { bytes: 99 });
    const j = await job(world, 'old', [LONG], { search: 'database' });
    assert.strictEqual(j.run('prepare').status, 1);
    const report = await j.read('msa_sources.json');
    assert.deepStrictEqual([report.used, sources(report)], [false, ['computed']]);
    await assert.rejects(fs.stat(path.join(j.folder, 'in.msa.json')));
  } finally {
    await world.done();
  }
});

test('MMseqs2: only the missing chain is searched, and it is there for the next job', noPython, async () => {
  const world = await makeWorld();
  try {
    // a jackhmmer set: a job asking for MMseqs2 does not read it (no fallback to the other method)
    await pulldownSet(world);
    const first = await job(world, 'first', [LONG, OTHER]);
    const result = first.run('prepare');
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
    const args = await fs.readFile(path.join(first.folder, 'mmseqs_args'), 'utf8');
    assert.ok(args.endsWith(` ${LONG},${OTHER}`) && !args.includes('--templates'), args);
    const report = await first.read('msa_sources.json');
    assert.deepStrictEqual(sources(report), ['computed', 'computed']);
    assert.strictEqual(report.method, 'mmseqs2');
    assert.deepStrictEqual(report.chains.map(c => c.method), ['mmseqs2', 'mmseqs2']);
    const key = report.chains[1].writtenTo;
    assert.match(key, /^abcfold_mmseqs2_[0-9a-f]{8}$/);
    assert.strictEqual(report.chains[1].store, key);
    assert.strictEqual(report.chains[1].provenance.legacy, false);
    assert.match(report.chains[1].provenance.sha256, /^[0-9a-f]{64}$/);

    // the library's new files are readable, never rewritten, and carry no names
    const set = path.join(world.library, 'features', key);
    const names = (await fs.readdir(set)).sort();
    const feature = `seq_${sequenceKey(OTHER).slice(0, 16)}_af3_input.json.xz`;
    assert.deepStrictEqual(names, ['index', 'provenance', `seq_${sequenceKey(LONG).slice(0, 16)}_af3_input.json.xz`, feature, 'set.json'].sort());
    for (const name of names.filter(n => n.endsWith('.xz') || n === 'set.json')) {
      assert.strictEqual((await fs.stat(path.join(set, name))).mode & 0o777, 0o644, name);
    }
    for (const folder of [set, path.join(set, 'index'), path.join(set, 'provenance')]) {
      assert.strictEqual((await fs.stat(folder)).mode & 0o7777, 0o3775, folder);
    }
    const stored = execFileSync('xz', ['-dc', path.join(set, feature)], { encoding: 'utf8' });
    assert.ok(!stored.includes('first'), 'the job name is not stored');
    // its provenance: the method, the tool, the job, and no sequence database
    const provenance = JSON.parse(await fs.readFile(path.join(set, 'provenance', `${sequenceKey(OTHER)}.json`), 'utf8'));
    assert.deepStrictEqual([provenance.schema, provenance.method, provenance.sha256, provenance.store, provenance.file],
      [1, 'mmseqs2', sequenceKey(OTHER), key, feature]);
    assert.strictEqual(provenance.tool.name, 'mmseqs2');
    assert.deepStrictEqual(provenance.databases, []);
    assert.strictEqual(provenance.madeBy.module, 'abcfold');

    const second = await job(world, 'second', [OTHER], { mmseqs: false });
    assert.strictEqual(second.run('prepare').status, 0);
    assert.deepStrictEqual(sources(await second.read('msa_sources.json')), ['library']);
    // a job that asked for the local databases does not take MMseqs2 results
    const local = await job(world, 'local', [OTHER], { search: 'database' });
    assert.strictEqual(local.run('prepare').status, 1);
    // nor does one that wants templates, which were never looked for
    const wants = await job(world, 'wants', [OTHER], { templates: true, mmseqs: false });
    assert.strictEqual(wants.run('prepare').status, 1);
  } finally {
    await world.done();
  }
});

test('library files are only added: an existing one stays, and templates get their own set', noPython, async () => {
  const world = await makeWorld();
  try {
    const script = `import sys; sys.path.insert(0, sys.argv[1])
import msa_library as m
m.write_new(sys.argv[2], 'a', b'first'); m.write_new(sys.argv[2], 'a', b'second')`;
    execFileSync('python3', ['-c', script, path.dirname(HELPER), world.dir], { env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
    assert.strictEqual(await fs.readFile(path.join(world.dir, 'a'), 'utf8'), 'first');
    assert.strictEqual((await fs.stat(path.join(world.dir, 'a'))).nlink, 1);
    assert.ok(!(await fs.readdir(world.dir)).some(name => name.startsWith('.new.')));

    const without = await job(world, 'without', [OTHER]);
    assert.strictEqual(without.run('prepare').status, 0);
    const wanting = await job(world, 'wanting', [OTHER], { templates: true });
    assert.strictEqual(wanting.run('prepare').status, 0);
    const keys = [];
    for (const j of [without, wanting]) keys.push((await j.read('msa_sources.json')).chains[0].writtenTo);
    assert.notStrictEqual(keys[0], keys[1]);
    const next = await job(world, 'next', [OTHER], { templates: true, mmseqs: false });
    assert.strictEqual(next.run('prepare').status, 0);
  } finally {
    await world.done();
  }
});

test('environment.json stands in until set.json has it; hidden files are left alone', noPython, async () => {
  const world = await makeWorld();
  try {
    const set = await pulldownSet(world);
    const info = JSON.parse(await fs.readFile(path.join(set, 'set.json'), 'utf8'));
    await fs.writeFile(path.join(set, 'set.json'), JSON.stringify({ ...info, environment: null }));
    const before = await job(world, 'before', [LONG], { search: 'database' });
    assert.strictEqual(before.run('prepare').status, 1);
    await fs.writeFile(path.join(set, 'environment.json'), JSON.stringify(info.environment));
    await xz(path.join(set, '.new.P2_af3_input.json.xz'), featureFile(OTHER));
    await indexEntry(set, OTHER, '.new.P2_af3_input.json.xz');
    const after = await job(world, 'after', [LONG], { search: 'database' });
    assert.strictEqual(after.run('prepare').status, 0);
    assert.strictEqual((await after.read('msa_sources.json')).chains[0].databases[0].name, 'uniref90_2022_05.fa');
    const hidden = await job(world, 'hidden', [OTHER], { search: 'database' });
    assert.strictEqual(hidden.run('prepare').status, 1);
  } finally {
    await world.done();
  }
});

test('one store: what a job adds sits beside AlphaPulldown\'s sets, which are looked in first and not changed', noPython, async () => {
  const world = await makeWorld();
  try {
    const own = await job(world, 'own', [LONG]);
    assert.strictEqual(own.run('prepare').status, 0);
    const mine = (await own.read('msa_sources.json')).chains[0].writtenTo;
    const again = await job(world, 'again', [LONG], { mmseqs: false });
    assert.strictEqual(again.run('prepare').status, 0);
    assert.strictEqual((await again.read('msa_sources.json')).chains[0].set, mine);

    const set = await pulldownSet(world, { name: 'zz_theirs' });
    const before = await fs.readdir(path.join(set, 'index'));
    const next = await job(world, 'next', [LONG, OTHER]);
    assert.strictEqual(next.run('prepare').status, 0);
    // an MMseqs2 job reads MMseqs2 sets only
    assert.strictEqual((await next.read('msa_sources.json')).chains[0].set, mine);
    // a local-database job reads AlphaPulldown's, which are not changed
    const local = await job(world, 'local', [LONG], { search: 'database' });
    assert.strictEqual(local.run('prepare').status, 0);
    const used = (await local.read('msa_sources.json')).chains[0];
    assert.deepStrictEqual([used.set, used.method, used.provenance.legacy], ['zz_theirs', 'jackhmmer', true]);
    assert.deepStrictEqual(await fs.readdir(path.join(set, 'index')), before);
    assert.deepStrictEqual(await fs.readdir(world.library), ['features']);
    assert.deepStrictEqual((await fs.readdir(path.join(world.library, 'features'))).sort(), [mine, 'zz_theirs']);
  } finally {
    await world.done();
  }
});

test('the database list and version fingerprint are the ones agreed with AlphaPulldown', noPython, async () => {
  const world = await makeWorld();
  try {
    const seqres = path.join(world.databases, 'pdb_seqres');
    await fs.mkdir(seqres);
    await fs.writeFile(path.join(seqres, 'pdb_seqres.txt'), 'x'.repeat(7));
    await fs.writeFile(path.join(world.databases, 'pdb_seqres.txt'), 'x'.repeat(9));
    // only the template sequences are looked for in the sub-folder
    await fs.writeFile(path.join(seqres, 'uniref90_other.fa'), 'x');
    await fs.writeFile(path.join(world.databases, 'unrelated.fa'), 'x');
    const script = `import json, sys; sys.path.insert(0, sys.argv[1])
import msa_library as m
files = m.database_files(sys.argv[2])
print(json.dumps([m.msa_fingerprint('database', files, {'alphafold3': '3.0.1'}), m.msa_fingerprint('mmseqs2', files, {})]))`;
    const [local, remote] = JSON.parse(execFileSync('python3', ['-c', script, path.dirname(HELPER), world.databases],
      { env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }, encoding: 'utf8' }));
    const sha = value => require('crypto').createHash('sha256').update(JSON.stringify(value)).digest('hex');
    assert.strictEqual(local, sha({ search: 'database', alphafold3: '3.0.1',
      databases: [['uniref90_2022_05.fa', 100]] }));
    assert.strictEqual(remote, sha({ search: 'mmseqs2', alphafold3: null, databases: [] }));

    const j = await job(world, 'stored', [OTHER]);
    assert.strictEqual(j.run('prepare').status, 0);
    const key = (await j.read('msa_sources.json')).chains[0].writtenTo;
    const info = JSON.parse(await fs.readFile(path.join(world.library, 'features', key, 'set.json'), 'utf8'));
    assert.match(info.environment.msaFingerprint, /^[0-9a-f]{64}$/);
    assert.strictEqual(info.environment.msaFingerprintRule, 2);
  } finally {
    await world.done();
  }
});

test('a PDB update does not stop the MSA being reused; old templates are not handed on', noPython, async () => {
  const world = await makeWorld();
  try {
    const set = await pulldownSet(world);
    const info = JSON.parse(await fs.readFile(path.join(set, 'set.json'), 'utf8'));
    // made with other PDB files than the ones here now
    info.environment.databases.push({ name: 'pdb_seqres.txt', bytes: 5 }, { name: 'pdb_2022_09_28_mmcif_files.tar', bytes: 6 });
    await fs.writeFile(path.join(set, 'set.json'), JSON.stringify(info));
    const feature = path.join(set, 'P1_af3_input.json.xz');
    const earlier = new Date(Date.now() - 86400000);
    await fs.utimes(feature, earlier, earlier);
    await fs.mkdir(path.join(world.databases, 'pdb_seqres'));
    await fs.writeFile(path.join(world.databases, 'pdb_seqres', 'pdb_seqres.txt'), 'x'.repeat(8));
    const bare = await job(world, 'bare', [LONG], { search: 'database' });
    assert.strictEqual(bare.run('prepare').status, 0);
    assert.deepStrictEqual((await bare.read('in.msa.json')).sequences[0].protein.templates, []);
    const wanting = await job(world, 'wanting', [LONG], { search: 'database', templates: true });
    assert.strictEqual(wanting.run('prepare').status, 1);
    // templates made after the PDB files changed are used
    const later = new Date(Date.now() + 86400000);
    await fs.utimes(feature, later, later);
    const fresh = await job(world, 'fresh', [LONG], { search: 'database', templates: true });
    assert.strictEqual(fresh.run('prepare').status, 0);
    assert.strictEqual((await fresh.read('in.msa.json')).sequences[0].protein.templates.length, 1);
  } finally {
    await world.done();
  }
});

test('moving the database folder and deleting the mmCIF archive leave the library valid, templates included', noPython, async () => {
  const world = await makeWorld();
  try {
    const set = await pulldownSet(world);
    // made in the old folder, with the PDB sequence file and the mmCIF archive recorded
    const info = JSON.parse(await fs.readFile(path.join(set, 'set.json'), 'utf8'));
    info.environment.databases.push({ name: 'pdb_seqres.txt', bytes: 8, modified: '2026-01-05' }, { name: 'pdb_2022_09_28_mmcif_files.tar', bytes: 6, modified: '2026-01-05' });
    await fs.writeFile(path.join(set, 'set.json'), JSON.stringify(info));
    // the feature file is older than the files in the new folder (a copy gets new dates)
    const earlier = new Date(Date.now() - 86400000);
    await fs.utimes(path.join(set, 'P1_af3_input.json.xz'), earlier, earlier);
    // the new folder: same sequence database and PDB sequence file, no .tar
    await fs.mkdir(path.join(world.databases, 'pdb_seqres'));
    await fs.writeFile(path.join(world.databases, 'pdb_seqres', 'pdb_seqres.txt'), 'x'.repeat(8));
    await fs.mkdir(path.join(world.databases, 'pdb_mmcif', 'mmcif_files'), { recursive: true });
    const wanting = await job(world, 'wanting', [LONG], { search: 'database', templates: true });
    assert.strictEqual(wanting.run('prepare').status, 0);
    const [chain] = (await wanting.read('msa_sources.json')).chains;
    assert.strictEqual(chain.source, 'library');
    assert.strictEqual((await wanting.read('in.msa.json')).sequences[0].protein.templates.length, 1);
    assert.notStrictEqual(chain.templatesRedone, true);
  } finally {
    await world.done();
  }
});

test('a stored MSA without current templates gets them redone alone', noPython, async () => {
  const world = await makeWorld();
  try {
    const set = await pulldownSet(world);
    // made before the PDB files last changed
    const earlier = new Date(Date.now() - 86400000);
    await fs.utimes(path.join(set, 'P1_af3_input.json.xz'), earlier, earlier);
    await fs.mkdir(path.join(world.databases, 'pdb_seqres'));
    await fs.writeFile(path.join(world.databases, 'pdb_seqres', 'pdb_seqres.txt'), 'x');
    // a stand-in for micromamba running the template program
    const runner = path.join(world.dir, 'micromamba');
    await fs.writeFile(runner, `#!/usr/bin/env python3
import json, lzma, sys
args = sys.argv[1:]
assert args[:7] == ['run', '-n', 'pulldown', 'python', 'search_threads.py', '1', 'redo_templates.py'], args
options = dict(a[2:].split('=', 1) for a in args[7:])
name = open(options['fasta_paths']).readline()[1:].strip()
path = options['output_dir'] + '/' + name + '_af3_input.json.xz'
data = json.loads(lzma.open(path).read())
protein = data['sequences'][0]['protein']
protein['templates'] = [{'mmcif': 'data_new', 'queryIndices': [0], 'templateIndices': [1]}]
protein['unpairedMsa'] = '>changed\\n' + protein['sequence'] + '\\n'
open(path, 'wb').write(lzma.compress(json.dumps(data).encode()))
open('redo_args', 'w').write(' '.join(args))
`, { mode: 0o755 });
    // without a way to run it, the job searches as usual
    const without = await job(world, 'without', [LONG], { search: 'database', templates: true });
    assert.strictEqual(without.run('prepare').status, 1);

    const j = await job(world, 'redo', [LONG], { search: 'database', templates: true });
    const result = j.run('prepare', { MAMBA_EXE: runner });
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
    const protein = (await j.read('in.msa.json')).sequences[0].protein;
    assert.strictEqual(protein.templates[0].mmcif, 'data_new');
    // the stored MSA is what is used
    assert.strictEqual(protein.unpairedMsa, a3m(LONG));
    assert.match(await fs.readFile(path.join(j.folder, 'redo_args'), 'utf8'), /--max_template_date=2021-09-30 .*--keep_msas=True/);
    const [chain] = (await j.read('msa_sources.json')).chains;
    assert.deepStrictEqual([chain.source, chain.templatesRedone], ['library', true]);
    assert.match(chain.writtenTo, /^abcfold_af3db_/);
    // the next job needs no search at all
    const next = await job(world, 'next', [LONG], { search: 'database', templates: true });
    assert.strictEqual(next.run('prepare').status, 0);
    assert.strictEqual((await next.read('msa_sources.json')).chains[0].set, chain.writtenTo);
  } finally {
    await world.done();
  }
});

test('when the separate MMseqs2 step fails, the job searches as usual', noPython, async () => {
  const world = await makeWorld();
  try {
    const j = await job(world, 'fails', [OTHER], { mmseqs: false });
    assert.strictEqual(j.run('prepare').status, 1);
    assert.match((await j.read('msa_sources.json')).note, /searching as usual/);
    assert.strictEqual(j.run('harvest').status, 0);
  } finally {
    await world.done();
  }
});

test('what a local database search computed is harvested from AlphaFold 3 and reused', noPython, async () => {
  const world = await makeWorld();
  try {
    const first = await job(world, 'first', [OTHER], { search: 'database' });
    assert.strictEqual(first.run('prepare').status, 1);
    const out = path.join(first.folder, 'output', 'alphafold3_first');
    await fs.mkdir(out, { recursive: true });
    await fs.writeFile(path.join(out, 'first_data.json'), JSON.stringify(featureFile(OTHER, { templates: [] })));
    const result = first.run('harvest');
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
    const key = (await first.read('msa_sources.json')).chains[0].writtenTo;
    assert.match(key, /^abcfold_af3db_[0-9a-f]{8}$/);
    const second = await job(world, 'second', [OTHER], { search: 'database' });
    assert.strictEqual(second.run('prepare').status, 0);
    // the databases change: no longer used
    await fs.writeFile(path.join(world.databases, 'uniref90_2022_05.fa'), 'x'.repeat(101));
    const third = await job(world, 'third', [OTHER], { search: 'database' });
    assert.strictEqual(third.run('prepare').status, 1);
  } finally {
    await world.done();
  }
});

test('local databases without AlphaFold 3: nothing is searched, and the record says so', noPython, async () => {
  const world = await makeWorld();
  try {
    const j = await job(world, 'noaf3', [OTHER], { search: 'database', models: ['boltz'] });
    assert.strictEqual(j.run('prepare').status, 1);
    assert.deepStrictEqual(sources(await j.read('msa_sources.json')), ['none']);
  } finally {
    await world.done();
  }
});

test('templates asked for with another engine: the library stays out of it', noPython, async () => {
  const world = await makeWorld();
  try {
    await pulldownSet(world);
    const j = await job(world, 'boltz', [LONG], { templates: true, models: ['alphafold3', 'boltz'] });
    assert.strictEqual(j.run('prepare').status, 1);
    assert.match((await j.read('msa_sources.json')).note, /AlphaFold 3 alone/);
  } finally {
    await world.done();
  }
});

// a stand-in for micromamba running AlphaPulldown's feature program
async function featureRunner(world) {
  const runner = path.join(world.dir, 'micromamba');
  await fs.writeFile(runner, `#!/usr/bin/env python3
import json, lzma, os, sys
args = sys.argv[1:]
assert args[:2] == ['run', '-n'], args
if args[3] == 'python' and args[4] == '-c':
    print('3.0.4'); sys.exit(0)
assert args[2:7] == ['pulldown', 'python', 'search_threads.py', '1', 'create_individual_features.py'], args
flag = dict(a.lstrip('-').split('=', 1) for a in args[7:])
assert flag['data_pipeline'] == 'alphafold3' and flag['pdb_seqres_database_path'].endswith('pdb_seqres/pdb_seqres.txt'), flag
name, sequence = open(flag['fasta_paths']).read().lstrip('>').split()
open(os.environ['CALLS'], 'a').write(sequence + '\\n')
protein = {'id': 'A', 'sequence': sequence, 'modifications': [], 'unpairedMsa': '>query\\n%s\\n' % sequence,
           'pairedMsa': '>query\\n%s\\n' % sequence, 'templates': []}
with lzma.open(os.path.join(flag['output_dir'], name + '_af3_input.json.xz'), 'wt') as handle:
    json.dump({'dialect': 'alphafold3', 'version': 2, 'name': name, 'sequences': [{'protein': protein}]}, handle)
`, { mode: 0o755 });
  const calls = path.join(world.dir, 'calls');
  await fs.writeFile(calls, '');
  return { env: { MAMBA_EXE: runner, CALLS: calls }, calls: async () => (await fs.readFile(calls, 'utf8')).split('\n').filter(Boolean) };
}

test('local databases: a stored chain is reused and only the missing one is computed, once, and stored', noPython, async () => {
  const world = await makeWorld();
  try {
    await pulldownSet(world);
    const tool = await featureRunner(world);
    // the missing protein is in the job twice
    const first = await job(world, 'mixed', [LONG, OTHER, OTHER], { search: 'database' });
    const result = first.run('prepare', tool.env);
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
    const proteins = (await first.read('in.msa.json')).sequences.map(s => s.protein);
    assert.deepStrictEqual(proteins.map(p => typeof p.unpairedMsa + typeof p.pairedMsa), ['stringstring', 'stringstring', 'stringstring']);
    assert.strictEqual(proteins[0].unpairedMsa, a3m(LONG));
    assert.deepStrictEqual(await tool.calls(), [OTHER]);
    const report = await first.read('msa_sources.json');
    assert.deepStrictEqual(sources(report), ['library', 'computed', 'computed']);
    assert.match(report.chains[1].writtenTo, /^abcfold_af3db_[0-9a-f]{8}$/);
    const second = await job(world, 'again', [LONG, OTHER], { search: 'database' });
    assert.strictEqual(second.run('prepare', tool.env).status, 0);
    assert.deepStrictEqual(sources(await second.read('msa_sources.json')), ['library', 'library']);
    assert.deepStrictEqual(await tool.calls(), [OTHER]);
  } finally {
    await world.done();
  }
});

test('local databases, templates and several engines: the stored MSAs and templates are supplied', noPython, async () => {
  const world = await makeWorld();
  try {
    await pulldownSet(world);
    const j = await job(world, 'two', [LONG], { search: 'database', templates: true, models: ['alphafold3', 'boltz'] });
    const result = j.run('prepare');
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
    const protein = (await j.read('in.msa.json')).sequences[0].protein;
    assert.strictEqual(protein.unpairedMsa, a3m(LONG));
    assert.strictEqual(protein.templates.length, 1);
  } finally {
    await world.done();
  }
});

test('a set says which AlphaFold 3 made it, asked from the environment that runs it', noPython, async () => {
  const world = await makeWorld();
  try {
    const runner = path.join(world.dir, 'micromamba');
    await fs.writeFile(runner, '#!/bin/sh\n[ "$1 $2 $3 $4" = "run -n pulldown python" ] && echo 3.0.4\n', { mode: 0o755 });
    const j = await job(world, 'versioned', [OTHER]);
    assert.strictEqual(j.run('prepare', { MAMBA_EXE: runner }).status, 0);
    const key = (await j.read('msa_sources.json')).chains[0].writtenTo;
    const set = JSON.parse(await fs.readFile(path.join(world.library, 'features', key, 'set.json'), 'utf8'));
    assert.strictEqual(set.environment.software.alphafold3, '3.0.4');
    // a set made by another AlphaFold 3 is not used for a local database search
    await pulldownSet(world);
    const file = path.join(world.library, 'features', 'UP1_2026_04_all_v1_0123abcd', 'set.json');
    const other = JSON.parse(await fs.readFile(file, 'utf8'));
    other.environment.software.alphafold3 = '3.0.0';
    await fs.writeFile(file, JSON.stringify(other));
    const again = await job(world, 'other-version', [LONG], { search: 'database' });
    assert.strictEqual(again.run('prepare', { MAMBA_EXE: runner }).status, 1);
  } finally {
    await world.done();
  }
});

// The one store as AlphaPulldown's backend makes it.
async function oneStore(world, { bytes = 100, version = '3.0.4' } = {}) {
  const features = path.join(world.library, 'features');
  const store = path.join(features, 'msa_v1_0123abcd');
  await fs.mkdir(path.join(store, 'index'), { recursive: true });
  // the pointer lists [name, bytes] pairs, environment.json objects
  await fs.writeFile(path.join(features, 'msa-store.json'),
    JSON.stringify({ dir: 'msa_v1_0123abcd', databases: [['uniref90_2022_05.fa', bytes]] }));
  await fs.writeFile(path.join(store, 'environment.json'), JSON.stringify({
    software: { alphafold3: version, alphapulldown: '2.1.0' }, databases: [{ name: 'uniref90_2022_05.fa', bytes }]
  }));
  return store;
}

async function storeEntry(store, sequence, templates = true) {
  const file = `P9_af3_input.json.xz`;
  await xz(path.join(store, file), featureFile(sequence));
  await fs.writeFile(path.join(store, 'index', `${sequenceKey(sequence)}.json`),
    JSON.stringify({ sha256: sequenceKey(sequence), length: sequence.length, sequence, file, templates, search: 'database' }));
}

const absent = file => fs.stat(file).then(() => false, () => true);

test('one store: a stored MSA is reused whatever its template date, and what is computed goes into it', noPython, async () => {
  const world = await makeWorld();
  try {
    const store = await oneStore(world);
    await storeEntry(store, LONG);
    // PDB files newer than the stored file
    await fs.mkdir(path.join(world.databases, 'pdb_mmcif', 'mmcif_files'), { recursive: true });
    const later = new Date(Date.now() + 86400000);
    await fs.utimes(path.join(world.databases, 'pdb_mmcif', 'mmcif_files'), later, later);
    const tool = await featureRunner(world);
    const first = await job(world, 'one', [LONG, OTHER], { search: 'database', templates: true });
    const result = first.run('prepare', tool.env);
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
    assert.deepStrictEqual(await tool.calls(), [OTHER]);
    const chains = (await first.read('msa_sources.json')).chains;
    assert.deepStrictEqual(chains.map(c => [c.source, c.set || c.writtenTo]),
      [['library', 'msa_v1_0123abcd'], ['computed', 'msa_v1_0123abcd']]);
    const digest = sequenceKey(OTHER);
    const record = JSON.parse(await fs.readFile(path.join(store, 'index', `${digest}.json`), 'utf8'));
    assert.deepStrictEqual([record.file, record.search, record.templates, record.sha256, record.length, record.sequence],
      [`seq_${digest.slice(0, 16)}_af3_input.json.xz`, 'database', true, digest, OTHER.length, OTHER]);
    assert.ok(!(await absent(path.join(store, record.file))));
    assert.ok(!(await absent(path.join(store, '.locks', `seq_${digest.slice(0, 16)}.lock`))));
    assert.deepStrictEqual((await fs.readdir(path.join(world.library, 'features'))).sort(), ['msa-store.json', 'msa_v1_0123abcd']);
    const second = await job(world, 'two', [OTHER], { search: 'database' });
    assert.strictEqual(second.run('prepare', tool.env).status, 0);
    assert.deepStrictEqual(await tool.calls(), [OTHER]);
    // an MMseqs2 result never goes into the store
    const third = await job(world, 'three', [LONG.slice(1) + 'K']);
    assert.strictEqual(third.run('prepare', tool.env).status, 0);
    assert.match((await third.read('msa_sources.json')).chains[0].writtenTo, /^abcfold_mmseqs2_/);
  } finally {
    await world.done();
  }
});

test('one store: an uncompressed stored file is read too', noPython, async () => {
  const world = await makeWorld();
  try {
    const store = await oneStore(world);
    await fs.writeFile(path.join(store, 'P9_af3_input.json'), JSON.stringify(featureFile(LONG)));
    await fs.writeFile(path.join(store, 'index', `${sequenceKey(LONG)}.json`), JSON.stringify(
      { sha256: sequenceKey(LONG), length: LONG.length, sequence: LONG, file: 'P9_af3_input.json', templates: true, search: 'database' }));
    const tool = await featureRunner(world);
    const j = await job(world, 'plain', [LONG], { search: 'database' });
    assert.strictEqual(j.run('prepare', tool.env).status, 0);
    assert.deepStrictEqual(await tool.calls(), []);
    assert.deepStrictEqual(sources(await j.read('msa_sources.json')), ['library']);
  } finally {
    await world.done();
  }
});

test('one store: not used with other databases or another AlphaFold 3', noPython, async () => {
  for (const other of [{ bytes: 101 }, { version: '3.0.0' }]) {
    const world = await makeWorld();
    try {
      const store = await oneStore(world, other);
      await storeEntry(store, LONG);
      const tool = await featureRunner(world);
      const j = await job(world, 'one', [LONG], { search: 'database' });
      assert.strictEqual(j.run('prepare', tool.env).status, 0);
      assert.deepStrictEqual(await tool.calls(), [LONG], JSON.stringify(other));
      assert.match((await j.read('msa_sources.json')).chains[0].writtenTo, /^abcfold_af3db_/);
      assert.ok(await absent(path.join(store, '.locks')));
    } finally {
      await world.done();
    }
  }
});

test('one store: a protein another job is computing is waited for, not computed again', noPython, async () => {
  const world = await makeWorld();
  try {
    const store = await oneStore(world);
    await storeEntry(store, OTHER);
    await fs.mkdir(path.join(store, '.locks'));
    // the other job: holds the lock on the file it is writing, then lets go
    const lock = path.join(store, '.locks', 'P9.lock');
    const own = path.join(store, '.locks', `seq_${sequenceKey(OTHER).slice(0, 16)}.lock`);
    const holder = spawn('python3', ['-c', `import fcntl, sys, time
handles = [open(p, 'a') for p in sys.argv[1:]]
for h in handles:
    fcntl.flock(h, fcntl.LOCK_EX)
print('held', flush=True)
time.sleep(2)
`, lock, own]);
    await new Promise(resolve => holder.stdout.once('data', resolve));
    const tool = await featureRunner(world);
    const j = await job(world, 'waits', [OTHER], { search: 'database' });
    const result = j.run('prepare', tool.env);
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
    assert.deepStrictEqual(await tool.calls(), []);
    assert.deepStrictEqual(sources(await j.read('msa_sources.json')), ['library']);
  } finally {
    await world.done();
  }
});

test('unsound library files are passed over', noPython, async () => {
  const world = await makeWorld();
  try {
    const wrongMsa = featureFile(LONG, { unpairedMsa: `>query\n${OTHER}\n` });
    const set = await pulldownSet(world, { files: { P1: wrongMsa } });
    await xz(path.join(set, 'P2_af3_input.json.xz'), 'not json');
    const secret = path.join(world.dir, 'elsewhere');
    await fs.mkdir(secret);
    await xz(path.join(secret, 'x_af3_input.json.xz'), featureFile(OTHER));
    await fs.symlink(path.join(secret, 'x_af3_input.json.xz'), path.join(set, 'P3_af3_input.json.xz'));
    await indexEntry(set, OTHER, 'P3_af3_input.json.xz');
    // an index entry that points outside the set
    await fs.writeFile(path.join(set, 'index', `${sequenceKey(PIECE)}.json`),
      JSON.stringify({ sequence: PIECE, file: '../../../elsewhere/x_af3_input.json.xz' }));
    for (const [name, sequence] of [['a', LONG], ['b', OTHER], ['c', PIECE]]) {
      const j = await job(world, name, [sequence], { search: 'database' });
      assert.strictEqual(j.run('prepare').status, 1, name);
    }
  } finally {
    await world.done();
  }
});

test('a file being written by a build is left alone', noPython, async () => {
  const world = await makeWorld();
  try {
    const set = await pulldownSet(world);
    const lock = path.join(set, '.locks', 'P1.lock');
    await fs.writeFile(lock, '');
    const j = await job(world, 'locked', [LONG], { search: 'database' });
    const holder = `import fcntl, subprocess, sys
handle = open(sys.argv[1], 'w'); fcntl.flock(handle, fcntl.LOCK_EX)
sys.exit(subprocess.run(sys.argv[2:]).returncode)`;
    const held = spawnSync('python3', ['-c', holder, lock, 'python3', HELPER, 'prepare', 'msa_config.json'],
      { cwd: j.folder, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
    assert.strictEqual(held.status, 1);
    assert.strictEqual(j.run('prepare').status, 0);
  } finally {
    await world.done();
  }
});

test('an MSA file given with the job is used for its chain', noPython, async () => {
  const world = await makeWorld();
  try {
    const file = path.join(world.dir, 'given.a3m');
    await fs.writeFile(file, a3m(OTHER));
    const features = path.join(world.dir, 'given_af3_input.json.xz');
    await xz(features, featureFile(LONG));
    const j = await job(world, 'given', [OTHER, LONG], {
      search: 'database',
      provided: { [sequenceKey(OTHER)]: { unpairedMsaPath: file }, [sequenceKey(LONG)]: { featuresPath: features } }
    });
    const result = j.run('prepare');
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
    const [one, two] = (await j.read('in.msa.json')).sequences.map(s => s.protein);
    assert.strictEqual(one.unpairedMsa, a3m(OTHER));
    assert.strictEqual(two.pairedMsa, `>query\n${LONG}\n`);
    assert.deepStrictEqual(sources(await j.read('msa_sources.json')), ['provided', 'provided']);
  } finally {
    await world.done();
  }
});

test('the server: when a job uses the library, and which given files it accepts', async () => {
  const world = await makeWorld();
  try {
    const workspace = path.join(world.dir, 'ws');
    await fs.mkdir(workspace);
    await fs.writeFile(path.join(workspace, 'm.a3m'), '>q\nAA\n');
    await fs.writeFile(path.join(world.dir, 'outside.a3m'), '>q\nAA\n');
    const base = {
      site: {}, workspacePath: workspace, sequences: [{ type: 'protein', id: 'A', sequence: 'mkt' }], mmseqs2: true,
      templates: false, models: ['boltz'], customTemplate: false, inputJsonFilename: 'a.json',
      preparedFilename: 'a.msa.json', outputDir: 'output'
    };
    assert.strictEqual(await jobMsaConfig(base), null, 'no library set up, nothing given');
    const site = { LIBRARY_DIR: world.library, DATABASE_DIR: world.databases };
    const config = await jobMsaConfig({ ...base, site });
    assert.deepStrictEqual([config.library, config.databases, config.search], [world.library, world.databases, 'mmseqs2']);
    assert.strictEqual(await jobMsaConfig({ ...base, site, customTemplate: true }), null);

    const given = path => ({ ...base, sequences: [{ type: 'protein', id: 'A', sequence: 'mkt', unpairedMsaPath: path }] });
    const own = await jobMsaConfig(given(path.join(workspace, 'm.a3m')));
    assert.deepStrictEqual(Object.keys(own.provided), [sequenceKey('MKT')]);
    await assert.rejects(jobMsaConfig(given(path.join(world.dir, 'outside.a3m'))), /inside your own workspace/);
    await assert.rejects(jobMsaConfig(given(`${workspace}/../outside.a3m`)), /inside your own workspace/);
    await assert.rejects(jobMsaConfig(given('/etc/passwd')), /inside your own workspace/);
    assert.strictEqual(await jobMsaConfig(given(path.join(workspace, 'not-there.a3m'))), null);

    assert.deepStrictEqual(await jobFilesFor(null), []);
    const files = await jobFilesFor('{}');
    assert.deepStrictEqual(files.map(f => f[0]), ['msa_library.py', 'msa_config.json', 'redo_templates.py', 'search_threads.py']);
    assert.strictEqual(config.templateEnv, 'alphafold3_alphapulldown');
    assert.strictEqual(files[0][1], await fs.readFile(HELPER, 'utf8'));
  } finally {
    await world.done();
  }
});

test('the job script asks the library first and searches only without it', () => {
  const options = { inputJsonFilename: 'a.json', outputDir: 'output', models: ['alphafold3'], mmseqs2: true, templates: true };
  const searching = buildAbcfoldCommand(options);
  const prepared = buildAbcfoldCommand({ ...options, inputJsonFilename: 'a.msa.json', prepared: true });
  assert.strictEqual(prepared, 'abcfold a.msa.json output -a');
  const build = preparedCommand => buildSbatchScript({
    slug: 'a', settings: { env_name: 'abcfold', env_manager: 'conda' }, abcfoldCommand: searching, preparedCommand,
    outputDir: 'output', resources: { partition: 'gpu', gres: 'gpu:1', cpusPerTask: 8, mem: '64G', time: '1:00:00' }
  });
  assert.ok(!build(undefined).includes('msa_library'));
  const script = build(prepared);
  assert.ok(script.includes(`if python3 msa_library.py prepare msa_config.json; then\n  ${prepared} || status=$?\nelse\n  ${searching} || status=$?\nfi\n`), script);
  assert.match(script, /msa_library\.py harvest msa_config\.json \|\| echo/);
  assert.match(script, /exit \$status\n$/);
});

test('the job script exports the site\'s database and model folders, and nothing when they are not set', () => {
  const build = (site, modelParams) => buildSbatchScript({
    slug: 'a', settings: { env_name: 'abcfold', env_manager: 'conda' }, abcfoldCommand: 'abcfold a.json output -a',
    outputDir: 'output', site, modelParams, resources: { partition: 'gpu', gres: 'gpu:1', cpusPerTask: 8, mem: '64G', time: '1:00:00' }
  });
  const script = build({ DATABASE_DIR: '/site/data bases' }, '/site/models');
  assert.ok(script.includes("export ABCFOLD_DB_DIR='/site/data bases'\nexport ABCFOLD_MODEL_DIR='/site/models'\n"), script);
  assert.ok(script.indexOf('export ABCFOLD_DB_DIR') < script.indexOf('\nabcfold a.json'));
  for (const bad of [build({}, ''), build({ DATABASE_DIR: 'relative' }, undefined)]) assert.ok(!/ABCFOLD_(DB|MODEL)_DIR/.test(bad), bad);
});

test('only known fields of a job\'s report are kept', async () => {
  assert.strictEqual(cleanReport({}), null);
  const report = cleanReport({
    used: 'yes', search: 'other', evil: 1, note: 'n'.repeat(900),
    chains: [{ ids: ['A'], source: 'invented', length: -1, set: 5, extra: '<b>', databases: [{ name: 'd', bytes: 3 }] }, null]
  });
  assert.deepStrictEqual([report.used, report.search, report.evil, report.note.length], [false, null, undefined, 500]);
  assert.strictEqual(report.chains.length, 1);
  assert.deepStrictEqual([report.chains[0].source, report.chains[0].length, report.chains[0].set, report.chains[0].extra],
    [null, null, null, undefined]);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'abcfold-report-'));
  try {
    const folder = path.join(dir, 'module-ABCFold', 'J1');
    await fs.mkdir(folder, { recursive: true });
    assert.strictEqual(await readReport(folder), null);
    await fs.writeFile(path.join(dir, 'secret.json'), JSON.stringify({ chains: [] }));
    await fs.symlink(path.join(dir, 'secret.json'), path.join(folder, 'msa_sources.json'));
    assert.strictEqual(await readReport(folder), null, 'a linked report is not read');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('the methods text says what was reused and computed, with day month year dates', () => {
  const source = require('fs').readFileSync(path.join(__dirname, '..', 'frontend', 'msaText.js'), 'utf8').replace(/^export /gm, '');
  const sandbox = { module: { exports: {} } };
  require('vm').runInNewContext(`${source}\nmodule.exports = { methodsText };`, sandbox);
  const text = sandbox.module.exports.methodsText({
    software: { abcfold: '1.1.2' }, databases: [],
    chains: [
      { ids: ['A'], length: 40, source: 'library-fragment', range: [11, 50], set: 'UP1_x', computedWith: 'database', software: {},
        databases: [{ name: 'uniref90.fa', bytes: 1, modified: '2026-01-05' }], maxTemplateDate: '2021-09-30', computedAt: null },
      { ids: ['B', 'C'], source: 'computed', computedWith: 'mmseqs2', computedAt: '2026-12-04T10:00:00Z', writtenTo: 'abcfold_mmseqs2_1', databases: [] }
    ]
  }, () => '04/12/2026 10:00');
  assert.match(text, /Chain A \(40 residues\): reused from the shared MSA library: residues 11–50 of a longer protein; set UP1_x/);
  assert.match(text, /uniref90\.fa \(05\/01\/2026\)/);
  assert.match(text, /templates up to 30\/09\/2021/);
  assert.match(text, /Chain B, C: computed by this job with MMseqs2 \(ColabFold server\) on 04\/12\/2026 10:00; added to the shared MSA library/);
  assert.ok(!/\d{4}-\d{2}-\d{2}/.test(text), text);
});

test('an MMseqs2 store named in msa-stores.json is where MMseqs2 results go and are read, with provenance', noPython, async () => {
  const world = await makeWorld();
  try {
    const features = path.join(world.library, 'features');
    const store = 'mmseqs2_v1_0123abcd';
    await fs.mkdir(path.join(features, store), { recursive: true });
    await fs.writeFile(path.join(features, 'msa-stores.json'), JSON.stringify({ schema: 2, stores: { mmseqs2: { dir: store } } }));
    const first = await job(world, 'first', [OTHER]);
    assert.strictEqual(first.run('prepare', { SLURM_JOB_ID: '4242' }).status, 0);
    const chain = (await first.read('msa_sources.json')).chains[0];
    assert.deepStrictEqual([chain.writtenTo, chain.store, chain.method], [store, store, 'mmseqs2']);
    const provenance = JSON.parse(await fs.readFile(path.join(features, store, 'provenance', `${sequenceKey(OTHER)}.json`), 'utf8'));
    assert.deepStrictEqual([provenance.method, provenance.store, provenance.madeBy.slurmJobId], ['mmseqs2', store, 4242]);
    // the next MMseqs2 job reads it, and says which provenance file stands for it
    const second = await job(world, 'second', [OTHER], { mmseqs: false });
    assert.strictEqual(second.run('prepare').status, 0);
    const reused = (await second.read('msa_sources.json')).chains[0];
    assert.deepStrictEqual([reused.source, reused.set, reused.method, reused.provenance.legacy], ['library', store, 'mmseqs2', false]);
    assert.strictEqual(reused.provenance.sha256, chain.provenance.sha256);
    // a job for the other method does not read it
    const other = await job(world, 'other', [OTHER], { search: 'database' });
    assert.strictEqual(other.run('prepare').status, 1);
  } finally {
    await world.done();
  }
});

test('a feature file given from a store is reported with its method, store and provenance', noPython, async () => {
  const world = await makeWorld();
  try {
    const store = path.join(world.library, 'features', 'msa_v1_0123abcd');
    await fs.mkdir(path.join(store, 'provenance'), { recursive: true });
    const file = path.join(store, 'P1_af3_input.json.xz');
    await xz(file, featureFile(LONG));
    const text = JSON.stringify({ schema: 1, method: 'jackhmmer' });
    await fs.writeFile(path.join(store, 'provenance', `${sequenceKey(LONG)}.json`), text);
    const j = await job(world, 'given', [LONG], { search: 'database', provided: { [sequenceKey(LONG)]: { featuresPath: file, store: 'msa_v1_0123abcd' } } });
    assert.strictEqual(j.run('prepare').status, 0);
    const chain = (await j.read('msa_sources.json')).chains[0];
    assert.deepStrictEqual([chain.source, chain.method, chain.store, chain.provenance.legacy], ['provided', 'jackhmmer', 'msa_v1_0123abcd', false]);
    assert.strictEqual(chain.provenance.sha256, require('crypto').createHash('sha256').update(text).digest('hex'));
  } finally {
    await world.done();
  }
});

test('search_threads.py sets the thread counts of the programs a script starts, and keeps its exit code', noPython, async () => {
  const world = await makeWorld();
  try {
    const wrapper = path.join(path.dirname(HELPER), 'search_threads.py');
    // a stand-in script that starts programs the way AlphaFold 3 does
    const script = path.join(world.dir, 'searches.py');
    await fs.writeFile(script, `import subprocess, sys
for command in (['echo', '--cpu', '8', 'a'], ['echo', '-cpu', '8'], ['echo', '--cpu=8'], ['echo', '--cpu', 'x', 'b']):
    print(subprocess.run(command, capture_output=True, text=True).stdout.strip())
print(' '.join(sys.argv[1:]))
sys.exit(3)
`);
    const run = spawnSync('python3', [wrapper, '1', script, '--one', 'two'], { encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
    assert.strictEqual(run.status, 3, run.stderr);
    assert.deepStrictEqual(run.stdout.trim().split('\n'), ['--cpu 1 a', '-cpu 1', '--cpu=1', '--cpu x b', '--one two']);
    // a missing script or a bad count is refused
    assert.strictEqual(spawnSync('python3', [wrapper, '0', script], { env: process.env }).status, 2);
    assert.strictEqual(spawnSync('python3', [wrapper, '1', path.join(world.dir, 'none.py')], { env: process.env }).status, 2);
  } finally {
    await world.done();
  }
});
