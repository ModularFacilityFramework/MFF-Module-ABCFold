-- This module's own tables. No migrations, ever - this file is the single
-- source of truth for this module's schema, edited directly (same rule as
-- mff-core's own App_backend/install/schema.sql). Every table MUST be
-- prefixed with module.manifest.json's tablePrefix ("abcfold_" -
-- rename both together if you rename the module).
--
-- Imported by mff-core's own moduleDatabaseProvisioner.js, against this
-- module's own dedicated database (mff_module_<id>) created for it at
-- Install/Update time - see docs/coreApi.md's database section. For local
-- dev, dev/db/dev-setup.js imports this same file against a throwaway
-- <id>_dev database instead - a separate, non-interacting system.

-- One row per user, upserted from the Setup tab. Holds the sbatch/cluster
-- and ABCFold defaults reused every time that user creates a job draft.
CREATE TABLE IF NOT EXISTS abcfold_settings (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  owner_id BIGINT NOT NULL,
  slurm_partition VARCHAR(100) NOT NULL DEFAULT '',
  slurm_account VARCHAR(100) NOT NULL DEFAULT '',
  slurm_nodes INT NOT NULL DEFAULT 1,
  slurm_ntasks INT NOT NULL DEFAULT 1,
  slurm_cpus_per_task INT NOT NULL DEFAULT 8,
  slurm_gres VARCHAR(50) NOT NULL DEFAULT 'gpu:1',
  slurm_mem VARCHAR(20) NOT NULL DEFAULT '64G',
  slurm_time VARCHAR(20) NOT NULL DEFAULT '24:00:00',
  slurm_mail_user VARCHAR(255) NOT NULL DEFAULT '',
  slurm_mail_type VARCHAR(50) NOT NULL DEFAULT '',
  micromamba_env VARCHAR(255) NOT NULL DEFAULT 'abcfold',
  output_base_dir VARCHAR(500) NOT NULL DEFAULT '',
  default_mmseqs2 TINYINT(1) NOT NULL DEFAULT 1,
  default_templates TINYINT(1) NOT NULL DEFAULT 0,
  default_no_visuals TINYINT(1) NOT NULL DEFAULT 0,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uniq_owner_id (owner_id)
  -- No FK to setup_users(id) here on purpose: this file also runs standalone
  -- against dev/db/dev-setup.js's throwaway <id>_dev database, which has no
  -- setup_users table at all. Add the FK back in when installing into a real
  -- core database if you want it enforced there.
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- One row per created job draft. Structured columns for cheap list
-- rendering; the generated AF3 input JSON, abcfold CLI command, and sbatch
-- script are stored as full text snapshots - this module has no submission
-- path yet (see docs/coreApi.md's "Missing: module-dependency declaration"
-- section), so a draft's artifacts never change after creation today.
CREATE TABLE IF NOT EXISTS abcfold_jobs (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  owner_id BIGINT NOT NULL,
  name VARCHAR(255) NOT NULL,
  -- Free-form, not ENUM: always 'draft' today, but a future Slurm module
  -- writing back real statuses (queued/running/completed/failed) shouldn't
  -- require a schema migration - this file has no migrations, ever.
  status VARCHAR(20) NOT NULL DEFAULT 'draft',
  models_selected VARCHAR(100) NOT NULL,
  output_dir VARCHAR(500) NOT NULL,
  input_json_filename VARCHAR(255) NOT NULL,
  input_json LONGTEXT NOT NULL,
  abcfold_command TEXT NOT NULL,
  sbatch_script LONGTEXT NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  KEY idx_owner_id (owner_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
