# ABCFold

An [MFF-core](../mff-core) feature module for running [ABCFold](https://github.com/rigdenlab/ABCFold) — a protein-structure-prediction tool wrapping AlphaFold3/Boltz/Chai-1/etc. — on a Slurm cluster. Users provide protein sequences and optional ligand SMILES; this module generates the AlphaFold3-format input JSON, the `abcfold` CLI invocation, and a Slurm sbatch script as a draft (actual submission isn't available yet — see "Known limitations" below).

## Quick start

```bash
nvm use
npm install
cp dev/.env.dev.example dev/.env.dev   # edit if your local MariaDB isn't localhost/root/no-password
npm run dev:db:setup
npm run dev
```

Backend harness on `http://localhost:4100`, frontend harness on `http://localhost:3000`. See `docs/MFF-Module_ABCFold_dev-setup.md`.

## Structure

```
module.manifest.json    # id, label, version, tablePrefix, mountPath - single source of truth
backend/                 # this module's real Express router + own DB tables
frontend/                 # this module's real React components
dev/                       # local dev harness ONLY - never installed into core, see docs/MFF-Module_ABCFold_dev-setup.md
docs/                       # symlink to mff-core's own docs/ - a shared space core and every module
                            # link to. This module's own docs live there too, under its own filename
                            # prefix: MFF-Module_ABCFold_dev-setup.md. The coreApi contract, manifest
                            # schema, UI guide, and install/database-provisioning docs are core's own
                            # MFF-Core_*.md files in that same shared folder, not duplicated here.
```

## Installing into a real mff-core checkout

See `docs/MFF-Core_module-database-provisioning.md`.

## Known limitations

This module (ABCFold) can generate job drafts (sbatch script + input JSON) but cannot submit them yet — coreApi has no job-submission hand-off to a Slurm module yet (no `coreApi.slurm.*`, no shared job-queue table). (Its dependency on the Slurm module being installed is itself already enforced via `module.manifest.json`'s `requires` field — see `docs/MFF-Core_module-manifest.md`.)
