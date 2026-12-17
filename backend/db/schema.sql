-- This module's own tables. No migrations, ever - this file is the single
-- source of truth for this module's schema, edited directly (same rule as
-- mff-core's own App_backend/install/schema.sql). Every table MUST be
-- prefixed with module.manifest.json's tablePrefix ("abcfold_" -
-- rename both together if you rename the module).
--
-- Imported by mff-core's own moduleDatabaseProvisioner.js, against this
-- module's own dedicated database (mff_module_<id>) created for it at
-- Install/Update time - see backend/config/database.js's header comment for
-- how this module reads it, and mff-core's own
-- docs/MFF-Core_module-database-provisioning.md for how core provisions it.

-- One row per user, upserted from the Setup tab. Holds ABCFold's OWN
-- resource request outright: default_partition/default_cpus_per_task/
-- default_mem/default_time are this module's own settings for what an
-- ABCFold job actually needs to run, not
-- something dependent on an admin having configured anything on the
-- Slurm module's side. The GRES request is computed at job-creation time
-- from the requested GPU count (gpu:<count>), and the partition actually
-- used is cross-checked against backend/services/slurmClient.js's
-- listGpuPartitions() (live cluster detection, no admin config needed -
-- see docs/MFF-Module-SLURM_slurm-config.md), falling back to
-- default_partition only if that detection comes back empty. account/email
-- both come straight from coreApi at request time (req.user.username,
-- coreApi.listUsers() for email), and each job's output directory comes
-- from coreApi.getUserWorkspacePath(req.user) - neither is cached in this
-- module's own table. If that workspace isn't active for a user (see
-- abcfoldRoutes.js's POST /jobs and /jobs/:id/submit), this module
-- refuses to create or submit jobs for them at all.
CREATE TABLE IF NOT EXISTS abcfold_settings (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  owner_id BIGINT NOT NULL,
  slurm_mail_type VARCHAR(50) NOT NULL DEFAULT 'BEGIN,END,FAIL',
  -- 'micromamba' or 'conda' - which environment manager activates env_name
  -- in the generated sbatch script. Not an ENUM: this file has no
  -- migrations, ever, and a free-form default is easier to extend later.
  env_manager VARCHAR(20) NOT NULL DEFAULT 'micromamba',
  env_name VARCHAR(255) NOT NULL DEFAULT 'abcfold',
  default_partition VARCHAR(100) NOT NULL DEFAULT 'gpu',
  default_cpus_per_task INT NOT NULL DEFAULT 8,
  default_mem VARCHAR(20) NOT NULL DEFAULT '64G',
  default_time VARCHAR(20) NOT NULL DEFAULT '24:00:00',
  default_mmseqs2 TINYINT(1) NOT NULL DEFAULT 1,
  default_templates TINYINT(1) NOT NULL DEFAULT 0,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uniq_owner_id (owner_id)
  -- No FK to setup_users(id) here on purpose: this module's own schema
  -- shouldn't be tightly coupled to core's internal table structure.
  -- owner_id is validated at the application layer (req.user.id, from
  -- coreApi.authenticateToken) instead.
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Settings of the whole site (not of one person), changed on the Setup page by
-- administrators and developers: one row per setting. Today the folders
-- 'model_params', 'database_dir' and 'library_dir'
-- (backend/services/siteSettings.js).
CREATE TABLE IF NOT EXISTS abcfold_site_settings (
  setting_key VARCHAR(100) NOT NULL PRIMARY KEY,
  setting_value TEXT NOT NULL,
  updated_by BIGINT NULL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- One row per created job. Structured columns for cheap list rendering; the
-- generated AF3 input JSON, abcfold CLI command, and sbatch script are stored
-- as full text snapshots. status starts 'queued' (waiting for its turn in the
-- user's queue, see queued_at below) and, once sent to Slurm, tracks the Slurm
-- module's own state vocabulary verbatim (PENDING/RUNNING/COMPLETED/FAILED/
-- CANCELLED/etc, refreshed on every GET /jobs/:id/status poll) - see
-- backend/services/slurmClient.js. 'draft' = could not be sent at all.
CREATE TABLE IF NOT EXISTS abcfold_jobs (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  owner_id BIGINT NOT NULL,
  -- Per-owner sequential number (1, 2, 3, ...) - NOT the same as id, which
  -- is global across every user. Shown to the user as "J<job_number>" and
  -- used to name that job's own workDir under the user's workspace
  -- (see abcfoldRoutes.js's POST /jobs: MAX(job_number)+1 for this owner_id).
  -- DEFAULT 0 exists only so mff-core's schema-diffing ADD COLUMN can add
  -- this column to an already-populated table (it refuses a NOT NULL
  -- column with no DEFAULT on a non-empty table, on purpose - see
  -- docs/MFF-Core_module-database-provisioning.md's "Schema diffing"
  -- section) - every row inserted through this module's own code always
  -- supplies a real value explicitly, this default is never relied on
  -- going forward. Pre-existing rows backfilled this way all read job_number=0
  -- ("J0") until a real admin decides they're worth renumbering by hand -
  -- schema diffing only adds columns, never backfills meaningful values.
  job_number INT NOT NULL DEFAULT 0,
  name VARCHAR(255) NOT NULL,
  -- The name the job is actually RUN under: `name` after AlphaFold 3's own
  -- sanitising (lower-case, spaces to _, only a-z 0-9 _ - . kept - see
  -- backend/services/runName.js), the "name" in this job's input JSON.
  -- `name` stays exactly what the user typed and is what the app shows.
  -- NULL on jobs created before this column existed. Nullable on purpose:
  -- mff-core's schema diffing can only ADD a column like this to a table
  -- that already has rows.
  run_name VARCHAR(255) NULL,
  -- Free-form, not ENUM: this file has no migrations, ever, and the Slurm
  -- module owns this vocabulary, not this module.
  status VARCHAR(20) NOT NULL DEFAULT 'draft',
  -- NULL until POST /jobs/:id/submit succeeds - the Slurm module's own job
  -- identifier, needed for every status/files/download call after that.
  slurm_job_id VARCHAR(100) NULL,
  models_selected VARCHAR(100) NOT NULL,
  -- Homo-oligomer: how many copies of the job's first protein every engine is
  -- given (1-50; 1 = a single chain). Also in run_params / job.json as
  -- "copies"; kept here so the job list can show it.
  homo_copies SMALLINT NOT NULL DEFAULT 1,
  -- This job's workDir - an absolute, on-disk path under the user's core
  -- workspace (coreApi.getUserWorkspacePath). Not created until
  -- POST /jobs/:id/submit actually writes submit.sh + the input JSON here
  -- (a plain draft has no files on disk yet) and hands this same path to
  -- the Slurm module, which requires it to already exist with those files
  -- in place - the Slurm module never creates, writes into, or reads any
  -- directory itself (docs/MFF-Module-SLURM_slurm-config.md). This module
  -- also reads its own file listing/downloads straight back off this path,
  -- since the Slurm module provides no route for that anymore either.
  output_dir VARCHAR(500) NOT NULL,
  input_json_filename VARCHAR(255) NOT NULL,
  input_json LONGTEXT NOT NULL,
  abcfold_command TEXT NOT NULL,
  sbatch_script LONGTEXT NOT NULL,
  -- 1 when the server built sbatch_script from checked fields. A job queued
  -- before that was so is not sent: it has to be resubmitted.
  script_built TINYINT(1) NOT NULL DEFAULT 0,
  -- Why the job failed: the last lines of its slurm.err (or Slurm's own
  -- reason / the submit error when there is none) and Slurm's exit code
  -- (e.g. '1:0', as reported). NULL while nothing has failed.
  failure_reason TEXT NULL,
  exit_code VARCHAR(20) NULL,
  -- Per-user queue (see backend/services/jobQueue.js). A user may create any
  -- number of jobs but only a few are with the Slurm module at a time; the rest
  -- have status 'queued' and are sent oldest queued_at first (ties: lowest
  -- id) when one of those has ended. NULL unless status = 'queued'.
  -- DATETIME(3): two jobs queued in the same second keep their order.
  queued_at DATETIME(3) NULL,
  -- The Run tab fields this job was created/edited with (JSON,
  -- extractRunParams() in abcfoldRoutes.js). job.json is written into the
  -- job's folder only when the job is actually sent, which for a queued job
  -- is later and from another request - this is what that file, and Edit /
  -- Clone while the job is still queued, are made from. NULL on jobs created
  -- before queueing existed (they have their job.json already).
  run_params LONGTEXT NULL,
  -- The Science project this job runs in (core's coreApi.projects; no FK, it
  -- is another module's data). NULL only on jobs created before jobs had
  -- projects, until they are moved into Science's "Project template".
  project_id BIGINT NULL,
  -- 1 for a job that was moved into the template that way: it was never
  -- "run in" that project (nobody can write it), and its item there goes
  -- through Science's template routes with a neutral title.
  in_template TINYINT(1) NOT NULL DEFAULT 0,
  -- What Science's project item list has been told about this job
  -- ("<project_id>:<status>", see backend/services/projectItems.js); when it
  -- differs from the job, registering is pending. retry_at spaces out retries.
  project_item_state VARCHAR(80) NULL,
  project_item_retry_at DATETIME NULL,
  -- Shared MSA library (backend/services/msaLibrary.js): the msa_config.json
  -- of a job that uses it (NULL for a job that does not), and the job's own
  -- report of where each chain's MSA came from (JSON, NULL until it said).
  msa_config TEXT NULL,
  msa_sources LONGTEXT NULL,
  -- When the job ended (Slurm's time, or when it was first seen to have ended),
  -- or could not be sent; NULL while it has not. Read by the daily report.
  ended_at DATETIME NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  KEY idx_owner_id (owner_id),
  UNIQUE KEY uniq_owner_job_number (owner_id, job_number)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Project items still to be removed from Science: the job was deleted, or
-- moved to another project (backend/services/projectItems.js). Rows go once
-- Science has removed the item.
CREATE TABLE IF NOT EXISTS abcfold_item_removals (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  owner_id BIGINT NOT NULL,
  project_id BIGINT NOT NULL,
  item_id VARCHAR(40) NOT NULL,
  from_template TINYINT(1) NOT NULL DEFAULT 0,
  retry_at DATETIME NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  KEY idx_owner (owner_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
