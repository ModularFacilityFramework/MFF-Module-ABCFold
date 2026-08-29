// Everything this module needs from core comes through coreApi (passed into
// register() in ../index.js and down to here) - never via a relative require
// into an mff-core checkout. See docs/MFF-Core_module-core-api.md for the full contract.
const express = require('express');
const { buildAf3Input, validateAf3Input } = require('../services/af3InputBuilder');
const { buildAbcfoldCommand } = require('../services/abcfoldCommandBuilder');
const { buildSbatchScript } = require('../services/sbatchTemplateBuilder');
const slurmClient = require('../services/slurmClient');

// Used whenever a user has no abcfold_settings row yet, so GET always
// returns something PUT can upsert without the frontend special-casing
// "no settings saved yet" vs "existing settings". Cluster resources (and
// the available-partitions list) are NOT here - they come from the Slurm
// module via backend/services/slurmClient.js. Account, email, and the
// output-directory base aren't here either, all for the same reason: they
// come straight from coreApi at request time (req.user.username,
// coreApi.listUsers() for email, coreApi.getUserWorkspacePath() for the
// workspace path), so there's nothing to store in a per-user settings row
// for them - see getRequestContext() below.
const DEFAULT_SETTINGS = {
  // Matches a real, known-working reference script for this cluster
  // (a colleague's prot1_abcfold.slurm).
  slurm_mail_type: 'BEGIN,END,FAIL',
  env_manager: 'micromamba',
  env_name: 'abcfold',
  default_mmseqs2: 1,
  default_templates: 0,
  default_no_visuals: 0
};
const SETTINGS_FIELDS = Object.keys(DEFAULT_SETTINGS);
const ENV_MANAGERS = ['micromamba', 'conda'];

function slugify(text) {
  return text.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') || 'job';
}

// account: req.user.username, documented in docs/MFF-Core_module-core-api.md
// as "the current user, for that request".
// email: req.user itself has no email field, but coreApi.listUsers()
// (system-wide list, {id, username, email, ...} per entry) does - find the
// entry matching req.user.id to get the current user's own email.
// resourceProfile: from the Slurm module via slurmClient.getResourceProfile()
// (coreApi.callModule() under the hood) - null if no Slurm module is
// installed, or it couldn't answer right now. This is admin-configured
// policy keyed by gpuCount (partition/gres/cpus/mem/time an admin decided
// for "a job asking for N GPUs") - a user doesn't pick a partition
// directly, they pick how many GPUs they want and this resolves the rest.
// workspace: coreApi.getUserWorkspacePath(req.user) - { active, path, reason }.
// active:false (not_configured on this deployment, or forbidden - this
// user's own workspace_storage_enabled checkbox in Users & Groups is off,
// or a filesystem error) means this module has nowhere to write job output,
// so job creation and submission are both refused - see POST /jobs and
// /jobs/:id/submit below.
async function getRequestContext(coreApi, req, gpuCount = 1) {
  const account = req.user.username;
  const users = await coreApi.listUsers();
  const currentUser = users.find(u => u.id === req.user.id);
  const email = currentUser ? currentUser.email : undefined;

  const resourceProfile = await slurmClient.getResourceProfile(coreApi, req.headers.authorization, gpuCount);
  const workspace = await coreApi.getUserWorkspacePath(req.user);

  return { account, email, resourceProfile, workspace };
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

// Shared by GET and PUT /settings - the settings row plus everything the
// Setup tab needs to show read-only (account/email/workspace/cluster
// resources) and a preview of the sbatch script those settings would
// currently produce.
async function buildSettingsResponse(coreApi, req, settings) {
  const { account, email, resourceProfile, workspace } = await getRequestContext(coreApi, req);
  const partitions = await slurmClient.listGpuPartitions(coreApi, req.headers.authorization);

  const previewSlug = 'preview';
  // Real jobs land under module-ABCFold/J<jobNumber> - see POST /jobs. No
  // real job exists yet here, so the preview just shows the module's own
  // subfolder without a job number.
  const previewOutputDir = workspace.active ? `${workspace.path}/module-ABCFold`.replace(/\/+/g, '/') : '.';
  const previewCommand = buildAbcfoldCommand({
    inputJsonFilename: `${previewSlug}.input.json`,
    outputDir: previewOutputDir,
    models: ['alphafold3'],
    mmseqs2: !!settings.default_mmseqs2,
    templates: !!settings.default_templates,
    noVisuals: !!settings.default_no_visuals
  });
  const sbatchPreview = buildSbatchScript({
    slug: previewSlug,
    settings,
    abcfoldCommand: previewCommand,
    outputDir: previewOutputDir,
    account,
    email,
    resourceProfile
  });

  return { ...settings, account, email, resourceProfile, workspace, partitions, sbatchPreview };
}

module.exports = function buildRouter(coreApi) {
  const router = express.Router();

  // GET /api/abcfold/settings - the caller's own sbatch/ABCFold defaults,
  // plus read-only account/email/cluster-resource info and a script preview.
  router.get('/settings', coreApi.authenticateToken, async (req, res) => {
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
  router.put('/settings', coreApi.authenticateToken, async (req, res) => {
    const values = normalizeSettings(req.body);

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

  // POST /api/abcfold/settings/preview - regenerates the sbatch preview from
  // whatever's currently in the Setup tab's form, without saving anything.
  // Lets the preview update live as the user edits fields, instead of only
  // refreshing after a real Save.
  router.post('/settings/preview', coreApi.authenticateToken, async (req, res) => {
    try {
      res.json(await buildSettingsResponse(coreApi, req, normalizeSettings(req.body)));
    } catch (err) {
      res.status(500).json({ error: 'Failed to build preview', message: err.message });
    }
  });

  // GET /api/abcfold/jobs - the caller's own job drafts, list view
  router.get('/jobs', coreApi.authenticateToken, async (req, res) => {
    const conn = await coreApi.pool.getConnection();
    try {
      const rows = await conn.query(
        'SELECT id, job_number, name, status, models_selected, created_at FROM abcfold_jobs WHERE owner_id = ? ORDER BY created_at DESC',
        [req.user.id]
      );
      res.json(rows);
    } catch (err) {
      res.status(500).json({ error: 'Failed to fetch jobs', message: err.message });
    } finally {
      conn.release();
    }
  });

  // GET /api/abcfold/jobs/:id - full draft, ownership check baked into the
  // WHERE clause so this never reveals whether another user's job exists.
  router.get('/jobs/:id', coreApi.authenticateToken, async (req, res) => {
    const conn = await coreApi.pool.getConnection();
    try {
      const rows = await conn.query(
        'SELECT * FROM abcfold_jobs WHERE id = ? AND owner_id = ?',
        [req.params.id, req.user.id]
      );
      if (rows.length === 0) return res.status(404).json({ error: 'Job not found' });
      res.json(rows[0]);
    } catch (err) {
      res.status(500).json({ error: 'Failed to fetch job', message: err.message });
    } finally {
      conn.release();
    }
  });

  // POST /api/abcfold/jobs - generates the AF3 input JSON, abcfold command,
  // and sbatch script, and persists them as a draft. Still just a draft
  // after this - actual submission is a separate step, POST /jobs/:id/submit.
  router.post('/jobs', coreApi.authenticateToken, async (req, res) => {
    const {
      name, sequences, modelSeeds, models,
      mmseqs2, templates, customTemplatePath,
      ligandSmiles, ligandCcd, ligandChain,
      modelParamsPath, override, noVisuals,
      outputDirOverride, gpuCount
    } = req.body;

    if (!name || !name.trim()) return res.status(400).json({ error: 'name is required' });
    if (!Array.isArray(sequences) || sequences.length === 0) {
      return res.status(400).json({ error: 'at least one sequence entry is required' });
    }
    if (!Array.isArray(models) || models.length === 0) {
      return res.status(400).json({ error: 'at least one model must be selected' });
    }
    const requestedGpuCount = Number.isInteger(gpuCount) && gpuCount > 0 ? gpuCount : 1;

    const conn = await coreApi.pool.getConnection();
    try {
      const { account, email, resourceProfile, workspace } = await getRequestContext(coreApi, req, requestedGpuCount);
      if (!workspace.active) {
        return res.status(503).json({ error: 'Workspace storage is not available for this user.' });
      }

      const settingsRows = await conn.query('SELECT * FROM abcfold_settings WHERE owner_id = ?', [req.user.id]);
      const settings = settingsRows[0] || DEFAULT_SETTINGS;

      const seeds = (modelSeeds && modelSeeds.length > 0) ? modelSeeds : [1];
      const af3Input = buildAf3Input({ name, sequences, modelSeeds: seeds });
      const inputErrors = validateAf3Input(af3Input);
      if (inputErrors.length > 0) return res.status(400).json({ error: 'Invalid job input', details: inputErrors });

      // Per-owner sequential number (1, 2, 3, ...), not the row's own global
      // id - shown to the user as "J<jobNumber>" and used to name this job's
      // own output folder, under this module's own subfolder of the user's
      // core workspace (workspace.path is just the user's raw core-provisioned
      // directory - core has no notion of "module-ABCFold" inside it).
      const numberRows = await conn.query(
        'SELECT COALESCE(MAX(job_number), 0) + 1 AS nextNumber FROM abcfold_jobs WHERE owner_id = ?',
        [req.user.id]
      );
      const jobNumber = numberRows[0].nextNumber;

      const slug = `${slugify(name)}-${Date.now()}`;
      const outputDir = (outputDirOverride && outputDirOverride.trim())
        || `${workspace.path}/module-ABCFold/J${jobNumber}`.replace(/\/+/g, '/');
      const inputJsonFilename = `${slug}.input.json`;

      const abcfoldCommand = buildAbcfoldCommand({
        inputJsonFilename,
        outputDir,
        models,
        mmseqs2: mmseqs2 !== undefined ? !!mmseqs2 : !!settings.default_mmseqs2,
        templates: templates !== undefined ? !!templates : !!settings.default_templates,
        customTemplatePath,
        ligandSmiles,
        ligandCcd,
        ligandChain,
        modelParamsPath,
        override: !!override,
        noVisuals: noVisuals !== undefined ? !!noVisuals : !!settings.default_no_visuals
      });

      const sbatchScript = buildSbatchScript({ slug, settings, abcfoldCommand, outputDir, account, email, resourceProfile });

      const result = await conn.query(
        `INSERT INTO abcfold_jobs
          (owner_id, job_number, name, status, models_selected, output_dir, input_json_filename, input_json, abcfold_command, sbatch_script)
         VALUES (?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?)`,
        [req.user.id, jobNumber, name, models.join(','), outputDir, inputJsonFilename, JSON.stringify(af3Input, null, 2), abcfoldCommand, sbatchScript]
      );

      const rows = await conn.query('SELECT * FROM abcfold_jobs WHERE id = ?', [result.insertId]);
      res.status(201).json(rows[0]);
    } catch (err) {
      res.status(500).json({ error: 'Failed to create job', message: err.message });
    } finally {
      conn.release();
    }
  });

  // POST /api/abcfold/jobs/:id/submit - hands a draft's script + input off
  // to the Slurm module for real submission (slurmClient.submitJob(), built
  // on coreApi.callModule()). userWorkspacePath comes from
  // coreApi.getUserWorkspacePath(req.user) - a real, core-provisioned
  // per-user directory (see docs/MFF-Core_module-core-api.md) - never from
  // this module's own settings; every active:false reason (not_configured -
  // no WORKSPACE_BASE_DIR set on this deployment, or forbidden - this user's
  // own workspace_storage_enabled checkbox in Users & Groups is off, or a
  // filesystem error) maps to the same generic 503, matching the convention
  // core's own docs establish and the Slurm module's own /jobs route already
  // follows.
  router.post('/jobs/:id/submit', coreApi.authenticateToken, async (req, res) => {
    const conn = await coreApi.pool.getConnection();
    try {
      const jobRows = await conn.query('SELECT * FROM abcfold_jobs WHERE id = ? AND owner_id = ?', [req.params.id, req.user.id]);
      if (jobRows.length === 0) return res.status(404).json({ error: 'Job not found' });
      const job = jobRows[0];

      // The Setup/Run tabs generate this module's own best-effort script, but
      // this cluster has real, site-specific requirements (env vars, module
      // loads) this module doesn't know how to generate yet - so until it
      // does, the user can hand-edit the script in the Results tab before
      // submitting, and whatever they submit is what actually runs.
      const scriptContent = (typeof req.body?.scriptContent === 'string' && req.body.scriptContent.trim())
        ? req.body.scriptContent
        : job.sbatch_script;

      const workspace = await coreApi.getUserWorkspacePath(req.user);
      if (!workspace.active) {
        return res.status(503).json({ error: 'Workspace storage is not available for this user.' });
      }

      const result = await slurmClient.submitJob(coreApi, req.headers.authorization, {
        userWorkspacePath: workspace.path,
        scriptContent,
        inputFiles: [{ filename: job.input_json_filename, content: job.input_json }],
        jobName: job.name
      });

      if (!result.success) {
        return res.status(result.status || 502).json({ error: 'Failed to submit job', message: result.error });
      }

      // Persist whatever was actually submitted, so the stored record (and
      // what the Results tab shows afterwards) matches reality, not just the
      // auto-generated version this module started with.
      await conn.query(
        'UPDATE abcfold_jobs SET status = ?, slurm_job_id = ?, sbatch_script = ? WHERE id = ?',
        ['SUBMITTED', result.jobId, scriptContent, job.id]
      );
      const updated = await conn.query('SELECT * FROM abcfold_jobs WHERE id = ?', [job.id]);
      res.json(updated[0]);
    } catch (err) {
      res.status(500).json({ error: 'Failed to submit job', message: err.message });
    } finally {
      conn.release();
    }
  });

  // GET /api/abcfold/jobs/:id/status - live status from the Slurm module
  // (slurmClient.getJobStatus()), and refreshes this job's cached status
  // column so the list view stays reasonably fresh without polling Slurm
  // for every job every time.
  router.get('/jobs/:id/status', coreApi.authenticateToken, async (req, res) => {
    const conn = await coreApi.pool.getConnection();
    try {
      const jobRows = await conn.query('SELECT * FROM abcfold_jobs WHERE id = ? AND owner_id = ?', [req.params.id, req.user.id]);
      if (jobRows.length === 0) return res.status(404).json({ error: 'Job not found' });
      const job = jobRows[0];
      if (!job.slurm_job_id) return res.status(400).json({ error: 'Job has not been submitted yet' });

      const result = await slurmClient.getJobStatus(coreApi, req.headers.authorization, job.slurm_job_id);
      if (!result.success) {
        return res.status(result.status || 502).json({ error: 'Failed to fetch job status', message: result.error });
      }

      await conn.query('UPDATE abcfold_jobs SET status = ? WHERE id = ?', [result.state, job.id]);
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: 'Failed to fetch job status', message: err.message });
    } finally {
      conn.release();
    }
  });

  // GET /api/abcfold/jobs/:id/files - filenames currently in the job's
  // Slurm working directory (slurmClient.listJobFiles()).
  router.get('/jobs/:id/files', coreApi.authenticateToken, async (req, res) => {
    const conn = await coreApi.pool.getConnection();
    try {
      const jobRows = await conn.query('SELECT * FROM abcfold_jobs WHERE id = ? AND owner_id = ?', [req.params.id, req.user.id]);
      if (jobRows.length === 0) return res.status(404).json({ error: 'Job not found' });
      const job = jobRows[0];
      if (!job.slurm_job_id) return res.json([]);

      res.json(await slurmClient.listJobFiles(coreApi, req.headers.authorization, job.slurm_job_id));
    } catch (err) {
      res.status(500).json({ error: 'Failed to list job files', message: err.message });
    } finally {
      conn.release();
    }
  });

  // GET /api/abcfold/jobs/:id/files/:filename - hands back one file's raw
  // content (slurmClient.downloadJobFile()). Filename is validated to a
  // plain name (no path separators) before use, same rule submitJob's own
  // inputFiles already follow - both guards against path traversal and
  // Content-Disposition header injection.
  router.get('/jobs/:id/files/:filename', coreApi.authenticateToken, async (req, res) => {
    if (!/^[\w.-]+$/.test(req.params.filename)) {
      return res.status(400).json({ error: 'Invalid filename' });
    }

    const conn = await coreApi.pool.getConnection();
    try {
      const jobRows = await conn.query('SELECT * FROM abcfold_jobs WHERE id = ? AND owner_id = ?', [req.params.id, req.user.id]);
      if (jobRows.length === 0) return res.status(404).json({ error: 'Job not found' });
      const job = jobRows[0];
      if (!job.slurm_job_id) return res.status(400).json({ error: 'Job has not been submitted yet' });

      const content = await slurmClient.downloadJobFile(coreApi, req.headers.authorization, job.slurm_job_id, req.params.filename);
      if (content === null) return res.status(502).json({ error: 'Failed to download file' });

      res.setHeader('Content-Disposition', `attachment; filename="${req.params.filename}"`);
      res.send(content);
    } catch (err) {
      res.status(500).json({ error: 'Failed to download job file', message: err.message });
    } finally {
      conn.release();
    }
  });

  return router;
};
