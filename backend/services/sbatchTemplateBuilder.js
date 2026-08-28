// Builds the sbatch script text for a job draft. Neither this script nor
// the input JSON it references is written to any real filesystem by this
// module - there is no shared filesystem/exec path available yet (same gap
// as actual Slurm submission itself, see docs/MFF-Module_ABCFold_coreApi.md's "Missing: Slurm
// job-submission hand-off" section). The script references its input
// JSON by a relative filename; place the two files alongside each other
// before actually submitting this script once that path exists.

// ABCFold is single-GPU, single-node by its own fixed nature - never
// requested from anywhere, never user-configurable. See docs/MFF-Module_ABCFold_coreApi.md's
// "Missing: Slurm resource-profile lookup" section for why everything else
// cluster-specific (partition/gres/cpus-per-task/mem/time) is NOT a
// constant like this - those vary per Slurm installation.
const NODES = 1;
const NTASKS = 1;

function buildSbatchScript({ slug, settings, abcfoldCommand, outputDir, account, email, resourceProfile }) {
  const lines = [
    '#!/bin/bash',
    // sbatch splits #SBATCH directive values on whitespace, so the raw job
    // name (which may contain spaces) can't be used here - slug is already
    // sanitized to a single dash-separated token.
    `#SBATCH --job-name=${slug}`,
    // account is always present - req.user.username, per docs/MFF-Module_ABCFold_coreApi.md's
    // documented req.user shape ("the core app login user").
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
      '# Cluster resource profile not available yet - depends on a Slurm-module',
      '# coreApi.slurm.getResourceProfile() that does not exist yet (see',
      '# docs/MFF-Module_ABCFold_coreApi.md\'s "Missing: Slurm resource-profile lookup" section).',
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
    lines.push('# --mail-user omitted - the core account email is not available yet (see');
    lines.push('# docs/MFF-Module_ABCFold_coreApi.md\'s "Missing: authenticated user email" section).');
  }

  lines.push(
    '',
    'set -euo pipefail',
    '',
    `mkdir -p "${outputDir}"`,
    '',
    'eval "$(micromamba shell hook --shell bash)"',
    `micromamba activate ${settings.micromamba_env}`,
    '',
    '# Input JSON referenced by relative filename - place it alongside this',
    '# script before submitting (see file header comment).',
    abcfoldCommand,
    ''
  );

  return lines.join('\n');
}

module.exports = { buildSbatchScript };
