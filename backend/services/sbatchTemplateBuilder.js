// Builds the sbatch script text for a job draft. abcfoldRoutes.js's POST
// /jobs/:id/submit writes this text to disk itself, as workDir/submit.sh -
// the Slurm module requires workDir to already exist with that exact
// script (and any input files) in place before it will submit it
// (docs/MFF-Module-SLURM_slurm-config.md); it never touches the filesystem
// itself. sbatch runs the job with workDir as its cwd (`sbatch --chdir`),
// so this script's own relative paths (input JSON, outputDir) resolve
// against workDir with no absolute paths needed.

// ABCFold is single-GPU, single-node by its own fixed nature - never
// requested from anywhere, never user-configurable. `resources` (partition/
// gres/cpusPerTask/mem/time - see buildSbatchScript's own params) is NOT a
// constant like this: partition comes from live cluster detection, the
// rest are this module's own configured defaults, both resolved by the
// caller (backend/routes/abcfoldRoutes.js's resolveClusterResources())
// before this function ever runs - this file just writes out whatever it's
// handed.
const path = require('path');
const fields = require('./jobFields');

const NODES = 1;
const NTASKS = 1;

// An export line for each setting that holds a full path; the others are left out.
function sitePaths(values) {
  return Object.entries(values)
    .filter(([, value]) => typeof value === 'string' && path.isAbsolute(value) && !/[\0-\x1f]/.test(value)) // eslint-disable-line no-control-regex
    .map(([name, value]) => `export ${name}=${fields.sitePath(value, name)}`);
}

// preparedCommand: set for a job that uses the shared MSA library - the same
// abcfold command on the prepared input, without a search.
function buildSbatchScript({ slug, settings, abcfoldCommand, preparedCommand, partialCommand, outputDir, email, resources, site = {}, modelParams }) {
  // Checked here, so no caller can write a script with an unchecked value.
  const envName = fields.envName(settings.env_name);
  const mailType = fields.mailType(settings.slurm_mail_type);
  const mailUser = fields.mailAddress(email);
  const lines = [
    // Not interactive (-i): that prints job-control warnings into every job's
    // output. The environment is found and activated below instead.
    '#!/bin/bash',
    // sbatch splits #SBATCH directive values on whitespace, so the raw job
    // name (which may contain spaces) can't be used here - slug is already
    // sanitized to a single dash-separated token.
    `#SBATCH --job-name=${slug}`,
    // No --account: a login is not an accounting account, and how the job is
    // attributed is the Slurm module's own business.
    `#SBATCH --nodes=${NODES}`,
    `#SBATCH --ntasks=${NTASKS}`,
    // partition/gres: partition comes from live cluster detection
    // (backend/services/slurmClient.js's listGpuPartitions(), no admin
    // config needed - falls back to settings.default_partition only if
    // that detection itself came back empty), gres is computed directly
    // from the requested GPU count. cpus-per-task/mem/time are this
    // module's own configured resource request (Setup tab), not looked
    // up from anywhere - see backend/routes/abcfoldRoutes.js's
    // resolveClusterResources().
    `#SBATCH --partition=${fields.partition(resources.partition)}`,
    `#SBATCH --gres=gpu:${fields.gpus(String(resources.gres).replace(/^gpu:/, ''))}`,
    `#SBATCH --cpus-per-task=${fields.cpus(resources.cpusPerTask)}`,
    `#SBATCH --mem=${fields.memory(resources.mem)}`,
    `#SBATCH --time=${fields.wallTime(resources.time)}`,
    // Relative paths - workDir is already this job's cwd (see file header
    // comment). The Slurm module's own submission always passes explicit
    // --output/--error to sbatch itself, which takes precedence over
    // these every time a job runs through this module's normal flow
    // (docs/MFF-Module-SLURM_slurm-config.md) - included anyway so this
    // script stays correct and self-documenting if it's ever copied out
    // and run directly with a plain `sbatch submit.sh`.
    '#SBATCH --output=slurm.out',
    '#SBATCH --error=slurm.err'
  ];

  if (mailUser) {
    lines.push(`#SBATCH --mail-user=${mailUser}`);
    if (mailType) lines.push(`#SBATCH --mail-type=${mailType}`);
  } else {
    lines.push('# --mail-user omitted - no email on record for this core account');
    lines.push('# (coreApi.listUsers() has no email value for this user).');
  }

  const activationLines = activation(settings.env_manager, envName, site);

  lines.push(
    '',
    'set -euo pipefail',
    '',
    // No mkdir of the output folder: ABCFold makes it itself and stops with
    // "Directory output already exists" when it is there already (seen on a
    // real run, 2026-12).
    ...activationLines,
    '',
    // GPU/framework setup: MIG slices need CUDA_VISIBLE_DEVICES set to the MIG
    // UUID (harmless on other nodes), Protenix needs LAYERNORM_TYPE=torch, and
    // JAX/XLA needs the custom-kernel-fusion workaround. Written for
    // `set -euo pipefail`: ${CUDA_VISIBLE_DEVICES:-} because a bare reference
    // aborts under -u when unset, and the nvidia-smi output is captured before
    // grepping because `nvidia-smi -L | grep -q` can fail under pipefail.
    'GPU_LIST=$(nvidia-smi -L || true)',
    'if grep -q "MIG-" <<< "$GPU_LIST"; then',
    '  export CUDA_VISIBLE_DEVICES=$(grep -o "MIG-[0-9a-f-]*" <<< "$GPU_LIST" | head -1)',
    'fi',
    // Shell parameter expansion, not a JS template - single-quoted on purpose.
    // eslint-disable-next-line no-template-curly-in-string
    'echo "CUDA_VISIBLE_DEVICES=${CUDA_VISIBLE_DEVICES:-}"',
    '',
    'export LAYERNORM_TYPE=torch',
    'export XLA_FLAGS="--xla_disable_hlo_passes=custom-kernel-fusion-rewriter"',
    // Where this site's databases and model are, for an ABCFold installation
    // that takes them from the environment when it starts AlphaFold 3.
    ...sitePaths({ ABCFOLD_DB_DIR: site.DATABASE_DIR, ABCFOLD_MODEL_DIR: modelParams }),
    '',
    '# Input JSON referenced by relative filename - place it alongside this',
    '# script before submitting (see file header comment).',
    ...(preparedCommand ? withMsaLibrary(abcfoldCommand, preparedCommand, partialCommand) : [abcfoldCommand]),
    ''
  );

  return lines.join('\n');
}

module.exports = { buildSbatchScript };

// micromamba and conda are usually set up for interactive shells only. When
// the site and the job's environment do not say where the program is, a
// throwaway interactive shell is asked for its path alone; what else that
// shell prints is dropped. Their hooks are not written for `set -u`.
// env_manager is 'micromamba' or 'conda' (checked in abcfoldRoutes.js).
function activation(manager, envName, site) {
  /* eslint-disable no-template-curly-in-string */
  const ask = (format, values, lines) => `$(bash -ic 'printf "${format}" ${values}' 2>/dev/null </dev/null | tail -n ${lines})`;
  if (manager === 'conda') {
    return [
      'set +u',
      'conda_exe=$(command -v conda || true)',
      '[ -n "$conda_exe" ] || conda_exe=${CONDA_EXE:-}',
      `[ -n "$conda_exe" ] || conda_exe=${ask('\\n%s\\n', '"$CONDA_EXE"', 1)} || true`,
      '[ -n "$conda_exe" ] || { echo "conda was not found for this account." >&2; exit 1; }',
      'eval "$("$conda_exe" shell.bash hook)"',
      `conda activate ${envName}`,
      'set -u'
    ];
  }
  const given = (name, value) => (value ? [`${name}=${fields.sitePath(value, name)}`] : []);
  return [
    'set +u',
    ...given('MAMBA_EXE', site.MAMBA_EXE),
    ...given('MAMBA_ROOT_PREFIX', site.MAMBA_ROOT_PREFIX),
    '[ -n "$MAMBA_EXE" ] || MAMBA_EXE=$(command -v micromamba || true)',
    'if [ -z "$MAMBA_EXE" ] || [ -z "$MAMBA_ROOT_PREFIX" ]; then',
    `  found=${ask('\\n%s\\n%s\\n', '"$MAMBA_EXE" "$MAMBA_ROOT_PREFIX"', 2)} || true`,
    '  [ -n "$MAMBA_EXE" ] || MAMBA_EXE=$(sed -n 1p <<< "$found")',
    '  [ -n "$MAMBA_ROOT_PREFIX" ] || MAMBA_ROOT_PREFIX=$(sed -n 2p <<< "$found")',
    'fi',
    '[ -n "$MAMBA_EXE" ] || { echo "micromamba was not found for this account." >&2; exit 1; }',
    'export MAMBA_EXE',
    // ABCFold starts Boltz and Chai-1 through the micromamba program itself,
    // which it looks for on PATH; the shell hook below only defines a function.
    // eslint-disable-next-line no-template-curly-in-string
    'export PATH="$(dirname "$MAMBA_EXE"):$PATH"',
    'if [ -n "$MAMBA_ROOT_PREFIX" ]; then export MAMBA_ROOT_PREFIX; else unset MAMBA_ROOT_PREFIX; fi',
    'eval "$("$MAMBA_EXE" shell hook --shell bash)"',
    `micromamba activate ${envName}`,
    'set -u'
  ];
  /* eslint-enable no-template-curly-in-string */
}

// The shared MSA library is asked before anything is searched; what a run
// computed is put into it afterwards, also when a later step of the run failed.
// A problem with the library never stops the job: it searches as usual.
// partialCommand (local database search only): the search, run on the prepared
// input, so that only the chains without a stored MSA are searched.
function withMsaLibrary(abcfoldCommand, preparedCommand, partialCommand) {
  return [
    '# Shared MSA library: look up first, search only what it does not have.',
    'status=0',
    'found=0',
    'python3 msa_library.py prepare msa_config.json || found=$?',
    'case $found in',
    `  0) ${preparedCommand} || status=$? ;;`,
    ...(partialCommand ? [`  3) ${partialCommand} || status=$? ;;`] : []),
    `  *) ${abcfoldCommand} || status=$? ;;`,
    'esac',
    'python3 msa_library.py harvest msa_config.json || echo "MSA library: nothing was written to it"',
    'exit $status'
  ];
}
