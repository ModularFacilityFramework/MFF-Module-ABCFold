# module.manifest.json

The single source of truth for this module's identity. Both of mff-core's auto-loaders (backend and frontend) detect a module purely by this file's presence — a `src/core/<x>/` folder with no `module.manifest.json` is never touched, no name blocklist involved.

```json
{
  "id": "example",
  "label": "Example Module",
  "version": "0.1.0",
  "tablePrefix": "example_",
  "mountPath": "/example",
  "backendEntry": "backend/index.js",
  "frontendEntry": "frontend/index.js"
}
```

| Field | Meaning |
|---|---|
| `id` | Unique, stable identifier. Used as the key in `/api/modules`, the `App_frontend/src/core/<id>/` folder name after install, and must exactly match what `register()` returns on both sides. Renaming this later means re-cloning under the new name (the old folder won't be cleaned up automatically) and updating `tablePrefix`/`mountPath` consistently. |
| `label` | Human-readable name, shown in the sidebar, the Dashboard tab bar, and the Modules status list in Preferences. |
| `version` | Free-form string (e.g. `"1.4.2"`), shown to admins in the Modules list **verbatim** — as of mff-core commit `93792e8`, core no longer combines it with a git commit count or does any truncation/fallback beyond defaulting to `"0.0.0"` if the field is empty/missing. It is never modified by core; only a real commit to this file changes what's displayed, and it's this repo's own responsibility to bump it when a change should read as a new version. |
| `tablePrefix` | Every table this module creates in `backend/db/schema.sql` must start with this prefix, no exceptions (avoids collisions with `core_`/`setup_` and every other module's own prefix). |
| `mountPath` | Where this module's backend router gets mounted, appended to core's own `apiBasePath` (e.g. `/api` + `/example` = `/api/example`). |
| `backendEntry` | Path to the backend entry file, relative to this module's installed folder root. |
| `frontendEntry` | Path to the frontend entry file, relative to this module's installed folder root. |
| `requires` | Optional array of other module `id`s this module needs installed alongside it (e.g. `["slurm"]`). **Purely advisory today** — mff-core's moduleLoader does not read or validate this field, so a module declaring a `requires` entry will still install and load with the named module absent. It exists so the intent is at least machine-readable until core adds real dependency checking (see `docs/coreApi.md`'s "Missing: module-dependency declaration" section). Omit the field entirely if a module has no such dependency. |

## Renaming this template into a real module

1. Pick a real `id` (short, lowercase, matches your `tablePrefix` minus the trailing underscore) and update all five fields above.
2. Rename every `example_*` table in `backend/db/schema.sql` to `<id>_*`.
3. Update `dev/.env.dev.example`'s `DB_NAME` default to `<id>_dev`.
4. `package.json`'s `name` field, for tidiness (not load-bearing anywhere).
