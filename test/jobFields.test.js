// What reaches a job script must have a narrow shape, or be quoted.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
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

test('the environment is activated without an interactive script', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'abcfold-activate-'));
  try {
    // stand-ins that only the interactive start-up file of this account names
    const tool = path.join(dir, 'fake-tool');
    await fs.writeFile(tool, `#!/bin/sh
echo 'micromamba() { echo "micromamba $* root=$MAMBA_ROOT_PREFIX"; }'
echo 'conda() { echo "conda $*"; }'
`, { mode: 0o755 });
    await fs.writeFile(path.join(dir, '.bashrc'), `echo noise from the start-up file
export MAMBA_EXE='${tool}' MAMBA_ROOT_PREFIX='${dir}/root' CONDA_EXE='${tool}'
`);
    const run = (manager, site, home = dir) => {
      const text = buildSbatchScript({
        slug: 'a', outputDir: 'output', abcfoldCommand: 'echo ran', email: null, site,
        settings: { env_name: 'abcfold', env_manager: manager },
        resources: { partition: 'gpu', gres: 'gpu:1', cpusPerTask: 8, mem: '64G', time: '1:00:00' }
      });
      assert.ok(text.startsWith('#!/bin/bash\n'));
      const part = text.slice(text.indexOf('set -euo pipefail'), text.indexOf('GPU_LIST='));
      return spawnSync('bash', ['--norc', '-c', `cd "$HOME"\n${part}\necho done`], { env: { HOME: home, PATH: '/usr/bin:/bin' }, encoding: 'utf8' });
    };
    const found = run('micromamba', {});
    assert.strictEqual(found.stdout, `micromamba activate abcfold root=${dir}/root\ndone\n`, found.stderr);
    assert.strictEqual(found.stderr, '');
    const given = run('micromamba', { MAMBA_EXE: tool, MAMBA_ROOT_PREFIX: '/site/root' });
    assert.strictEqual(given.stdout, 'micromamba activate abcfold root=/site/root\ndone\n', given.stderr);
    const conda = run('conda', {});
    assert.strictEqual(conda.stdout, 'conda activate abcfold\ndone\n', conda.stderr);
    const nowhere = path.join(dir, 'empty');
    await fs.mkdir(nowhere);
    // the machine's own start-up files may set these up for everyone
    await fs.writeFile(path.join(nowhere, '.bashrc'), 'unset MAMBA_EXE MAMBA_ROOT_PREFIX CONDA_EXE\n');
    for (const manager of ['micromamba', 'conda']) {
      const missing = run(manager, {}, nowhere);
      assert.strictEqual(missing.status, 1, manager);
      assert.match(missing.stderr, /was not found/);
    }
    assert.throws(() => run('micromamba', { MAMBA_EXE: 'relative/path' }), fields.JobFieldError);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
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
