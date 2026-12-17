# ABCFold

An [MFF-core](../mff-core) feature module for running [ABCFold](https://github.com/rigdenlab/ABCFold) — a protein-structure-prediction tool wrapping AlphaFold3/Boltz/Chai-1/etc. — on a Slurm cluster. Users provide protein sequences and optional ligand SMILES; this module generates the AlphaFold3-format input JSON, the `abcfold` CLI invocation, and a Slurm sbatch script as a draft (actual submission isn't available yet — see "Known limitations" below).

## Quick start

```bash
nvm use
npm install
```

This repo has no local dev harness - real testing happens by installing it into a real mff-core checkout (see below).

## Structure

```
module.manifest.json    # id, label, version, tablePrefix, mountPath - single source of truth
backend/                 # this module's real Express router + own DB tables
frontend/                 # this module's real React components
docs/                       # symlink to mff-core's own docs/ - a shared space core and every module
                            # link to. The coreApi contract, manifest schema, UI guide, and
                            # install/database-provisioning docs are core's own MFF-Core_*.md
                            # files in that shared folder, not duplicated here.
```

## Installing into a real mff-core checkout

Full mechanism: `docs/MFF-Core_module-database-provisioning.md`. Two cases:

**A genuinely fresh Install (this module has never been installed on this deployment before)** needs no manual step at all. Clicking Install on Preferences → Modules provisions this module's own database and user, generates a random password, and writes `MODULE_ABCFOLD_DB_HOST`/`_USER`/`_PASSWORD`/`_NAME` into `App_backend/.env` itself — there is nothing for an admin to generate or type. This is already fully automatic, per `docs/MFF-Core_module-database-provisioning.md`'s "What Install and Update actually do".

**Migrating an already-installed deployment from before `coreApi.getModuleConfig()`** (true for every real deployment of this module as of this writing) needs one manual, one-time step before the next Update — this is *not* automatic, and must be done by an admin with shell access:

1. Find this module's four existing values in its old module-local `.env` (`App_frontend/src/core/abcfold/.env`): `MODULE_DB_HOST`, `MODULE_DB_USER`, `MODULE_DB_PASSWORD`, `MODULE_DB_NAME`.
2. Copy them into core's own `App_backend/.env`, renamed with this module's own prefix: `MODULE_ABCFOLD_DB_HOST`, `MODULE_ABCFOLD_DB_USER`, `MODULE_ABCFOLD_DB_PASSWORD`, `MODULE_ABCFOLD_DB_NAME`.
3. Delete the old `App_frontend/src/core/abcfold/.env` file.
4. Restart core's own backend, then run Update (or Apply Schema) for this module.

Skipping this leaves the module unable to reach its own database after the next Update — `readModuleDbCredentials()` finds nothing under the new prefix and refuses rather than guessing (see `docs/MFF-Core_module-database-provisioning.md`'s "Migrating an already-installed module" section for the full reasoning).

## Known limitations

Jobs are submitted through the Slurm module. The job script is always built by the server from the checked form fields; it is shown to the user but cannot be edited.

## Site settings

Administrators and developers set the three folders of the site on the module's **Setup** page, under "For the whole
site": the AlphaFold 3 model parameters, the local sequence database (needed only for jobs run without MMseqs2) and the
shared MSA library (the same folder as AlphaPulldown's; unset: not used). A deployment that still has them in core's
`.env` (`MODULE_ABCFOLD_MODEL_PARAMS`, `_DATABASE_DIR`, `_LIBRARY_DIR`) keeps using that value until one is saved in
Setup. Folder permissions of the library: see the internal notes. Sets made with local databases are only used when the
sequence database folder holds database files of the same names and sizes.

Optional values in core's `.env` (restart the backend after changing them):

- `MODULE_ABCFOLD_TEMPLATE_ENV`: name of the environment holding AlphaPulldown, in which a job redoes the template
  search alone for a stored MSA whose templates are old or missing. Unset: `alphafold3_alphapulldown`. If it cannot
  be run, the job searches in full.
- `MODULE_ABCFOLD_MAMBA_EXE`, `MODULE_ABCFOLD_MAMBA_ROOT_PREFIX`: absolute paths of the `micromamba` program and
  its root folder, for job scripts. Unset: taken from the job's environment or `PATH`, else asked from a
  throwaway interactive shell of the account running the job.

## Genetic databases tab

Shows AlphaPulldown's list of genetic databases and passes Update, Check, Stop and Resume on to it
(`backend/routes/databaseRoutes.js`); AlphaPulldown owns the databases and the updater. A user needs the ABCFold
page "Genetic databases" (closed until granted: developers and administrators). With core v0.1.316 or later that
is enough (`optionalCalls` in the manifest); on an older core they also need their own access to AlphaPulldown.

## Shared MSA library

With the library set up, a job looks up each protein chain by its exact sequence (or as a piece, at least 30
residues, of a longer library protein) before anything is searched. This is done inside the job by
`backend/jobscripts/msa_library.py`. The store is `features/` in the library, which AlphaPulldown reads and
writes too; newly computed MSAs are added there in sets named `abcfold_*`, and a finished file is never replaced
or removed. It is not used for jobs with a custom template, or with templates and an engine other than
AlphaFold 3. In a job searching local databases, library MSAs are used only when every chain has one. The layout
is described in that file.
