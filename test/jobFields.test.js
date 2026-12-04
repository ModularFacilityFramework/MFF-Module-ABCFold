// What reaches a job script must have a narrow shape, or be quoted.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const fields = require('../backend/services/jobFields');
const { buildAbcfoldCommand } = require('../backend/services/abcfoldCommandBuilder');
const { buildSbatchScript } = require('../backend/services/sbatchTemplateBuilder');

const command = extra => buildAbcfoldCommand({ inputJsonFilename: 'a.input.json', outputDir: 'output', models: ['boltz'], mmseqs2: true, ...extra });
const script = (settings, resources = {}, email = 'someone@example.org') => buildSbatchScript({
  slug: 'a', outputDir: 'output', abcfoldCommand: 'abcfold', email,
  settings: { env_name: 'abcfold', env_manager: 'micromamba', slurm_mail_type: 'END,FAIL', ...settings },
  resources: { partition: 'gpu', gres: 'gpu:1', cpusPerTask: 8, mem: '64G', time: '24:00:00', ...resources }
});

test('ordinary values make a script', () => {
  const text = script({});
  for (const line of ['#SBATCH --partition=gpu', '#SBATCH --gres=gpu:1', '#SBATCH --mem=64G', '#SBATCH --mail-type=END,FAIL', 'micromamba activate abcfold']) {
    assert.ok(text.includes(line), line);
  }
  assert.ok(script({}, { time: '2-00:00:00' }).includes('--time=2-00:00:00'));
});

test('anything else is refused', () => {
  const bad = ['a;id', 'a id', '$(id)', '`id`', 'a\\nid', 'a|b', "a'b"];
  for (const value of bad) {
    assert.throws(() => script({ env_name: value }), fields.JobFieldError, value);
    assert.throws(() => script({ slurm_mail_type: value }), fields.JobFieldError, value);
    for (const key of ['partition', 'mem', 'time', 'cpusPerTask']) assert.throws(() => script({}, { [key]: value }), fields.JobFieldError, `${key} ${value}`);
    assert.throws(() => command({ ligandCcd: value }), fields.JobFieldError, value);
    assert.throws(() => command({ ligandChain: value }), fields.JobFieldError, value);
  }
  assert.throws(() => command({ ligandSmiles: 'CCO"; id; "' }), fields.JobFieldError);
  assert.ok(!script({}, {}, 'x@y\nid').includes('--mail-user=x'));
});

test('SMILES and paths reach the program as one word, unchanged', () => {
  const smiles = 'C/C=C\\C(=O)[O-].[Na+]$C';
  const template = "/tmp/it's a $(id) file.cif";
  const words = execFileSync('bash', ['-c', `printf '%s\\n' ${command({ ligandSmiles: smiles, customTemplatePath: template })}`], { encoding: 'utf8' }).split('\n');
  assert.strictEqual(words[words.indexOf('--ligand_smiles') + 1], smiles);
  assert.strictEqual(words[words.indexOf('--custom_template') + 1], template);
});

test('a custom template must be a file inside the person\'s own workspace', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'abcfold-template-'));
  try {
    const workspace = path.join(dir, 'ws');
    await fs.mkdir(workspace);
    await fs.writeFile(path.join(workspace, 't.cif'), 'x');
    await fs.writeFile(path.join(dir, 'other.cif'), 'x');
    await fs.symlink(path.join(dir, 'other.cif'), path.join(workspace, 'link.cif'));
    assert.strictEqual(await fields.workspaceFile(workspace, 't.cif'), await fs.realpath(path.join(workspace, 't.cif')));
    for (const value of ['../other.cif', path.join(dir, 'other.cif'), 'link.cif', '.', 'missing.cif']) {
      await assert.rejects(fields.workspaceFile(workspace, value), fields.JobFieldError, value);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
