// Everything this module needs from core comes through coreApi (passed into
// register() in ../index.js and down to here) - never via a relative require
// into an mff-core checkout. See docs/MFF-Core_module-core-api.md for the full contract.
const express = require('express');
const crypto = require('crypto');
const path = require('path');
const { buildAf3Input, validateAf3Input } = require('../services/af3InputBuilder');
const { parseCopies, firstProtein, chainCopies, copiesSummary } = require('../services/copies');
const { jobScores } = require('../services/scores');
const { buildAbcfoldCommand } = require('../services/abcfoldCommandBuilder');
const { buildSbatchScript } = require('../services/sbatchTemplateBuilder');
const slurmClient = require('../services/slurmClient');
const { resolveRunName, archiveBaseName } = require('../services/runName');
const { zipStream, listZipEntries } = require('../services/zipStream');
const { realJobDir, removeJobFolder, openJobFile, OUTSIDE } = require('../services/jobFiles');
const fields = require('../services/jobFields');
const { jobMsaConfig, readReport, cleanReport } = require('../services/msaLibrary');
const { resolveMsaMethod, methodOfParams } = require('../services/msaMethod');
const { listSets, MAX_SEQUENCES } = require('../services/msaSets');
const { adaptReportPage, LARGEST_ADAPTED_PAGE } = require('../services/reportPages');
const { mintDownloadTicket, checkDownloadTicket } = require('../services/downloadTickets');
const { diagnose } = require('../services/diagnosis');
const siteSettings = require('../services/siteSettings');
const { pipeline } = require('stream/promises');
const { TERMINAL_STATES, QUEUED } = require('../services/jobStates');
const { createStore, withOwnerLock } = require('../services/jobQueue');
const { requestActor, backgroundActor, refreshJobStatus, advanceForActor } = require('../services/queueWorker');
const { jobStorage, jobFolder } = require('../services/jobStorage');
const { projectAccess, whyCannotRun, parseProjectId, readableProjects } = require('../services/projects');
const { queueRemoval, syncOwnerItems } = require('../services/projectItems');
const { Readable } = require('stream');

// Relative subfolder (inside workDir) the abcfold CLI itself writes its
// predicted structures into - just an argument to `abcfold`, unrelated to
// workDir's own existence, which the Slurm module already requires.
const ABCFOLD_OUTPUT_SUBDIR = 'output';
// The Run tab fields that fully describe a job, independent of any
// generated artifact (AF3 input JSON, abcfold command, sbatch script) -
// exactly what RunTab.js's own buildPayload() sends. Whitelisted (not
// req.body verbatim): nothing else a caller sends is kept or used.
const RUN_PARAM_FIELDS = [
  'name', 'sequences', 'modelSeeds', 'models', 'msaMethod', 'msaStore', 'mmseqs2Server', 'mmseqs2', 'templates',
  'customTemplatePath', 'ligandSmiles', 'ligandCcd', 'ligandChain',
  'override', 'noVisuals', 'noServer', 'gpuCount', 'projectId', 'copies'
];
// What is saved with a job: the Run tab's fields, and the MSA method the job
// really got (the person's Setup default when the Run tab named none).
function runParamsOf(body, artifacts) {
  return { ...extractRunParams(body), msaMethod: artifacts.msaMethod, mmseqs2Server: artifacts.mmseqs2Server };
}
function extractRunParams(body) {
  const params = {};
  RUN_PARAM_FIELDS.forEach(field => {
    if (body[field] !== undefined) params[field] = body[field];
  });
  return params;
}

// Slurm's own standard job-state vocabulary (from `sacct`, passed through
// verbatim by slurmClient.getJobStatus() - this module invents none of
// it) that means a job is done and safe to resubmit - as opposed to still
// queued/running, where resubmitting would double-run it. Duplicated in
// frontend/components/ResultsTab.js (frontend and backend can't share a
// JS module directly in this architecture) - keep both lists in sync if
// this ever changes.
// (TERMINAL_STATES comes from services/jobStates.js, shared with the queue.)

// Used whenever a user has no abcfold_settings row yet, so GET always
// returns something PUT can upsert without the frontend special-casing
// "no settings saved yet" vs "existing settings". default_partition/
// default_cpus_per_task/default_mem/default_time are this module's OWN
// resource request - not dependent on any admin having configured
// anything on the Slurm module's side (see resolveClusterResources()
// below for how the actual partition used gets cross-checked against
// live cluster detection). Account, email, and the output-directory base
// aren't here either, for a different reason: they come straight from
// coreApi at request time (req.user.username, coreApi.listUsers() for
// email, coreApi.getUserWorkspacePath() for the workspace path), so
// there's nothing to store in a per-user settings row for them - see
// getRequestContext() below.
const DEFAULT_SETTINGS = {
  slurm_mail_type: 'BEGIN,END,FAIL',
  env_manager: 'micromamba',
  env_name: 'abcfold',
  default_partition: 'gpu',
  default_cpus_per_task: 8,
  default_mem: '64G',
  default_time: '24:00:00',
  default_mmseqs2: 1,
  default_templates: 0
};
const SETTINGS_FIELDS = Object.keys(DEFAULT_SETTINGS);
const ENV_MANAGERS = ['micromamba', 'conda'];

function slugify(text) {
  return text.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') || 'job';
}

// Headers of every report file. The report is a page written by the job, so it
// is shown sandboxed, with an origin of its own; its own scripts, styles and
// structure files then count as "cross-origin", hence the two Cross-Origin /
// Allow-Origin headers. They replace what the application sets on its
// responses.
const REPORT_HEADERS = {
  'Content-Security-Policy': 'sandbox allow-scripts allow-popups allow-downloads',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'cross-origin',
  'Access-Control-Allow-Origin': '*',
  'Cache-Control': 'no-store'
};
const NO_SUCH_FILE = ['ENOENT', 'ENOTDIR', 'ENOTFILE', OUTSIDE];

// A file of the job's report: only inside output/, which must be a real folder.
// ABCFold's own assets live in ".feature_viewer" and ".plots".
function openReportFile(jobDir, segments) {
  return openJobFile(jobDir, path.join(ABCFOLD_OUTPUT_SUBDIR, ...segments), ABCFOLD_OUTPUT_SUBDIR);
}

// A relative path is safe to join onto workDir if every one of its segments
// is a plain name (letters/digits/./-/_ as characters, never a whole
// segment of "." or ".."). Rejects absolute paths and any path-traversal
// attempt, while still allowing one level of nesting for files the abcfold
// CLI writes into its own output/ subfolder (see ABCFOLD_OUTPUT_SUBDIR).
// The Report tab shows ABCFold's own index.html in an iframe. That page loads
// its scripts, stylesheets, plots and structure files by RELATIVE path, so the
// whole output folder has to be served under one URL prefix - fetching the
// html alone and rendering it from a blob (the first attempt) leaves every
// one of those references dangling. An iframe/new tab can't send an
// Authorization header, so access is by a short-lived ticket carried in the
// URL path (a path segment, not a query param, precisely so the relative
// references inherit it). Same idea as the Doppio module's proxy ticket.
const REPORT_ENTRY_FILE = 'index.html';
const REPORT_TICKET_IDLE_TTL_MS = 30 * 60 * 1000;
// In memory on purpose: losing them on a backend restart only means the
// Report tab mints a fresh one on its next open.
const reportTickets = new Map();

function mintReportTicket(jobId) {
  const now = Date.now();
  for (const [ticket, entry] of reportTickets) {
    if (entry.expires < now) reportTickets.delete(ticket);
  }
  const ticket = crypto.randomBytes(24).toString('hex');
  reportTickets.set(ticket, { jobId: String(jobId), expires: now + REPORT_TICKET_IDLE_TTL_MS });
  return ticket;
}

// Every validated hit slides the expiry forward, so a report left open and
// clicked around in doesn't die mid-use.
function checkReportTicket(ticket, jobId) {
  const entry = reportTickets.get(ticket);
  if (!entry || entry.jobId !== String(jobId) || entry.expires < Date.now()) return false;
  entry.expires = Date.now() + REPORT_TICKET_IDLE_TTL_MS;
  return true;
}

function isSafeRelativePath(p) {
  if (!p || path.isAbsolute(p)) return false;
  return p.split('/').every(seg => seg.length > 0 && seg !== '.' && seg !== '..' && /^[\w.-]+$/.test(seg));
}

// account: req.user.username, documented in docs/MFF-Core_module-core-api.md
// as "the current user, for that request".
// email: req.user itself has no email field, but coreApi.listUsers()
// (system-wide list, {id, username, email, ...} per entry) does - find the
// entry matching req.user.id to get the current user's own email.
// workspace: coreApi.getUserWorkspacePath(req.user) - { active, path, reason }.
// active:false (not_configured on this deployment, or forbidden - this
// user's own workspace_storage_enabled checkbox in Users & Groups is off,
// or a filesystem error) means this module has nowhere to write job output,
// so job creation and submission are both refused - see POST /jobs and
// /jobs/:id/submit below.
async function getRequestContext(coreApi, req, ownerId = req.user.id) {
  const account = req.user.username;
  const users = await coreApi.listUsers();
  const currentUser = users.find(u => u.id === ownerId);
  const email = currentUser ? currentUser.email : undefined;
  // an administrator or developer resubmitting another person's job builds it
  // in that person's workspace
  const workspace = ownerId === req.user.id
    ? await coreApi.getUserWorkspacePath(req.user)
    : await backgroundActor(coreApi, ownerId).getWorkspace();

  return { account, email, workspace };
}

// Resolves the partition + gres a job's sbatch script should request.
// partition comes from live cluster detection (slurmClient.listGpuPartitions() -
// no admin configuration needed at all, see docs/MFF-Module-SLURM_slurm-config.md:
// "Detection/stats... work without any of this"). Real detected data on
// this cluster has shown more than one partition reporting gpusPerNode > 0
// at once (e.g. both "cpu" and "gpu") - picking blindly by array order
// would risk landing on the wrong one depending on how the Slurm module
// happens to order its response, so this prefers whichever GPU-capable
// partition's name actually matches settings.default_partition, and only
// falls back to array order if no name match exists. If detection comes
// back with no GPU-capable partition at all (the call failed, or this
// cluster genuinely has none), this falls through to
// settings.default_partition as a plain string - this module owns a real
// resource request outright, it doesn't have to wait on Slurm-side data
// to produce a submittable script. gres is never looked up, always
// computed directly from the GPU count the user actually asked for.
// slurmError/slurmErrorStatus/slurmErrorMessage: partitionsResult's own
// status/error straight through - status 403 means this specific user
// isn't a registered Slurm user at all (docs/MFF-Module-SLURM_slurm-config.md's
// "Access gate"), a real per-user rejection, distinct from every other
// non-2xx/network failure ("unreachable") and from a Slurm MODULE grant
// that core withheld ('no_slurm_module_access') - slurmClient.js's
// describeFailure() decides which, slurmError is its `reason`. Only affects the live
// partitions list and the partition pick's accuracy - it never blocks
// job creation, since default_partition always provides a real value.
async function resolveClusterResources(coreApi, req, settings, gpuCount) {
  const partitionsResult = await slurmClient.listGpuPartitions(slurmClient.asCaller(coreApi, req.headers.authorization));
  // Array.isArray guard: slurmClient.js hard-codes [] on a failed call, but
  // a "successful" (2xx) response with an unexpected body shape from the
  // Slurm module is still possible - without this guard that shape would
  // throw straight out of the .filter() below.
  const partitions = Array.isArray(partitionsResult.data) ? partitionsResult.data : [];
  const slurmError = partitionsResult.reason;
  const slurmErrorStatus = partitionsResult.status;
  const slurmErrorMessage = partitionsResult.error;

  const gpuPartitions = partitions.filter(p => p.gpusPerNode > 0);
  const preferredMatch = gpuPartitions.find(p => p.name === settings.default_partition);
  const chosenPartition = preferredMatch || gpuPartitions[0];
  const partition = chosenPartition ? chosenPartition.name : settings.default_partition;
  const gres = `gpu:${gpuCount}`;

  return { partitions, partition, gres, slurmError, slurmErrorStatus, slurmErrorMessage };
}

// This site's own values, from core's configuration (MODULE_ABCFOLD_*).
function siteConfig(coreApi) {
  return coreApi.getModuleConfig() || {};
}

// The saved values that go into a script, checked; throws JobFieldError.
function checkSettings(values) {
  fields.envName(values.env_name);
  fields.mailType(values.slurm_mail_type);
  fields.partition(values.default_partition);
  fields.cpus(values.default_cpus_per_task);
  fields.memory(values.default_mem);
  fields.wallTime(values.default_time);
}

// Shared by GET, PUT, and POST /settings/preview - normalizes an arbitrary
// request body into a full settings object (every field either the caller's
// own value or DEFAULT_SETTINGS' fallback), the same way PUT's own upsert
// values do. Pulled out so POST /settings/preview can reuse it without
// duplicating PUT's validation.
function normalizeSettings(body) {
  const values = {};
  for (const field of SETTINGS_FIELDS) {
    values[field] = body[field] !== undefined ? body[field] : DEFAULT_SETTINGS[field];
  }
  if (!ENV_MANAGERS.includes(values.env_manager)) values.env_manager = DEFAULT_SETTINGS.env_manager;
  return values;
}

// The model parameters folder as the Setup page gets it. The folder itself is
// shown only to those who may change it; everyone else learns whether it is set.
async function describeModelParams(coreApi, found, user) {
  const canEdit = coreApi.isAdministrator(user);
  return {
    problem: (await siteSettings.checkModelFolder(found.value)).problem,
    set: found.value !== '',
    source: found.source,
    canEdit,
    value: canEdit ? found.stored : null,
    serverValue: canEdit && found.source === 'server' ? found.value : null
  };
}

// Shared by GET and PUT /settings - the settings row plus everything the
// Setup tab needs to show read-only (account/email/workspace/cluster
// resources) and a preview of the sbatch script those settings would
// currently produce.
async function buildSettingsResponse(coreApi, req, settings) {
  const { account, email, workspace } = await getRequestContext(coreApi, req);
  const { partitions, partition, gres, slurmError, slurmErrorStatus, slurmErrorMessage } =
    await resolveClusterResources(coreApi, req, settings, 1);
  const modelParams = await siteSettings.modelParams(coreApi, coreApi.pool);

  // A saved value the script cannot take must not stop the page loading: the
  // person has to be able to correct it, so the preview says what is wrong.
  let sbatchPreview;
  try {
    const previewSlug = 'preview';
    const previewCommand = buildAbcfoldCommand({
      inputJsonFilename: `${previewSlug}.input.json`,
      outputDir: ABCFOLD_OUTPUT_SUBDIR,
      models: ['alphafold3'],
      mmseqs2: !!settings.default_mmseqs2,
      databaseDir: siteConfig(coreApi).DATABASE_DIR,
      templates: !!settings.default_templates,
      modelParamsPath: modelParams.value,
      noServer: true
    });
    sbatchPreview = buildSbatchScript({
      slug: previewSlug,
      settings,
      abcfoldCommand: previewCommand,
      email,
      site: siteConfig(coreApi),
      modelParams: modelParams.value,
      resources: { partition, gres, cpusPerTask: settings.default_cpus_per_task, mem: settings.default_mem, time: settings.default_time }
    });
  } catch (err) {
    if (!(err instanceof fields.JobFieldError)) throw err;
    sbatchPreview = `# No preview: ${err.message}`;
  }

  return {
    ...settings, account, email,
    slurmError, slurmErrorStatus, slurmErrorMessage,
    workspace, partitions, sbatchPreview,
    modelParams: await describeModelParams(coreApi, modelParams, req.user)
  };
}

// Shared by POST /jobs, POST /jobs/preview, and POST /jobs/:id/submit -
// validates a job-definition request body and, if valid, builds the AF3
// input JSON, abcfold command, and sbatch script text those fields would
// produce. Never touches the database beyond a read (settings lookup) and
// never touches the filesystem - callers decide what to do with the
// result. Returns { error: { status, body } } on any validation failure
// (matching an Express handler's own res.status(status).json(body) shape,
// so callers can just forward it), or the generated artifacts with
// error: null. `body || {}`: a request with no JSON body at all (wrong/
// missing Content-Type, or a caller that posts with nothing) leaves
// req.body undefined rather than {} - fall through to the normal "name is
// required" validation error instead of throwing on the destructure below.
// jobNumber: the job's per-owner J<n> number when it already exists (a create,
// computed just before this call, or a resubmit) - only used for the
// run-name fallback; a preview has none.
async function buildJobArtifacts(coreApi, req, conn, body, jobNumber, { preview = false, ownerId = req.user.id, projectId } = {}) {
  const {
    name, sequences, modelSeeds, models,
    msaMethod, mmseqs2, mmseqs2Server, templates, customTemplatePath,
    ligandSmiles, ligandCcd, ligandChain,
    override, noVisuals, noServer,
    gpuCount, copies: sentCopies
  } = body || {};

  if (!name || !name.trim()) return { error: { status: 400, body: { error: 'name is required' } } };
  if (!Array.isArray(sequences) || sequences.length === 0) {
    return { error: { status: 400, body: { error: 'at least one sequence entry is required' } } };
  }
  if (!Array.isArray(models) || models.length === 0) {
    return { error: { status: 400, body: { error: 'at least one model must be selected' } } };
  }
  const modelParams = await siteSettings.modelParams(coreApi, coreApi.pool);
  // Copies: the job's own number is for the first protein; each protein entry
  // may also carry its own. 1-50.
  const parsedCopies = parseCopies(sentCopies);
  if (parsedCopies.error) return { error: { status: 400, body: { error: parsedCopies.error } } };
  if (parsedCopies.copies > 1 && !firstProtein(sequences)) {
    return { error: { status: 400, body: { error: 'Copies need a protein entry to repeat.' } } };
  }
  const perEntry = chainCopies(sequences, parsedCopies.copies);
  if (perEntry.error) return { error: { status: 400, body: { error: perEntry.error } } };
  // the first protein's number, kept on the job (homo_copies)
  const copies = firstProtein(sequences) ? perEntry.counts[sequences.indexOf(firstProtein(sequences))] : 1;
  const requestedGpuCount = Number.isInteger(gpuCount) && gpuCount > 0 ? gpuCount : 1;

  // workspace: the person's own folder, where a custom template or a given MSA
  // may be. storage: where the job itself is written - the project owner's.
  const { email, workspace } = await getRequestContext(coreApi, req, ownerId);
  const storage = await jobStorage(coreApi, ownerId === req.user.id ? req.user : ownerId, projectId, async () => workspace);
  if (!storage.active) {
    return { error: { status: storage.status, body: { error: storage.error } } };
  }
  const ownFolder = workspace.active ? workspace.path : null;
  if (customTemplatePath && !ownFolder) {
    return { error: { status: 400, body: { error: 'A custom template is a file in your own workspace, and you have no storage.' } } };
  }

  const settingsRows = await conn.query('SELECT * FROM abcfold_settings WHERE owner_id = ?', [ownerId]);
  const settings = settingsRows[0] || DEFAULT_SETTINGS;
  const { partition, gres } = await resolveClusterResources(coreApi, req, settings, requestedGpuCount);

  const seeds = (modelSeeds && modelSeeds.length > 0) ? modelSeeds : [1];
  // The user's own name stays as typed (shown in the app, stored as `name`);
  // the AF3 input JSON carries the name AlphaFold 3 itself would derive for
  // its output folder, so ABCFold's search of output/ finds it - see
  // services/runName.js. Never empty.
  const runName = resolveRunName(name, jobNumber);
  const af3Input = buildAf3Input({ name: runName, sequences, modelSeeds: seeds, copies: parsedCopies.copies });
  const inputErrors = validateAf3Input(af3Input);
  if (inputErrors.length > 0) {
    return { error: { status: 400, body: { error: 'Invalid job input', details: inputErrors } } };
  }

  const slug = `${slugify(name).slice(0, 80)}-${Date.now()}`;
  const inputJsonFilename = `${slug}.input.json`;

  let abcfoldCommand;
  let sbatchScript;
  let msaConfig;
  let msa;
  try {
    // the MSA method: named by the caller, else what the older field says,
    // else the person's Setup default (throws JobFieldError for a bad one)
    msa = resolveMsaMethod({ msaMethod, mmseqs2, mmseqs2Server }, !!settings.default_mmseqs2);
    const useMmseqs2 = msa.method === 'mmseqs2';
    const useTemplates = templates !== undefined ? !!templates : !!settings.default_templates;
    const commandOptions = {
      inputJsonFilename,
      outputDir: ABCFOLD_OUTPUT_SUBDIR,
      models,
      mmseqs2: useMmseqs2,
      databaseDir: siteConfig(coreApi).DATABASE_DIR,
      templates: useTemplates,
      customTemplatePath: customTemplatePath ? await fields.workspaceFile(ownFolder, customTemplatePath) : undefined,
      ligandSmiles,
      ligandCcd,
      ligandChain,
      modelParamsPath: modelParams.value,
      override: !!override,
      noVisuals: !!noVisuals,
      noServer: noServer !== undefined ? !!noServer : true
    };
    abcfoldCommand = buildAbcfoldCommand(commandOptions);
    const preparedFilename = `${slug}.msa.json`;
    msaConfig = await jobMsaConfig({
      site: siteConfig(coreApi), workspacePath: ownFolder, sequences, mmseqs2: useMmseqs2,
      mmseqs2Server: msa.mmseqs2Server, userId: ownerId,
      // AlphaPulldown keeps its own features beside ABCFold's jobs in a project
      moduleFolder: req.delegatedFrom === 'alphapulldown' ? `${storage.path}/module-AlphaPulldown` : null,
      templates: useTemplates, models, customTemplate: !!customTemplatePath, inputJsonFilename,
      preparedFilename, outputDir: ABCFOLD_OUTPUT_SUBDIR
    });
    // ABCFold checks the model parameters folder unless it is given --mmseqs2,
    // and a job using the MSA library runs without --mmseqs2 when the library
    // had everything. Where the folder is needed and not set, refuse here,
    // before anything is sent, so no computing time is spent on a job that
    // fails at once. (A preview still shows the script.)
    if (!preview && models.includes('alphafold3') && !modelParams.value && (!useMmseqs2 || msaConfig)) {
      return { error: { status: 503, body: { error: siteSettings.MODEL_PARAMS_MISSING } } };
    }
    // ... and where it is set but holds no model, the job would fail the same way
    if (!preview && models.includes('alphafold3') && modelParams.value && (!useMmseqs2 || msaConfig)) {
      const { problem } = await siteSettings.checkModelFolder(modelParams.value);
      if (problem) return { error: { status: 503, body: { error: problem } } };
    }
    sbatchScript = buildSbatchScript({
      slug, settings, abcfoldCommand, email, site: siteConfig(coreApi), modelParams: modelParams.value,
      preparedCommand: msaConfig
        ? buildAbcfoldCommand({ ...commandOptions, inputJsonFilename: preparedFilename, prepared: true })
        : undefined,
      resources: { partition, gres, cpusPerTask: settings.default_cpus_per_task, mem: settings.default_mem, time: settings.default_time }
    });
  } catch (err) {
    if (!(err instanceof fields.JobFieldError)) throw err;
    return { error: { status: 400, body: { error: err.message } } };
  }

  return {
    error: null, name, runName, models, copies, storage, workspace, inputJsonFilename, af3Input, abcfoldCommand, sbatchScript,
    msaMethod: msa.method, mmseqs2Server: msa.mmseqs2Server,
    msaConfig: msaConfig ? JSON.stringify(msaConfig, null, 2) : null
  };
}

// Sending jobs to Slurm, refreshing their state and advancing the per-user
// queue live in services/queueWorker.js: the same code runs here, inside a
// user's own request, and from the module's own timer with no request at all
// (services/queueTicker.js).
function advanceUserQueue(coreApi, req, conn) {
  return advanceForActor(requestActor(coreApi, req), conn);
}

// The same, after the response has gone out, on a connection of its own - for
// requests (job list, status refresh) that must not wait for Slurm.
function advanceUserQueueInBackground(coreApi, req) {
  setImmediate(async () => {
    let conn;
    try {
      conn = await coreApi.pool.getConnection();
      await advanceUserQueue(coreApi, req, conn);
    } catch (err) {
      console.error('abcfold: advancing the job queue failed:', err.message);
    } finally {
      if (conn) conn.release();
    }
  });
}

// Tells Science about the caller's changed project items, after the response
// has gone out (the module's timer retries whatever does not get through).
function syncItemsInBackground(coreApi, req) {
  setImmediate(async () => {
    let conn;
    try {
      conn = await coreApi.pool.getConnection();
      await syncOwnerItems(requestActor(coreApi, req).science, conn, req.user.id);
    } catch (err) {
      console.error('abcfold: updating project items failed:', err.message);
    } finally {
      if (conn) conn.release();
    }
  });
}

// May the caller see this job of theirs? Its project has to be readable.
// (Jobs without a project, and old ones moved into the template, are their
// owner's as before.) Returns null when yes, else { status, body }.
async function whyCannotSee(coreApi, req, job) {
  if (!job.project_id || job.in_template) return null;
  const access = await projectAccess(coreApi, req.user, job.project_id);
  if (access.state !== 'ok') return { status: 503, body: { error: `Projects are not available right now: ${access.error}` } };
  if (!access.canRead) return { status: 404, body: { error: 'Job not found' } };
  return null;
}

// May the caller read this job? Returns null when yes, else { status, body }.
// Their own as far as they may see it, anyone's for administrators and
// developers, and every job in a project they can read (the user's rule):
// results are shared with the project. Old jobs without a project, or moved
// into the template, stay their owner's.
async function whyCannotRead(coreApi, req, job) {
  if (!job) return { status: 404, body: { error: 'Job not found' } };
  if (coreApi.isAdministrator(req.user)) return null;
  if (job.owner_id !== req.user.id && (!job.project_id || job.in_template)) {
    return { status: 404, body: { error: 'Job not found' } };
  }
  return whyCannotSee(coreApi, req, job);
}

// The job, if the caller may read it; otherwise answers the request and
// returns null. Its files are read from the folder recorded on it.
async function findVisibleJob(coreApi, req, res, conn) {
  const rows = await conn.query('SELECT * FROM abcfold_jobs WHERE id = ?', [req.params.id]);
  const hidden = await whyCannotRead(coreApi, req, rows[0]);
  if (hidden) {
    res.status(hidden.status).json(hidden.body);
    return null;
  }
  return rows[0];
}

// Owner id -> "First Last (username)" (core's rule for naming people), to say
// whose a job is.
async function ownerNames(coreApi) {
  const names = new Map();
  for (const user of await coreApi.listUsers()) {
    const full = [user.first_name, user.last_name].filter(Boolean).join(' ');
    names.set(user.id, full ? `${full} (${user.username})` : user.username);
  }
  return names;
}

// The project a create/resubmit asks to run in, checked: write access, not
// archived. Returns { projectId } or { status, body }.
// Whose job this request may change: its owner's own, or anyone's for an
// administrator or developer. null = no such job for this person.
async function actableOwner(coreApi, conn, req) {
  const rows = await conn.query('SELECT owner_id FROM abcfold_jobs WHERE id = ?', [req.params.id]);
  if (rows.length === 0) return null;
  return rows[0].owner_id === req.user.id || coreApi.isAdministrator(req.user) ? rows[0].owner_id : null;
}

// Whose job it is: told to staff, and to anyone reading somebody else's.
async function markOwner(coreApi, req, job) {
  if (job && (coreApi.isAdministrator(req.user) || job.owner_id !== req.user.id)) {
    job.owner_name = (await ownerNames(coreApi)).get(job.owner_id) || null;
    job.mine = job.owner_id === req.user.id;
  }
  return job;
}

async function checkRunProject(coreApi, userOrId, requested) {
  const projectId = parseProjectId(requested);
  if (!projectId) return { status: 400, body: { error: 'Choose a project to run this job in' } };
  const refusal = whyCannotRun(await projectAccess(coreApi, userOrId, projectId));
  if (refusal) return { status: refusal.status, body: { error: refusal.message } };
  return { projectId };
}

// "A \u00d72, B \u00d73" from a job's saved parameters, or null (see copies.js).
function chainCopiesOf(runParams) {
  try {
    const params = JSON.parse(runParams || 'null');
    if (!params || !Array.isArray(params.sequences)) return null;
    return copiesSummary(params.sequences, parseCopies(params.copies).copies || 1);
  } catch (err) {
    return null;
  }
}

// A job row as the app gets it: plus its place in the user's queue
// (1 = next to be sent), or null when it is not queued, and its copies.
// ownerId null = whoever owns it (administrators and developers reading).
async function jobWithQueuePosition(conn, jobId, ownerId) {
  const rows = ownerId === null
    ? await conn.query('SELECT * FROM abcfold_jobs WHERE id = ?', [jobId])
    : await conn.query('SELECT * FROM abcfold_jobs WHERE id = ? AND owner_id = ?', [jobId, ownerId]);
  if (rows.length === 0) return null;
  const job = rows[0];
  const positions = job.status === QUEUED ? await createStore(conn).queuePositions(job.owner_id) : null;
  return {
    ...job,
    queue_position: positions ? positions.get(String(job.id)) || null : null,
    chain_copies: chainCopiesOf(job.run_params)
  };
}

// requirePage asks for write access on anything but a GET, except for the POSTs
// that only look (previews, download tickets): those are the manifest's
// "readRoutes". Never pass it {level: 'read'}: core throws.
module.exports = function buildRouter(coreApi) {
  const router = express.Router();

  // GET /api/abcfold/settings - the caller's own sbatch/ABCFold defaults,
  // plus read-only account/email/cluster-resource info and a script preview.
  router.get('/settings', coreApi.authenticateToken, coreApi.requirePage(['setup', 'run']), async (req, res) => {
    const conn = await coreApi.pool.getConnection();
    try {
      const rows = await conn.query('SELECT * FROM abcfold_settings WHERE owner_id = ?', [req.user.id]);
      const settings = rows[0] || { ...DEFAULT_SETTINGS, owner_id: req.user.id };
      res.json(await buildSettingsResponse(coreApi, req, settings));
    } catch (err) {
      res.status(500).json({ error: 'Failed to fetch settings', message: err.message });
    } finally {
      conn.release();
    }
  });

  // PUT /api/abcfold/settings - upsert on owner_id
  router.put('/settings', coreApi.authenticateToken, coreApi.requirePage('setup'), async (req, res) => {
    const values = normalizeSettings(req.body || {});
    try {
      checkSettings(values);
    } catch (err) {
      return res.status(400).json({ error: err.message, message: err.message });
    }

    const conn = await coreApi.pool.getConnection();
    try {
      const columns = ['owner_id', ...SETTINGS_FIELDS];
      const placeholders = columns.map(() => '?').join(', ');
      const updateClause = SETTINGS_FIELDS.map(f => `${f} = VALUES(${f})`).join(', ');
      await conn.query(
        `INSERT INTO abcfold_settings (${columns.join(', ')}) VALUES (${placeholders})
         ON DUPLICATE KEY UPDATE ${updateClause}`,
        [req.user.id, ...SETTINGS_FIELDS.map(f => values[f])]
      );
      const rows = await conn.query('SELECT * FROM abcfold_settings WHERE owner_id = ?', [req.user.id]);
      res.json(await buildSettingsResponse(coreApi, req, rows[0]));
    } catch (err) {
      res.status(500).json({ error: 'Failed to save settings', message: err.message });
    } finally {
      conn.release();
    }
  });

  // PUT /api/abcfold/site-settings - the settings of the whole site; only
  // administrators and developers. { modelParams: "<folder>" } ("" clears it).
  router.put('/site-settings', coreApi.authenticateToken, coreApi.requirePage('setup'), async (req, res) => {
    if (!coreApi.isAdministrator(req.user)) return res.status(403).json({ error: 'Only administrators and developers can change this.' });
    let folder;
    try {
      folder = siteSettings.checkModelParams((req.body || {}).modelParams);
    } catch (err) {
      if (!(err instanceof fields.JobFieldError)) throw err;
      return res.status(400).json({ error: err.message, message: err.message });
    }
    try {
      await siteSettings.saveModelParams(coreApi.pool, folder, req.user.id);
      res.json({ modelParams: await describeModelParams(coreApi, await siteSettings.modelParams(coreApi, coreApi.pool), req.user) });
    } catch (err) {
      res.status(500).json({ error: 'Failed to save the site setting', message: err.message });
    }
  });

  // POST /api/abcfold/settings/preview - regenerates the sbatch preview from
  // whatever's currently in the Setup tab's form, without saving anything.
  // Lets the preview update live as the user edits fields, instead of only
  // refreshing after a real Save.
  router.post('/settings/preview', coreApi.authenticateToken, coreApi.requirePage('setup'), async (req, res) => {
    try {
      res.json(await buildSettingsResponse(coreApi, req, normalizeSettings(req.body)));
    } catch (err) {
      res.status(500).json({ error: 'Failed to build preview', message: err.message });
    }
  });

  // GET /api/abcfold/jobs - the caller's own jobs, list view; administrators
  // and developers get everyone's, each with its owner's name. Queued jobs
  // carry queue_position (1 = next to be sent, in the owner's own queue). The
  // Results tab polls this while anything is queued or running, so this is
  // also where the caller's queue gets moving: when something is queued, the
  // queue is advanced right after the response (see services/jobQueue.js for
  // why it needs a request).
  router.get('/jobs', coreApi.authenticateToken, coreApi.requirePage('results'), async (req, res) => {
    const conn = await coreApi.pool.getConnection();
    try {
      const staff = coreApi.isAdministrator(req.user);
      const columns = 'id, owner_id, job_number, name, run_name, status, slurm_job_id, models_selected, homo_copies, failure_reason, exit_code, queued_at, created_at, project_id, in_template, run_params';
      const rows = await conn.query(`SELECT ${columns} FROM abcfold_jobs ORDER BY created_at DESC`);
      const store = createStore(conn);
      const positions = new Map(); // owner id -> that owner's queue positions
      for (const ownerId of new Set(rows.filter(r => r.status === QUEUED).map(r => r.owner_id))) {
        positions.set(ownerId, await store.queuePositions(ownerId));
      }
      // A job in a project is shown to everyone who can read that project, its
      // own maker included only while they can (staff see every job). The
      // template is asked about too, for its number and title, but never hides
      // anyone's own old jobs, nor shows them to others.
      const seen = await readableProjects(coreApi, req.user, rows.filter(r => r.project_id).map(r => r.project_id));
      if (seen.unavailable) return res.status(503).json({ error: `Projects are not available right now: ${seen.unavailable}` });
      const visible = staff ? rows : rows.filter(r => (r.owner_id === req.user.id
        ? !r.project_id || r.in_template || seen.projects.has(r.project_id)
        : r.project_id && !r.in_template && seen.projects.has(r.project_id)));
      const theirs = r => staff || r.owner_id !== req.user.id;
      const owners = visible.some(theirs) ? await ownerNames(coreApi) : null;
      res.json(visible.map(({ run_params: runParams, ...row }) => {
        const project = row.project_id ? seen.projects.get(row.project_id) : null;
        return {
          ...row,
          ...(theirs(row) ? { owner_name: owners.get(row.owner_id) || null, mine: row.owner_id === req.user.id } : {}),
          chain_copies: chainCopiesOf(runParams),
          // (staff also see jobs in projects they cannot read: no number or title then)
          project: project
            ? { id: row.project_id, number: project.number, title: project.title }
            : (staff && row.project_id ? { id: row.project_id, number: null, title: null } : null),
          queue_position: row.status === QUEUED ? (positions.get(row.owner_id) || new Map()).get(String(row.id)) || null : null
        };
      }));
      const own = rows.filter(r => r.owner_id === req.user.id);
      if (own.some(r => r.status === QUEUED)) advanceUserQueueInBackground(coreApi, req);
      if (own.length > 0) syncItemsInBackground(coreApi, req);
    } catch (err) {
      res.status(500).json({ error: 'Failed to fetch jobs', message: err.message });
    } finally {
      conn.release();
    }
  });

  // GET /api/abcfold/jobs/:id - full draft, ownership check baked into the
  // WHERE clause so this never reveals whether another user's job exists
  // (administrators and developers may read anyone's).
  router.get('/jobs/:id', coreApi.authenticateToken, coreApi.requirePage('results'), async (req, res) => {
    const conn = await coreApi.pool.getConnection();
    try {
      const job = await jobWithQueuePosition(conn, req.params.id, null);
      const hidden = await whyCannotRead(coreApi, req, job);
      if (hidden) return res.status(hidden.status).json(hidden.body);
      await markOwner(coreApi, req, job);
      res.json(job);
      // Someone watching a queued job is the clock for their queue.
      if (job.status === QUEUED && job.owner_id === req.user.id) advanceUserQueueInBackground(coreApi, req);
    } catch (err) {
      res.status(500).json({ error: 'Failed to fetch job', message: err.message });
    } finally {
      conn.release();
    }
  });

  // POST /api/abcfold/jobs/preview - same validation and generation as
  // POST /jobs, but touches neither the database nor the filesystem. Lets
  // the Run tab show (and let the user edit) a real sbatch script before
  // ever creating a job, the same live-preview pattern already used by
  // POST /settings/preview on the Setup tab.
  // POST /api/abcfold/msa-sets { sequences: [...] } - which alignment sets the
  // shared library holds for each protein, per MSA method (jackhmmer, mmseqs2),
  // with the date and tool from each set's provenance. Only looks.
  // { library, methods, results: [{ sha256, jackhmmer: [...], mmseqs2: [...] }] }.
  router.post('/msa-sets', coreApi.authenticateToken, coreApi.requirePage('run'), async (req, res) => {
    const library = siteConfig(coreApi).LIBRARY_DIR;
    const sequences = req.body && req.body.sequences;
    if (!Array.isArray(sequences) || sequences.length > MAX_SEQUENCES) {
      return res.status(400).json({ error: `Send up to ${MAX_SEQUENCES} sequences.` });
    }
    if (typeof library !== 'string' || !path.isAbsolute(library)) {
      return res.json({ library: false, localMmseqs2: false, results: [] });
    }
    try {
      // the local MMseqs2 service: not installed yet
      res.json({ library: true, localMmseqs2: false, results: await listSets(library, sequences) });
    } catch (err) {
      res.status(500).json({ error: 'Failed to look in the shared MSA library', message: err.message });
    }
  });

  router.post('/jobs/preview', coreApi.authenticateToken, coreApi.requirePage('run'), async (req, res) => {
    const conn = await coreApi.pool.getConnection();
    try {
      const artifacts = await buildJobArtifacts(coreApi, req, conn, req.body, undefined,
        { preview: true, projectId: parseProjectId(req.body && req.body.projectId) });
      if (artifacts.error) return res.status(artifacts.error.status).json(artifacts.error.body);
      res.json({
        inputJson: JSON.stringify(artifacts.af3Input, null, 2),
        abcfoldCommand: artifacts.abcfoldCommand,
        sbatchScript: artifacts.sbatchScript,
        inputJsonFilename: artifacts.inputJsonFilename
      });
    } catch (err) {
      res.status(500).json({ error: 'Failed to build preview', message: err.message });
    } finally {
      conn.release();
    }
  });

  // POST /api/abcfold/jobs - generates the AF3 input JSON, abcfold command,
  // and sbatch script, persists them, and immediately submits to Slurm in
  // the same request - no separate draft-review step. The script and the input
  // file name are always the server's own; nothing the caller sends for either
  // is read. If the submit step fails (workspace gone, fs error, Slurm
  // unreachable), the job row still exists with status='draft' - that status
  // only ever means "created but failed to submit" - and the response includes
  // it so the caller can route straight to it. POST /jobs/:id/submit is the
  // resubmit path for exactly that case.
  router.post('/jobs', coreApi.authenticateToken, coreApi.requirePage('run'), async (req, res) => {
    const conn = await coreApi.pool.getConnection();
    try {
      // Every job runs in a project the caller can write.
      const target = await checkRunProject(coreApi, req.user, req.body && req.body.projectId);
      if (!target.projectId) return res.status(target.status).json(target.body);

      // Per-owner sequential number (1, 2, 3, ...), not the row's own global
      // id - shown to the user as "J<jobNumber>" and used to name this job's
      // own workDir, under this module's own subfolder of the user's core
      // workspace (workspace.path is just the user's raw core-provisioned
      // directory - core has no notion of "module-ABCFold" inside it).
      // Worked out before the artifacts so it can also be the run-name
      // fallback (see services/runName.js).
      const numberRows = await conn.query(
        'SELECT COALESCE(MAX(job_number), 0) + 1 AS nextNumber FROM abcfold_jobs WHERE owner_id = ?',
        [req.user.id]
      );
      const jobNumber = numberRows[0].nextNumber;

      const artifacts = await buildJobArtifacts(coreApi, req, conn, req.body, jobNumber, { projectId: target.projectId });
      if (artifacts.error) return res.status(artifacts.error.status).json(artifacts.error.body);
      const { name, runName, models, copies, storage, inputJsonFilename, af3Input, abcfoldCommand, sbatchScript, msaConfig } = artifacts;

      // workDir: the real, absolute directory this job's submit.sh + input
      // JSON get written into (see submitJobToSlurm()), and what gets
      // handed to the Slurm module as workDir - it must already exist with
      // those files in place before that module will touch it
      // (docs/MFF-Module-SLURM_slurm-config.md).
      const workDir = jobFolder(storage, req.user.id, jobNumber, target.projectId);

      const result = await conn.query(
        `INSERT INTO abcfold_jobs
          (owner_id, job_number, name, run_name, status, queued_at, run_params, project_id, failure_reason, exit_code, models_selected, homo_copies, output_dir, input_json_filename, input_json, abcfold_command, sbatch_script, script_built, msa_config)
         VALUES (?, ?, ?, ?, 'queued', NOW(3), ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
        [req.user.id, jobNumber, name, runName, JSON.stringify(runParamsOf(req.body, artifacts)), target.projectId, models.join(','), copies, workDir, inputJsonFilename, JSON.stringify(af3Input, null, 2), abcfoldCommand, sbatchScript, msaConfig]
      );

      // The job is in the user's queue now. If none of their other jobs is
      // with Slurm it is sent right away, in this request, exactly as before
      // queueing existed; otherwise it waits for its turn.
      await advanceUserQueue(coreApi, req, conn);
      const job = await jobWithQueuePosition(conn, result.insertId, req.user.id);
      syncItemsInBackground(coreApi, req);
      if (job.status === 'draft') {
        return res.status(502).json({ error: 'Job created but failed to submit to Slurm', message: job.failure_reason, job });
      }
      res.status(201).json(job);
    } catch (err) {
      res.status(500).json({ error: 'Failed to create job', message: err.message });
    } finally {
      conn.release();
    }
  });

  // POST /api/abcfold/jobs/:id/submit - resubmit AND edit-while-queued. For a
  // job that is stuck in status='draft' (could not be sent), one that already
  // reached Slurm and finished (TERMINAL_STATES - failed, was cancelled, or
  // even completed and someone wants to run it again), or one that is still
  // queued and being edited before it is sent. Takes a full body (same shape
  // as POST /jobs's) and regenerates everything from it via
  // buildJobArtifacts() - the Run tab always routes a resubmit through itself
  // first (pre-filled from this job's own job.json, or run_params while it is
  // queued), so someone gets a real chance to edit sequences/models/settings
  // before it runs again. Reuses this same job's row and workDir
  // (job_number/output_dir are never reassigned - this is still "this job,
  // again", not a new one; see submitJobToSlurm for the workDir-cleaning step
  // that makes reusing it safe) - creating an actually-new job from the same
  // starting parameters is what "Clone" in ResultsTab.js is for instead, via
  // the ordinary POST /jobs.
  // The job goes (back) into the user's queue and is sent when its turn comes
  // - at once if none of their other jobs is with Slurm. A job being edited
  // while queued keeps its place in line. 409s while a job is genuinely still
  // with Slurm (has a slurm_job_id AND its cached status isn't terminal yet)
  // - resubmitting that would double-run it - and when the job was sent in the
  // moment between the user opening the editor and saving. The change itself
  // runs under the user's queue lock, so it can never race the send of the
  // same job.
  router.post('/jobs/:id/submit', coreApi.authenticateToken, coreApi.requirePage(['run', 'results']), async (req, res) => {
    const conn = await coreApi.pool.getConnection();
    try {
      const ownerId = await actableOwner(coreApi, conn, req);
      if (ownerId === null) return res.status(404).json({ error: 'Job not found' });
      const own = ownerId === req.user.id;
      const changed = await withOwnerLock(createStore(conn), ownerId, 10, async () => {
        const jobRows = await conn.query('SELECT * FROM abcfold_jobs WHERE id = ? AND owner_id = ?', [req.params.id, ownerId]);
        if (jobRows.length === 0) return { status: 404, body: { error: 'Job not found' } };
        const existingJob = jobRows[0];
        if (existingJob.slurm_job_id && !TERMINAL_STATES.includes(existingJob.status)) {
          return { status: 409, body: { error: 'Job is still in progress' } };
        }

        // Runs in the project asked for, else the one it is already in. A job
        // from before projects sits in the template, which nobody can write,
        // so it needs a project chosen.
        const requested = (req.body && req.body.projectId) || (existingJob.in_template ? null : existingJob.project_id);
        // the job runs as its owner, so it is the owner who must be able to run it there
        const target = await checkRunProject(coreApi, own ? req.user : ownerId, requested);
        if (!target.projectId) {
          if (!own && target.status === 403) return { status: 403, body: { error: "The job's owner cannot run jobs in this project." } };
          return { status: target.status, body: target.body };
        }
        const moves = existingJob.project_id !== target.projectId || !!existingJob.in_template;

        const artifacts = await buildJobArtifacts(coreApi, req, conn, req.body, existingJob.job_number,
          { ownerId, projectId: target.projectId });
        if (artifacts.error) return { status: artifacts.error.status, body: artifacts.error.body };
        const { name, runName, models, copies, storage, inputJsonFilename, af3Input, abcfoldCommand, sbatchScript, msaConfig } = artifacts;

        // A queued job being edited keeps its place; anything else joins the
        // back of the line now.
        const keepPlace = existingJob.status === QUEUED && existingJob.queued_at ? existingJob.queued_at : null;
        // the job's folder follows its project; the old one is emptied, as a
        // resubmit would empty it anyway
        const workDir = jobFolder(storage, ownerId, existingJob.job_number, target.projectId);
        if (workDir !== existingJob.output_dir) {
          try {
            await removeJobFolder(existingJob.output_dir);
          } catch (fsErr) {
            return { status: 502, body: { error: 'Failed to submit job', message: fsErr.message } };
          }
        }
        if (moves) await queueRemoval(conn, existingJob);
        await conn.query(
          `UPDATE abcfold_jobs
            SET project_id = ?, in_template = 0, project_item_state = NULL, project_item_retry_at = NULL, name = ?, run_name = ?, status = 'queued', queued_at = COALESCE(?, NOW(3)), ended_at = NULL, slurm_job_id = NULL,
                models_selected = ?, homo_copies = ?, failure_reason = NULL, exit_code = NULL, run_params = ?,
                input_json_filename = ?, input_json = ?, abcfold_command = ?, sbatch_script = ?, script_built = 1,
                msa_config = ?, msa_sources = NULL, output_dir = ?
           WHERE id = ?`,
          [target.projectId, name, runName, keepPlace, models.join(','), copies, JSON.stringify(runParamsOf(req.body, artifacts)),
            inputJsonFilename, JSON.stringify(af3Input, null, 2), abcfoldCommand, sbatchScript, msaConfig, workDir, existingJob.id]
        );
        return { id: existingJob.id };
      });
      if (!changed.locked) return res.status(409).json({ error: 'Your job queue is busy - try again in a moment' });
      if (changed.value.status) return res.status(changed.value.status).json(changed.value.body);

      if (own) await advanceUserQueue(coreApi, req, conn);
      else await advanceForActor(backgroundActor(coreApi, ownerId), conn);
      const job = await markOwner(coreApi, req, await jobWithQueuePosition(conn, changed.value.id, ownerId));
      syncItemsInBackground(coreApi, req);
      if (job.status === 'draft') {
        return res.status(502).json({ error: 'Failed to submit job', message: job.failure_reason, job });
      }
      res.json(job);
    } catch (err) {
      res.status(500).json({ error: 'Failed to submit job', message: err.message });
    } finally {
      conn.release();
    }
  });

  // POST /api/abcfold/jobs/:id/cancel - body { pendingOnly?: boolean }. A job
  // still waiting in this module's queue is taken out of it; a job with Slurm
  // is cancelled through the Slurm module. With pendingOnly a job that has
  // already started is left to finish ("Cancel not running"); without it a
  // running job is killed too ("Cancel all including running"). The answer is
  // the job plus cancelled and started: { cancelled: false, started: true }
  // means nothing was cancelled because the job was running. The cancelled job
  // is CANCELLED (a finished state: it can be resubmitted, cloned or deleted)
  // and the jobs behind it move up. Under the user's queue lock, so it cannot
  // race the send of the same job.
  router.post('/jobs/:id/cancel', coreApi.authenticateToken, coreApi.requirePage(['run', 'results']), async (req, res) => {
    const conn = await coreApi.pool.getConnection();
    try {
      // pendingOnly: a job that has already started is left to finish.
      const pendingOnly = Boolean(req.body) && (req.body.pendingOnly === true || req.body.pendingOnly === 'true');
      const ownerId = await actableOwner(coreApi, conn, req);
      if (ownerId === null) return res.status(404).json({ error: 'Job not found' });
      const cancelled = await withOwnerLock(createStore(conn), ownerId, 10, async () => {
        const jobRows = await conn.query('SELECT * FROM abcfold_jobs WHERE id = ? AND owner_id = ?', [req.params.id, ownerId]);
        if (jobRows.length === 0) return { status: 404, body: { error: 'Job not found' } };
        // Not waiting in this module's queue any more: it may be with Slurm.
        if (jobRows[0].status !== QUEUED) return { sent: jobRows[0] };
        await conn.query(
          "UPDATE abcfold_jobs SET status = 'CANCELLED', queued_at = NULL, failure_reason = ?, exit_code = NULL WHERE id = ?",
          ['Cancelled before it was sent to Slurm.', jobRows[0].id]
        );
        return { id: jobRows[0].id };
      });
      if (!cancelled.locked) return res.status(409).json({ error: 'Your job queue is busy - try again in a moment' });
      if (cancelled.value.status) return res.status(cancelled.value.status).json(cancelled.value.body);

      let outcome = { cancelled: true, started: false };
      let jobId = cancelled.value.id;
      if (cancelled.value.sent) {
        const job = cancelled.value.sent;
        jobId = job.id;
        if (!job.slurm_job_id || TERMINAL_STATES.includes(job.status)) {
          return res.status(409).json({ error: 'This job is not waiting or running any more' });
        }
        // The owner's own account, as the status route does.
        const actor = job.owner_id === req.user.id ? requestActor(coreApi, req) : backgroundActor(coreApi, job.owner_id);
        const done = await slurmClient.cancelJob(actor.slurm, job.slurm_job_id, { pendingOnly });
        if (!done.success) {
          if (done.status === 409) {
            // it ended meanwhile: say what it is now
            await refreshJobStatus(actor, conn, job);
            return res.status(409).json({ error: 'This job has already finished' });
          }
          return res.status(done.status || 502).json({ error: 'Failed to cancel job', message: done.error });
        }
        outcome = { cancelled: done.cancelled, started: done.started };
        if (done.cancelled) {
          await conn.query(
            "UPDATE abcfold_jobs SET status = 'CANCELLED', queued_at = NULL, failure_reason = ?, exit_code = NULL WHERE id = ?",
            ['Cancelled.', job.id]
          );
          advanceUserQueueInBackground(coreApi, req);
        } else {
          // it had started: show what Slurm says it is now
          await refreshJobStatus(actor, conn, job);
        }
      }
      const fresh = await markOwner(coreApi, req, await jobWithQueuePosition(conn, jobId, ownerId));
      res.json({ ...fresh, ...outcome });
      syncItemsInBackground(coreApi, req);
    } catch (err) {
      res.status(500).json({ error: 'Failed to cancel job', message: err.message });
    } finally {
      conn.release();
    }
  });

  // DELETE /api/abcfold/jobs/:id - removes a job's own folder and its DB
  // row. Same ownership + in-flight guard as POST /jobs/:id/submit above -
  // can't delete something still running on the cluster (409), but a
  // 'draft' job (never reached Slurm, or failed to submit) is freely
  // deletable, same as it's freely resubmittable. Filesystem before database,
  // deliberately: if removing throws, the row is left intact so Delete can be
  // retried - the alternative (DB row gone, folder still on disk) would be
  // an orphaned folder nothing in this module can ever list or reach again.
  router.delete('/jobs/:id', coreApi.authenticateToken, coreApi.requirePage('results'), async (req, res) => {
    const conn = await coreApi.pool.getConnection();
    try {
      const ownerId = await actableOwner(coreApi, conn, req);
      if (ownerId === null) return res.status(404).json({ error: 'Job not found' });
      // under the owner's queue lock: a queued job cannot be sent while it is removed
      const removed = await withOwnerLock(createStore(conn), ownerId, 10, async () => {
        const jobRows = await conn.query('SELECT * FROM abcfold_jobs WHERE id = ? AND owner_id = ?', [req.params.id, ownerId]);
        if (jobRows.length === 0) return { status: 404, body: { error: 'Job not found' } };
        const job = jobRows[0];
        if (job.slurm_job_id && !TERMINAL_STATES.includes(job.status)) {
          return { status: 409, body: { error: 'Job is still in progress' } };
        }

        try {
          await removeJobFolder(job.output_dir);
        } catch (fsErr) {
          return { status: 502, body: { error: 'Failed to delete job folder', message: fsErr.message } };
        }
        // Its project item goes too (kept as a pending removal until Science
        // has done it).
        await queueRemoval(conn, job);
        await conn.query('DELETE FROM abcfold_jobs WHERE id = ?', [job.id]);
        return {};
      });
      if (!removed.locked) return res.status(409).json({ error: 'Your job queue is busy - try again in a moment' });
      if (removed.value.status) return res.status(removed.value.status).json(removed.value.body);
      res.status(200).json({ success: true });
      syncItemsInBackground(coreApi, req);
    } catch (err) {
      res.status(500).json({ error: 'Failed to delete job', message: err.message });
    } finally {
      conn.release();
    }
  });

  // GET /api/abcfold/jobs/:id/status - live status from the Slurm module
  // (slurmClient.getJobStatus()), and refreshes this job's cached status
  // column so the list view stays reasonably fresh without polling Slurm
  // for every job every time.
  router.get('/jobs/:id/status', coreApi.authenticateToken, coreApi.requirePage('results'), async (req, res) => {
    const conn = await coreApi.pool.getConnection();
    try {
      const job = await findVisibleJob(coreApi, req, res, conn);
      if (!job) return;
      if (!job.slurm_job_id) return res.status(400).json({ error: 'Job has not been submitted yet' });

      // Someone else's job is asked about as its owner, as the timer does.
      const actor = job.owner_id === req.user.id ? requestActor(coreApi, req) : backgroundActor(coreApi, job.owner_id);
      const refreshed = await refreshJobStatus(actor, conn, job);
      if (!refreshed.success) {
        return res.status(refreshed.status || 502).json({ error: 'Failed to fetch job status', message: refreshed.error });
      }
      res.json({ ...refreshed.result, failureReason: refreshed.failure ? refreshed.failure.reason : null });
      syncItemsInBackground(coreApi, req);
      // A job that has ended frees this user's slot: send their next queued
      // job, if any (after the response - Slurm is not asked twice here).
      if (TERMINAL_STATES.includes(refreshed.state)) advanceUserQueueInBackground(coreApi, req);
    } catch (err) {
      res.status(500).json({ error: 'Failed to fetch job status', message: err.message });
    } finally {
      conn.release();
    }
  });

  // GET /api/abcfold/jobs/:id/diagnosis - everything needed to say why a job
  // went wrong, read-only (services/diagnosis.js): its settings, state, exit
  // code, what Slurm says and the end of slurm.err / slurm.out. For the
  // caller's own jobs; administrators and developers may ask about anyone's.
  // Meant for another module (the local AI) calling with the asking user's
  // own token, so what it may see is what that user may see. Changes nothing:
  // Slurm is asked but the job's saved state is left as it is.
  router.get('/jobs/:id/diagnosis', coreApi.authenticateToken, coreApi.requirePage('results'), async (req, res) => {
    const conn = await coreApi.pool.getConnection();
    try {
      const job = await findVisibleJob(coreApi, req, res, conn);
      if (!job) return;
      // someone else's job is asked about as its owner
      const actor = job.owner_id === req.user.id ? requestActor(coreApi, req) : backgroundActor(coreApi, job.owner_id);
      const slurm = job.slurm_job_id
        ? await slurmClient.getJobStatus(actor.slurm, job.slurm_job_id)
        : null;
      res.json(await diagnose(job, slurm));
    } catch (err) {
      res.status(500).json({ error: 'Failed to diagnose job', message: err.message });
    } finally {
      conn.release();
    }
  });

  // GET /api/abcfold/jobs/:id/msa - where each chain's MSA came from, for a
  // job that used the shared MSA library: the job's own report while its
  // folder has one, else the copy kept on the job. { usesLibrary, report }.
  router.get('/jobs/:id/msa', coreApi.authenticateToken, coreApi.requirePage('results'), async (req, res) => {
    const conn = await coreApi.pool.getConnection();
    try {
      const job = await findVisibleJob(coreApi, req, res, conn);
      if (!job) return;
      // what the job asked for, from its saved Run tab fields
      let method = null;
      try {
        method = methodOfParams(job.run_params ? JSON.parse(job.run_params) : null);
      } catch (parseErr) {
        method = null;
      }
      if (!job.msa_config) return res.json({ usesLibrary: false, report: null, method });
      let report = job.status === QUEUED || job.status === 'draft' ? null : await readReport(job.output_dir);
      if (!report && job.msa_sources) {
        try {
          report = cleanReport(JSON.parse(job.msa_sources));
        } catch (parseErr) {
          report = null;
        }
      }
      res.json({ usesLibrary: true, report, method: (report && report.method) || method });
    } catch (err) {
      res.status(500).json({ error: 'Failed to read where the MSAs came from', message: err.message });
    } finally {
      conn.release();
    }
  });

  // GET /api/abcfold/jobs/:id/scores - the confidence scores of every model,
  // in one shape for all engines (services/scores.js). Ranking scores are each
  // engine's own and are not comparable between engines. Also for other
  // modules (callModule with the user's token). `status` says whether the job
  // has ended: before that, the engines may not all have written.
  router.get('/jobs/:id/scores', coreApi.authenticateToken, coreApi.requirePage('results'), async (req, res) => {
    let job;
    let conn;
    try {
      conn = await coreApi.pool.getConnection();
      job = await findVisibleJob(coreApi, req, res, conn);
    } catch (err) {
      return res.status(500).json({ error: 'Failed to read the scores', message: err.message });
    } finally {
      // Not held while the files are read.
      if (conn) conn.release();
    }
    if (!job) return;
    try {
      // a queued or never-sent job has no files of its own yet
      const unsent = job.status === QUEUED || job.status === 'draft';
      const scores = unsent ? { engines: [] } : await jobScores(job.output_dir, String(job.models_selected || '').split(','));
      res.json({ jobId: job.id, jobNumber: job.job_number, status: job.status, ...scores });
    } catch (err) {
      if (err.code === OUTSIDE) return res.status(409).json({ error: err.message });
      res.status(500).json({ error: 'Failed to read the scores', message: err.message });
    }
  });

  // GET /api/abcfold/jobs/:id/files - filenames currently in the job's own
  // workDir (job.output_dir), read straight off disk. The Slurm module
  // provides no file-listing route at all anymore - it never reads workDir,
  // so it can't serve its contents back (docs/MFF-Module-SLURM_slurm-config.md).
  // This module wrote workDir in the first place (POST /jobs/:id/submit),
  // so it's the one that reads it back. Recurses one level of subfolders
  // (the abcfold CLI's own output/ subfolder in particular) so predicted
  // structures show up alongside submit.sh/slurm.out/slurm.err, not just
  // the top-level entries. Not gated on job.slurm_job_id: submitJobToSlurm()
  // writes submit.sh/the input JSON/job.json before it ever calls the Slurm
  // module, so a job stuck in status='draft' because that later call
  // failed can still have real files on disk (job.json in particular -
  // ResultsTab.js's Resubmit/Clone need to read it for exactly that job).
  // fs.readdir's own ENOENT handling below already covers the case where
  // nothing was written at all.
  router.get('/jobs/:id/files', coreApi.authenticateToken, coreApi.requirePage('results'), async (req, res) => {
    const conn = await coreApi.pool.getConnection();
    try {
      const job = await findVisibleJob(coreApi, req, res, conn);
      if (!job) return;

      try {
        // Real files only: links are not listed (the same as "Download all").
        const entries = await listZipEntries(await realJobDir(job.output_dir), '');
        // how many things were left out because the server may not read them
        if (entries.unreadable) res.setHeader('X-Unreadable-Items', entries.unreadable);
        res.json(entries.map(entry => entry.name));
      } catch (fsErr) {
        if (fsErr.code === 'ENOENT') return res.json([]);
        if (fsErr.code === OUTSIDE) return res.status(409).json({ error: fsErr.message });
        throw fsErr;
      }
    } catch (err) {
      res.status(500).json({ error: 'Failed to list job files', message: err.message });
    } finally {
      conn.release();
    }
  });

  // GET /api/abcfold/jobs/:id/download?file=<relative path> - hands back
  // one file's raw content, read straight off disk from job.output_dir
  // (see GET /jobs/:id/files above - same reasoning, the Slurm module
  // provides no download route either, and the same not-gated-on-
  // slurm_job_id reasoning - a 'draft' job's own job.json must stay
  // readable). A query param, not a URL path segment, because `file` can
  // include a subfolder (e.g. "output/model.cif") and Express 5's own
  // path-segment wildcard syntax isn't worth fighting for this.
  // isSafeRelativePath() rejects anything but a plain relative path (path
  // traversal, Content-Disposition header injection), and openJobFile()
  // refuses whatever a link would take outside the job folder.
  router.get('/jobs/:id/download', coreApi.authenticateToken, coreApi.requirePage('results'), async (req, res) => {
    const file = req.query.file;
    if (typeof file !== 'string' || !isSafeRelativePath(file)) {
      return res.status(400).json({ error: 'Invalid filename' });
    }

    let job;
    let conn;
    try {
      conn = await coreApi.pool.getConnection();
      job = await findVisibleJob(coreApi, req, res, conn);
    } catch (err) {
      return res.status(500).json({ error: 'Failed to download job file', message: err.message });
    } finally {
      // Not held while the file is sent.
      if (conn) conn.release();
    }
    if (!job) return;

    try {
      const sendHeaders = size => {
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Content-Length', size);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Content-Disposition', `attachment; filename="${path.basename(file)}"`);
      };

      // job.json is what Resubmit and Clone read back. The saved run
      // parameters are used, not the copy in the folder a job can rewrite
      // (older jobs have no saved ones).
      if (file === 'job.json' && job.run_params) {
        const saved = Buffer.from(job.run_params, 'utf8');
        sendHeaders(saved.length);
        return res.end(saved);
      }

      let opened;
      try {
        opened = await openJobFile(job.output_dir, file);
      } catch (fsErr) {
        return res.status(404).json({ error: 'File not found' });
      }
      // Streamed, never held in memory: a job decides how big its files are.
      const { handle, stat } = opened;
      sendHeaders(stat.size);
      if (req.method === 'HEAD' || stat.size === 0) {
        await handle.close();
        return res.end();
      }
      try {
        // closes the handle when it ends or fails
        await pipeline(handle.createReadStream({ start: 0, end: stat.size - 1 }), res);
      } catch (streamErr) {
        res.destroy();
      }
    } catch (err) {
      res.status(500).json({ error: 'Failed to download job file', message: err.message });
    }
  });

  // POST /api/abcfold/jobs/:id/download-ticket - the first half of "Download
  // all": mints the short-lived ticket the archive link carries. Exactly the
  // checks of the single-file download above (login, the Results page, the
  // job must be the caller's own); the archive itself is then served by
  // GET /jobs/:id/download-all/:ticket below.
  router.post('/jobs/:id/download-ticket', coreApi.authenticateToken, coreApi.requirePage('results'), async (req, res) => {
    const conn = await coreApi.pool.getConnection();
    try {
      const job = await findVisibleJob(coreApi, req, res, conn);
      if (!job) return;
      res.json({ ticket: mintDownloadTicket(job.id) });
    } catch (err) {
      res.status(500).json({ error: 'Failed to prepare the download', message: err.message });
    } finally {
      conn.release();
    }
  });

  // GET /api/abcfold/jobs/:id/download-all/:ticket - ALL of the job's files as
  // one zip, folder structure kept (under a top folder "J<number>-<name>"),
  // streamed: files are read, compressed and sent in chunks, never held in
  // memory, so large outputs are fine. No authenticateToken here on purpose
  // (a plain browser download carries no Authorization header; module
  // manifest "publicRoutes" lets exactly this route past core's login) - the
  // ticket is the credential, minted above only for the job's owner. HEAD
  // answers the headers only, so the Results tab can check the link works
  // before it starts the real download. Symbolic links inside the job folder
  // are never followed or included.
  router.get('/jobs/:id/download-all/:ticket', async (req, res) => {
    if (!checkDownloadTicket(req.params.ticket, req.params.id)) {
      return res.status(401).json({ error: 'Download link expired - press Download all again' });
    }

    let job;
    let entries;
    const conn = await coreApi.pool.getConnection();
    try {
      const jobRows = await conn.query('SELECT id, job_number, name, run_name, output_dir FROM abcfold_jobs WHERE id = ?', [req.params.id]);
      if (jobRows.length === 0) return res.status(404).json({ error: 'Job not found' });
      job = jobRows[0];
    } catch (err) {
      return res.status(500).json({ error: 'Failed to prepare the download', message: err.message });
    } finally {
      // Never hold a database connection for the length of a download.
      conn.release();
    }

    // Archive and top-folder name: J<number>-<the user's own name, made safe
    // for a file name> - see archiveBaseName() (never run_name, which is NULL
    // on older jobs). Plain ASCII, so it is safe in a header too.
    const folder = archiveBaseName(job);
    try {
      entries = await listZipEntries(await realJobDir(job.output_dir), folder);
    } catch (fsErr) {
      if (fsErr.code === 'ENOENT') return res.status(404).json({ error: 'No files yet' });
      if (fsErr.code === OUTSIDE) return res.status(409).json({ error: fsErr.message });
      return res.status(500).json({ error: 'Failed to list job files', message: fsErr.message });
    }
    if (entries.length === 0) return res.status(404).json({ error: 'No files yet' });

    res.status(200);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', `attachment; filename="${folder}.zip"`);
    res.setHeader('Cache-Control', 'no-store');
    if (req.method === 'HEAD') return res.end();

    try {
      await pipeline(Readable.from(zipStream(entries)), res);
    } catch (err) {
      // Headers are already out, so no JSON error can be sent. Cut the
      // connection: a download that stops short must look broken to the
      // browser (and the archive has no central directory yet, so it can
      // never open as a complete-looking one), not like a finished file.
      // Also the normal outcome when the user cancels the download.
      res.destroy();
    }
  });

  // POST /api/abcfold/jobs/:id/report-ticket - mints the ticket the Report
  // tab's iframe URL carries. 404 when the job's folder has no index.html
  // (ABCFold writes it only with visualizations on), so the tab can say so.
  router.post('/jobs/:id/report-ticket', coreApi.authenticateToken, coreApi.requirePage('results'), async (req, res) => {
    const conn = await coreApi.pool.getConnection();
    try {
      const job = await findVisibleJob(coreApi, req, res, conn);
      if (!job) return;

      try {
        const { handle } = await openReportFile(job.output_dir, [REPORT_ENTRY_FILE]);
        await handle.close();
      } catch (fsErr) {
        if (NO_SUCH_FILE.includes(fsErr.code)) return res.status(404).json({ error: 'No report for this job' });
        throw fsErr;
      }
      res.json({ ticket: mintReportTicket(job.id), entry: REPORT_ENTRY_FILE });
    } catch (err) {
      res.status(500).json({ error: 'Failed to open report', message: err.message });
    } finally {
      conn.release();
    }
  });

  // GET /api/abcfold/jobs/:id/report/:ticket/<any path inside output/> -
  // the job's output/ folder as a static site, for the Report iframe. No
  // authenticateToken: the ticket is the credential (see above). Read-only,
  // and confined to the job's output/ subfolder (job.output_dir is the whole
  // workDir; ABCFold writes everything, report included, into output/ inside
  // it) - lexically and after resolving symlinks.
  //
  // This is HTML and script written by the job, which its owner controls, on
  // the application's own address. REPORT_HEADERS keeps it away from the
  // application: see the comment there.
  router.get('/jobs/:id/report/:ticket/*splat', async (req, res) => {
    // Two headers the application sets on everything make the browser refuse
    // the report's own pages ("refused to connect"), because the sandboxed
    // report has no origin: the opener policy blocks the new tabs it opens
    // (PAE plots, models; ERR_BLOCKED_BY_RESPONSE), and "same origin only"
    // framing blocks its pLDDT plot. Refusals lose them too, so that they can
    // be read. The link needs its secret ticket, and what it shows stays
    // sandboxed wherever it is opened.
    res.removeHeader('Cross-Origin-Opener-Policy');
    res.removeHeader('X-Frame-Options');
    if (!checkReportTicket(req.params.ticket, req.params.id)) {
      return res.status(401).json({ error: 'Report link expired - close and open Report again' });
    }
    // Express decodes each segment, so an encoded slash arrives inside one.
    const segments = [].concat(req.params.splat);
    if (segments.length === 0 || segments.some(seg => !seg || seg === '.' || seg === '..' || /[\0\\/]/.test(seg))) {
      return res.status(400).json({ error: 'Invalid path' });
    }

    let jobDir;
    let conn;
    try {
      conn = await coreApi.pool.getConnection();
      const jobRows = await conn.query('SELECT output_dir FROM abcfold_jobs WHERE id = ?', [req.params.id]);
      if (jobRows.length === 0) return res.status(404).json({ error: 'Job not found' });
      jobDir = jobRows[0].output_dir;
    } catch (err) {
      return res.status(500).json({ error: 'Failed to read report file', message: err.message });
    } finally {
      // Not held while the file is sent.
      if (conn) conn.release();
    }

    let opened;
    try {
      opened = await openReportFile(jobDir, segments);
    } catch (fsErr) {
      return res.status(404).json({ error: 'File not found' });
    }
    const { handle, stat } = opened;

    Object.entries(REPORT_HEADERS).forEach(([name, value]) => res.setHeader(name, value));
    // Whatever the application allows signed-in requests does not apply here.
    res.removeHeader('Access-Control-Allow-Credentials');
    const extension = path.extname(segments[segments.length - 1]);
    res.type(extension || 'application/octet-stream');
    // PAE pages need one change to run in the sandbox: see reportPages.js.
    if (extension.toLowerCase() === '.html' && stat.size <= LARGEST_ADAPTED_PAGE) {
      let page;
      try {
        page = adaptReportPage(await handle.readFile());
      } catch (err) {
        return res.status(500).json({ error: 'Failed to read report file', message: err.message });
      } finally {
        await handle.close();
      }
      res.setHeader('Content-Length', page.length);
      return res.end(req.method === 'HEAD' ? undefined : page);
    }
    res.setHeader('Content-Length', stat.size);
    if (req.method === 'HEAD' || stat.size === 0) {
      await handle.close();
      return res.end();
    }
    try {
      // closes the handle when it ends or fails
      await pipeline(handle.createReadStream({ start: 0, end: stat.size - 1 }), res);
    } catch (err) {
      res.destroy();
    }
  });

  return router;
};
