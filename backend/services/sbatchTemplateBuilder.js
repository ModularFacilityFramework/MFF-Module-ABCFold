// Builds the sbatch script text for a job draft. Neither this script nor
// the input JSON it references is written to any real filesystem by this
// module - there is no shared filesystem/exec path available yet, since
// coreApi has no job-submission hand-off to a Slurm module yet either (no
// coreApi.slurm.*, no shared job-queue table). The script references its
// input JSON by a relative filename; place the two files alongside each
// other before actually submitting this script once that path exists.

// ABCFold is single-GPU, single-node by its own fixed nature - never
// requested from anywhere, never user-configurable. Everything else
// cluster-specific (partition/gres/cpus-per-task/mem/time) is NOT a
// constant like this, because those are per-Slurm-installation facts (which
// partition has GPUs, this cluster's own --gres syntax, a sane CPU-per-task
// ratio, reasonable mem/walltime) this module has no business knowing - see
// the resourceProfile fallback branch below, which stays absent until a
// future Slurm module can supply it via coreApi.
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
      '# Cluster resource profile not available yet - this module has no coreApi',
      '# method to look up this cluster\'s partition/GPU syntax/CPU/mem/time',
      '# limits from a Slurm module (that lookup does not exist in coreApi yet).',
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

  lines.push(
    `#SBATCH --output=${outputDir}/${slug}_%j.out`,
    `#SBATCH --error=${outputDir}/${slug}_%j.err`
  );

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
