// Builds the sbatch script text for a job draft. abcfoldRoutes.js's POST
// /jobs/:id/submit writes this text to disk itself, as workDir/submit.sh -
// the Slurm module requires workDir to already exist with that exact
// script (and any input files) in place before it will submit it
// (docs/MFF-Module-SLURM_slurm-config.md); it never touches the filesystem
// itself. sbatch runs the job with workDir as its cwd (`sbatch --chdir`),
// so this script's own relative paths (input JSON, outputDir) resolve
// against workDir with no absolute paths needed.

// ABCFold is single-GPU, single-node by its own fixed nature - never
// requested from anywhere, never user-configurable. Everything else
// cluster-specific (partition/gres/cpus-per-task/mem/time) is NOT a
// constant like this, because those are per-Slurm-installation facts (which
// partition has GPUs, this cluster's own --gres syntax, a sane CPU-per-task
// ratio, reasonable mem/walltime) this module has no business knowing - see
// the resourceProfile fallback branch below, fetched via
// backend/services/slurmClient.js's getResourceProfile().
const NODES = 1;
const NTASKS = 1;

function buildSbatchScript({ slug, settings, abcfoldCommand, outputDir, account, email, resourceProfile }) {
  const lines = [
    '#!/bin/bash',
    // sbatch splits #SBATCH directive values on whitespace, so the raw job
    // name (which may contain spaces) can't be used here - slug is already
    // sanitized to a single dash-separated token.
    `#SBATCH --job-name=${slug}`,
    // account is always present - req.user.username, documented in
    // docs/MFF-Core_module-core-api.md as "the core app login user".
    `#SBATCH --account=${account}`,
    `#SBATCH --nodes=${NODES}`,
    `#SBATCH --ntasks=${NTASKS}`
  ];

  if (resourceProfile) {
    lines.push(
      `#SBATCH --partition=${resourceProfile.partition}`,
      `#SBATCH --cpus-per-task=${resourceProfile.cpusPerTask}`,
      `#SBATCH --gres=${resourceProfile.gres}`,
      `#SBATCH --mem=${resourceProfile.mem}`,
      `#SBATCH --time=${resourceProfile.time}`
    );
  } else {
    lines.push(
      '# Cluster resource profile not available - either no Slurm module is',
      '# installed, or it could not answer this partition/GPU/CPU/mem/time',
      '# lookup right now (see backend/services/slurmClient.js).',
      '# The placeholders below WILL make sbatch reject this script outright -',
      '# that is deliberate, so a blind hand-submission fails loudly instead of',
      '# silently landing on the wrong partition/GPU.',
      '#SBATCH --partition=REQUIRED-not-yet-available',
      '#SBATCH --cpus-per-task=REQUIRED-not-yet-available',
      '#SBATCH --gres=REQUIRED-not-yet-available',
      '#SBATCH --mem=REQUIRED-not-yet-available',
      '#SBATCH --time=REQUIRED-not-yet-available'
    );
  }

  // No --output/--error here on purpose - the Slurm module always writes
  // fixed slurm.out/slurm.err in the job's own working directory regardless
  // of what this script says, so setting these would just be ignored.

  if (email) {
    lines.push(`#SBATCH --mail-user=${email}`);
    if (settings.slurm_mail_type) lines.push(`#SBATCH --mail-type=${settings.slurm_mail_type}`);
  } else {
    lines.push('# --mail-user omitted - no email on record for this core account');
    lines.push('# (coreApi.listUsers() has no email value for this user).');
  }

  // env_manager is either 'micromamba' or 'conda' (validated/defaulted in
  // abcfoldRoutes.js's PUT /settings); the two have different shell-hook
  // activation syntax.
  const activationLines = settings.env_manager === 'conda'
    ? ['eval "$(conda shell.bash hook)"', `conda activate ${settings.env_name}`]
    : ['eval "$(micromamba shell hook --shell bash)"', `micromamba activate ${settings.env_name}`];

  lines.push(
    '',
    'set -euo pipefail',
    '',
    `mkdir -p "${outputDir}"`,
    '',
    ...activationLines,
    '',
    '# Input JSON referenced by relative filename - place it alongside this',
    '# script before submitting (see file header comment).',
    abcfoldCommand,
    ''
  );

  return lines.join('\n');
}

module.exports = { buildSbatchScript };
