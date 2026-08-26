// Builds the sbatch script text for a job draft. Neither this script nor
// the input JSON it references is written to any real filesystem by this
// module - there is no shared filesystem/exec path available yet (same gap
// as actual Slurm submission itself, see docs/coreApi.md's "Missing:
// module-dependency declaration" section). The script references its input
// JSON by a relative filename; place the two files alongside each other
// before actually submitting this script once that path exists.

function buildSbatchScript({ slug, settings, abcfoldCommand, outputDir }) {
  const lines = [
    '#!/bin/bash',
    // sbatch splits #SBATCH directive values on whitespace, so the raw job
    // name (which may contain spaces) can't be used here - slug is already
    // sanitized to a single dash-separated token.
    `#SBATCH --job-name=${slug}`,
    `#SBATCH --partition=${settings.slurm_partition}`
  ];
  if (settings.slurm_account) lines.push(`#SBATCH --account=${settings.slurm_account}`);
  lines.push(
    `#SBATCH --nodes=${settings.slurm_nodes}`,
    `#SBATCH --ntasks=${settings.slurm_ntasks}`,
    `#SBATCH --cpus-per-task=${settings.slurm_cpus_per_task}`,
    `#SBATCH --gres=${settings.slurm_gres}`,
    `#SBATCH --mem=${settings.slurm_mem}`,
    `#SBATCH --time=${settings.slurm_time}`,
    `#SBATCH --output=${outputDir}/${slug}_%j.out`,
    `#SBATCH --error=${outputDir}/${slug}_%j.err`
  );
  if (settings.slurm_mail_user) lines.push(`#SBATCH --mail-user=${settings.slurm_mail_user}`);
  if (settings.slurm_mail_type) lines.push(`#SBATCH --mail-type=${settings.slurm_mail_type}`);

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
