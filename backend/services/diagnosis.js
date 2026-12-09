// What a person (or the local AI helping them) needs to work out why a job
// went wrong, in one read-only answer: the job's settings, where it is, what
// Slurm said, and the end of its two logs. Nothing here changes anything.
//
// The answer is made safe to hand on: no folder paths of this server (the job
// folder and the workspace around it are written as <job folder> and
// <workspace>), and no script - the settings are listed as plain values.
const path = require('path');
const { readLogTail } = require('./failureReason');
const { TERMINAL_STATES, QUEUED, DRAFT } = require('./jobStates');

const LOG_LINES = 40;
const LOG_CHARS = 6000;
const SEQUENCE_CHARS = 20000;
const SLURM_FIELDS = ['state', 'reason', 'exitCode', 'submittedAt', 'startedAt', 'endedAt', 'elapsed'];
// Roles that may look at anybody's job (core's own names for them).
const STAFF_ROLES = ['administrator', 'developer'];

const isStaff = user => Array.isArray(user && user.roles) && user.roles.some(role => STAFF_ROLES.includes(role));

function parseJson(text) {
  try {
    return text ? JSON.parse(text) : null;
  } catch (err) {
    return null;
  }
}

// What the job was asked to do. run_params is what the Run tab sent; a job
// made before it was kept has only its input JSON, which holds the chains.
function settingsOf(job) {
  const params = parseJson(job.run_params) || {};
  let sequences = Array.isArray(params.sequences) ? params.sequences : null;
  if (!sequences) {
    const input = parseJson(job.input_json) || {};
    sequences = (input.sequences || []).map(entry => {
      const inner = entry.protein || entry.ligand || {};
      return { type: entry.protein ? 'protein' : 'ligand', id: inner.id, sequence: inner.sequence, smiles: inner.smiles, ccd: (inner.ccdCodes || [])[0] };
    });
  }
  return {
    models: Array.isArray(params.models) ? params.models : String(job.models_selected || '').split(',').filter(Boolean),
    sequences: sequences.map(entry => ({
      id: entry.id,
      type: entry.type,
      ...(entry.sequence ? { sequence: String(entry.sequence).slice(0, SEQUENCE_CHARS) } : {}),
      ...(entry.smiles ? { smiles: String(entry.smiles).slice(0, SEQUENCE_CHARS) } : {}),
      ...(entry.ccd ? { ccd: String(entry.ccd) } : {}),
      ...(entry.copies ? { copies: entry.copies } : {})
    })),
    copies: params.copies !== undefined ? params.copies : job.homo_copies,
    modelSeeds: params.modelSeeds,
    msaSearch: params.mmseqs2 ? 'MMseqs2 (public ColabFold service)' : 'local sequence database',
    usesSharedMsaLibrary: !!job.msa_config,
    templates: !!params.templates,
    customTemplate: !!params.customTemplatePath,
    affinity: params.ligandSmiles || params.ligandCcd
      ? { smiles: params.ligandSmiles || undefined, ccd: params.ligandCcd || undefined, chain: params.ligandChain || undefined }
      : null,
    override: !!params.override,
    noVisuals: !!params.noVisuals,
    noServer: !!params.noServer,
    gpuCount: params.gpuCount
  };
}

// What the job asked the cluster for: the five #SBATCH lines, nothing else of
// the script.
function requestedOf(script) {
  const asked = {};
  for (const line of String(script || '').split('\n')) {
    const m = /^#SBATCH --(partition|gres|cpus-per-task|mem|time)=(\S+)\s*$/.exec(line);
    if (m) asked[m[1]] = m[2];
  }
  return asked;
}

// Every folder path of this server out of a piece of text.
function scrub(text, jobDir) {
  let out = String(text || '');
  if (jobDir) {
    const workspace = path.dirname(path.dirname(path.resolve(jobDir)));
    out = out.split(jobDir).join('<job folder>');
    if (workspace.length > 1) out = out.split(workspace).join('<workspace>');
  }
  return out;
}

// The command with its path arguments replaced.
const commandOf = command => String(command || '').replace(/'?\/[^\s']*'?/g, '<path>');

async function logOf(jobDir, name) {
  let text = '';
  try {
    text = await readLogTail(path.join(jobDir, name), LOG_LINES);
  } catch (err) {
    text = '';
  }
  if (text.length > LOG_CHARS) text = text.slice(-LOG_CHARS);
  return scrub(text, jobDir);
}

// slurm: the answer of the Slurm module ({ success, ... }) or null when the job
// is not with Slurm.
async function diagnose(job, slurm) {
  const stage = job.status === DRAFT ? 'draft: not sent to Slurm'
    : job.status === QUEUED ? 'queued: waiting in ABCFold for a free place'
      : job.slurm_job_id ? 'sent to Slurm' : 'not sent to Slurm';
  const [stderr, stdout] = await Promise.all([logOf(job.output_dir, 'slurm.err'), logOf(job.output_dir, 'slurm.out')]);
  let live = null;
  if (slurm) {
    live = slurm.success
      ? Object.fromEntries(SLURM_FIELDS.filter(key => slurm[key] !== undefined).map(key => [key, slurm[key]]))
      : { unavailable: scrub(slurm.error || 'Slurm did not answer', job.output_dir) };
  }
  return {
    job: {
      id: job.id,
      number: `J${job.job_number}`,
      name: job.name,
      status: job.status,
      stage,
      finished: TERMINAL_STATES.includes(job.status),
      exitCode: job.exit_code === undefined ? null : job.exit_code,
      failureReason: job.failure_reason ? scrub(job.failure_reason, job.output_dir) : null,
      createdAt: job.created_at
    },
    slurm: live,
    settings: settingsOf(job),
    requested: requestedOf(job.sbatch_script),
    command: commandOf(job.abcfold_command),
    logs: { stderr, stdout, stderrEmpty: stderr === '', stdoutEmpty: stdout === '', lines: LOG_LINES }
  };
}

module.exports = { diagnose, isStaff, settingsOf, requestedOf, scrub, commandOf, STAFF_ROLES };
