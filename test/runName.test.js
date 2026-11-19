// AlphaFold 3 (the copy this cluster runs, v3.0.2) names its output folder
// after a sanitised form of the input JSON's "name" (spaces to "_", only
// A-Z a-z 0-9 _ - . kept, case preserved), while ABCFold searches output/ for
// the raw name (case-insensitive regex). The module therefore writes the
// sanitised name into the input JSON. These cases are the ones that bit
// (a space: "my test") plus the other characters AF3 rewrites or drops.
const test = require('node:test');
const assert = require('node:assert');
const { sanitiseRunName, resolveRunName, archiveBaseName } = require('../backend/services/runName');
const { buildAf3Input } = require('../backend/services/af3InputBuilder');

const SAFE = /^[A-Za-z0-9_.-]+$/;

test('the production case: a name with a space', () => {
  assert.strictEqual(sanitiseRunName('my test'), 'my_test');
});

test('case is preserved (as AF3 3.0.2 does), several spaces each become an underscore', () => {
  assert.strictEqual(sanitiseRunName('My  Complex A'), 'My__Complex_A');
  assert.strictEqual(sanitiseRunName('Prot1'), 'Prot1');
});

test('slashes and backslashes are dropped, never kept as path parts', () => {
  assert.strictEqual(sanitiseRunName('a/b'), 'ab');
  assert.strictEqual(sanitiseRunName('../etc/passwd'), '..etcpasswd');
  assert.strictEqual(sanitiseRunName('C:\\temp\\x'), 'Ctempx');
});

test('brackets, quotes and other punctuation are dropped', () => {
  assert.strictEqual(sanitiseRunName('complex [v2] (final)'), 'complex_v2_final');
  assert.strictEqual(sanitiseRunName('{x}<y>"z"\'q\'|&;$`'), 'xyzq');
  assert.strictEqual(sanitiseRunName('a+b=c,d:e'), 'abcde');
});

test('underscore, hyphen and dot are kept', () => {
  assert.strictEqual(sanitiseRunName('p53_mdm2-v1.2'), 'p53_mdm2-v1.2');
});

test('non-ASCII letters and symbols are dropped, ASCII around them stays', () => {
  assert.strictEqual(sanitiseRunName('Protéine β-sheet'), 'Protine_-sheet');
  assert.strictEqual(sanitiseRunName('蛋白质 complex'), '_complex');
  assert.strictEqual(sanitiseRunName('naïve 🙂 test'), 'nave__test');
});

test('tabs, newlines and control characters are dropped (only a plain space becomes _)', () => {
  assert.strictEqual(sanitiseRunName('a\tb\nc\u0000d'), 'abcd');
});

test("ABCFold's own search (unescaped, case-insensitive ^name.*) finds AF3's folder for the cleaned name", () => {
  // abcfold.py: re.compile(f"^{name}.*", re.IGNORECASE) over output/*; AF3's
  // folder for a job is sanitised_name, i.e. exactly the cleaned name.
  const typedNames = ['my test', 'Prot1', 'complex [v2] (final)', 'a+b?c', 'p53 / mdm2*', 'x.y-z_1'];
  typedNames.forEach(typed => {
    const runName = resolveRunName(typed, 1);
    const folder = runName;
    assert.ok(new RegExp(`^${runName}.*`, 'i').test(folder), `search for ${runName} misses folder ${folder}`);
  });
  // ...and the raw name was the problem:
  assert.ok(!new RegExp('^my test.*', 'i').test('my_test'));
});

test('the result only ever holds characters AF3 keeps', () => {
  const samples = ['my test', 'a/b', '[x]', 'Ünï cödé', ' leading and trailing ', '😀', 'ok-name_1.0'];
  samples.forEach(s => {
    const out = sanitiseRunName(s);
    if (out) assert.match(out, SAFE, `input ${JSON.stringify(s)}`);
  });
});

test('null / undefined / non-strings do not throw', () => {
  assert.strictEqual(sanitiseRunName(undefined), '');
  assert.strictEqual(sanitiseRunName(null), '');
  assert.strictEqual(sanitiseRunName(12), '12');
});

test('an empty result falls back to job<number>, never empty', () => {
  assert.strictEqual(resolveRunName('蛋白质', 7), 'job7');
  assert.strictEqual(resolveRunName('///', 12), 'job12');
  assert.strictEqual(resolveRunName('   ', 3), '___');   // spaces survive as underscores: a real, non-empty name
  assert.strictEqual(resolveRunName('', 4), 'job4');
  assert.strictEqual(resolveRunName(undefined, 5), 'job5');
  assert.strictEqual(resolveRunName('蛋白质'), 'job');   // preview: no job number yet
});

test('a name of only dots is not a usable folder name and falls back', () => {
  assert.strictEqual(resolveRunName('..', 9), 'job9');
  assert.strictEqual(resolveRunName('.', 9), 'job9');
  assert.strictEqual(resolveRunName('...', 9), 'job9');
  assert.strictEqual(resolveRunName('.a', 9), '.a');
});

test('a normal name is unchanged by resolveRunName', () => {
  assert.strictEqual(resolveRunName('my test', 1), 'my_test');
});

test('the input JSON ABCFold receives carries the cleaned name, not the typed one', () => {
  const typed = 'my test';
  const input = buildAf3Input({
    name: resolveRunName(typed, 1),
    sequences: [{ type: 'protein', id: 'A', sequence: 'MKT' }],
    modelSeeds: [1]
  });
  assert.strictEqual(input.name, 'my_test');
  assert.notStrictEqual(input.name, typed);
  assert.strictEqual(input.dialect, 'alphafold3');
});

test('the download is named after the job number and the user\'s own name (J5-my_test), not run_name', () => {
  assert.strictEqual(archiveBaseName({ id: 50, job_number: 5, name: 'my test', run_name: 'my_test' }), 'J5-my_test');
  // run_name NULL (jobs created before it existed): same result
  assert.strictEqual(archiveBaseName({ id: 50, job_number: 5, name: 'my test', run_name: null }), 'J5-my_test');
  assert.strictEqual(archiveBaseName({ id: 50, job_number: 5, name: 'my test' }), 'J5-my_test');
  // case kept (unlike AF3's own rule it is the user's name), accents stripped, odd characters collapsed
  assert.strictEqual(archiveBaseName({ job_number: 7, name: 'Protéine [v2] / final!' }), 'J7-Proteine_v2_final');
  assert.strictEqual(archiveBaseName({ job_number: 7, name: '  ..hidden..  ' }), 'J7-hidden');
  assert.strictEqual(archiveBaseName({ job_number: 7, name: 'a/b\\c' }), 'J7-a_b_c');
});

test('no usable name at all falls back to J<number>, never "null" or "undefined"', () => {
  assert.strictEqual(archiveBaseName({ job_number: 5, name: '蛋白质' }), 'J5');
  assert.strictEqual(archiveBaseName({ job_number: 5, name: '   ' }), 'J5');
  assert.strictEqual(archiveBaseName({ job_number: 5, name: null, run_name: null }), 'J5');
  assert.strictEqual(archiveBaseName({ job_number: 5 }), 'J5');
  assert.strictEqual(archiveBaseName({ id: 9, name: 'x' }), 'J9-x'); // no job_number: the row id
  ['null', 'undefined', 'NULL'].forEach(bad => {
    assert.ok(!archiveBaseName({ job_number: 5, name: null }).toLowerCase().includes(bad));
    assert.ok(!archiveBaseName({ job_number: null, id: 3, name: undefined }).toLowerCase().includes(bad));
  });
});
