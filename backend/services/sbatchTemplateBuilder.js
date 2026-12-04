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
const fields = require('./jobFields');

const NODES = 1;
const NTASKS = 1;

// preparedCommand: set for a job that uses the shared MSA library - the same
// abcfold command on the prepared input, without a search.
function buildSbatchScript({ slug, settings, abcfoldCommand, preparedCommand, outputDir, email, resources }) {
  // Checked here, so no caller can write a script with an unchecked value.
  const envName = fields.envName(settings.env_name);
  const mailType = fields.mailType(settings.slurm_mail_type);
  const mailUser = fields.mailAddress(email);
  const lines = [
    // -i (interactive): needed for the micromamba/conda shell hook below to
    // define the `micromamba`/`conda` shell function - a non-interactive bash
    // skips that setup, and `micromamba activate` then fails with "command not
    // found".
    '#!/bin/bash -i',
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

  // env_manager is either 'micromamba' or 'conda' (validated/defaulted in
  // abcfoldRoutes.js's PUT /settings); the two have different shell-hook
  // activation syntax.
  const activationLines = settings.env_manager === 'conda'
    ? ['eval "$(conda shell.bash hook)"', `conda activate ${envName}`]
    : ['eval "$(micromamba shell hook --shell bash)"', `micromamba activate ${envName}`];

  lines.push(
    '',
    'set -euo pipefail',
    '',
    `mkdir -p "${outputDir}"`,
    '',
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
    '',
    '# Input JSON referenced by relative filename - place it alongside this',
    '# script before submitting (see file header comment).',
    ...(preparedCommand ? withMsaLibrary(abcfoldCommand, preparedCommand) : [abcfoldCommand]),
    ''
  );

  return lines.join('\n');
}

module.exports = { buildSbatchScript };

// The shared MSA library is asked before anything is searched; what a run
// computed is put into it afterwards, also when a later step of the run failed.
// A problem with the library never stops the job: it searches as usual.
function withMsaLibrary(abcfoldCommand, preparedCommand) {
  return [
    '# Shared MSA library: look up first, search only what it does not have.',
    'status=0',
    'if python3 msa_library.py prepare msa_config.json; then',
    `  ${preparedCommand} || status=$?`,
    'else',
    `  ${abcfoldCommand} || status=$?`,
    'fi',
    'python3 msa_library.py harvest msa_config.json || echo "MSA library: nothing was written to it"',
    'exit $status'
  ];
}
