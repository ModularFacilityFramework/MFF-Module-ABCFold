// Setup tab - sbatch/cluster and ABCFold defaults, one row per user
// (GET/PUT /abcfold/settings). Only ever touches core through the coreApi
// prop - see docs/MFF-Core_module-core-api.md for the contract.
import React, { useEffect, useRef, useState } from 'react';
import { usePageState } from '../usePageState';
import { Help, Tip } from '../help';
import styles from '../styles/SetupTab.module.css';

const FIELDS = [
  { key: 'env_name', label: 'Environment name', type: 'text' },
  { key: 'slurm_mail_type', label: 'Mail type (optional, e.g. END,FAIL)', type: 'text' }
];

// This module's own resource request - not looked up from anywhere, just
// what an ABCFold job actually needs to run (see backend/db/schema.sql's
// abcfold_settings table comment). Partition is handled separately, as a
// dropdown built from live cluster data when there is any (see the
// Partition field below) - these three are always used as typed.
const RESOURCE_FIELDS = [
  { key: 'default_cpus_per_task', label: 'CPUs per task', type: 'number' },
  { key: 'default_mem', label: 'Memory (e.g. 64G)', type: 'text' },
  { key: 'default_time', label: 'Wall time (e.g. 24:00:00)', type: 'text' }
];

const CHECKBOXES = [
  {
    key: 'default_mmseqs2',
    label: 'Use MMseqs2 (public ColabFold API - needs internet) instead of the local database, by default'
  },
  { key: 'default_templates', label: 'Use templates by default' }
];

// The settings a person can change here. Unsaved edits to them are kept as a
// draft (see usePageState.js) so leaving the tab, reloading or logging out does
// not throw them away; Save clears it.
const EDITABLE_FIELDS = [
  'env_manager', 'env_name', 'slurm_mail_type', 'default_partition', 'default_cpus_per_task',
  'default_mem', 'default_time', 'default_mmseqs2', 'default_templates'
];

// The other two folders of the whole site (the model parameters one has its
// own block below, with the checks of what is in it).
const SITE_FOLDERS = [
  {
    name: 'databaseDir',
    tipKey: 'database_dir',
    label: 'Sequence database folder',
    hint: 'The local sequence database, used by jobs that do not use MMseqs2 and to check MSA library versions.'
  },
  {
    name: 'libraryDir',
    tipKey: 'library_dir',
    label: 'Shared MSA library folder',
    hint: 'Where finished alignments are kept and reused. Give the same folder as AlphaPulldown.'
  }
];

// One folder with its own Save button; an unsaved edit is kept as a draft.
function SiteFolder({ coreApi, readOnly, folder, saved, onSaved }) {
  const [draft, setDraft] = usePageState(coreApi, `setup.${folder.name}Draft`, null, v => v === null || typeof v === 'string');
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState({ text: '', ok: false });
  const shown = draft !== null ? draft : (saved.value || '');

  function save(value) {
    if (readOnly) return;
    setSaving(true);
    setMessage({ text: '', ok: false });
    coreApi.api.put('/abcfold/site-settings', { [folder.name]: value })
      .then(res => {
        setDraft(null);
        setMessage({ text: 'Saved.', ok: true });
        onSaved(res.data);
      })
      .catch(err => setMessage({ text: err.response?.data?.message || err.response?.data?.error || err.message, ok: false }))
      .finally(() => setSaving(false));
  }

  return (
    <>
      <label className={styles.field}>
        <span><Tip coreApi={coreApi} tab="setup" tipKey={folder.tipKey} anchor="site">{folder.label}</Tip></span>
        <input
          type="text"
          value={shown}
          placeholder={saved.serverValue || '/full/path/to/the/folder'}
          disabled={readOnly}
          onChange={e => { setDraft(e.target.value); setMessage({ text: '', ok: false }); }}
          onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); save(shown); } }}
        />
      </label>
      <p className={styles.hint}>
        {folder.hint} It must be a full path.
        {saved.source === 'server' && ' Nothing is saved here, so the folder set on the server is used.'}
        {saved.source === null && ' No folder is set.'}
      </p>
      {message.text && <p className={message.ok ? styles.success : styles.fieldError}>{message.text}</p>}
      <button type="button" className={styles.saveButton} disabled={saving || readOnly || draft === null} onClick={() => save(draft)}>
        {saving ? 'Saving...' : 'Save folder'}
      </button>
    </>
  );
}

function SetupTab({ coreApi, readOnly }) {
  const { api } = coreApi;
  const [form, setForm] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  // The script preview starts closed; whether it is open is remembered.
  const [scriptOpen, setScriptOpen] = usePageState(coreApi, 'setup.scriptOpen', false, v => typeof v === 'boolean');
  const [savedDraft, setSavedDraft] = usePageState(
    coreApi, 'setup.draft', null,
    v => v === null || (typeof v === 'object' && v !== null && typeof v.fields === 'object' && v.fields !== null)
  );
  // True once the person has changed something that is not saved yet.
  const dirtyRef = useRef(false);
  // The site's model parameters folder (administrators and developers): an
  // unsaved edit is kept as a draft, like the form above.
  const [folderDraft, setFolderDraft] = usePageState(coreApi, 'setup.modelParamsDraft', null, v => v === null || typeof v === 'string');
  const [folderSaving, setFolderSaving] = useState(false);
  const [folderMessage, setFolderMessage] = useState({ text: '', ok: false });

  useEffect(() => {
    api.get('/abcfold/settings')
      .then(res => {
        const data = res.data;
        // If the saved default_partition isn't one of the live cluster's
        // real partitions at all, default the dropdown to a GPU-capable
        // one instead of showing a stale/invalid selection - this only
        // changes what's shown, not what's saved, until Save is clicked.
        const partitions = data.partitions || [];
        const gpuPartitions = partitions.filter(p => p.gpusPerNode > 0);
        const isValid = partitions.some(p => p.name === data.default_partition);
        const resolvedDefaultPartition = (!isValid && gpuPartitions.length > 0) ? gpuPartitions[0].name : data.default_partition;
        let loaded = { ...data, default_partition: resolvedDefaultPartition };
        // Unsaved edits from an earlier visit go back on top of what is saved.
        // A partition that is no longer on this cluster is not restored.
        if (savedDraft && typeof savedDraft === 'object' && savedDraft.fields && typeof savedDraft.fields === 'object') {
          const fields = {};
          for (const key of EDITABLE_FIELDS) if (savedDraft.fields[key] !== undefined) fields[key] = savedDraft.fields[key];
          if (partitions.length > 0 && fields.default_partition !== undefined && !partitions.some(p => p.name === fields.default_partition)) {
            delete fields.default_partition;
          }
          loaded = { ...loaded, ...fields };
          dirtyRef.current = true;
        }
        setForm(loaded);
      })
      .catch(err => setError(err.message))
      .finally(() => setLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api]);

  function refreshPreview() {
    return api.post('/abcfold/settings/preview', form)
      .then(res => setForm(f => (f ? { ...f, sbatchPreview: res.data.sbatchPreview } : f)))
      .catch(() => {});
  }

  // Live preview: regenerate the sbatch preview shortly after any editable
  // field changes, without waiting for Save - POST /settings/preview builds
  // the same response GET/PUT do, but never touches the database.
  useEffect(() => {
    if (!form) return undefined;
    const timer = setTimeout(refreshPreview, 400);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    api, form?.env_manager, form?.env_name, form?.slurm_mail_type,
    form?.default_partition, form?.default_cpus_per_task, form?.default_mem, form?.default_time,
    form?.default_mmseqs2, form?.default_templates
  ]);

  function updateField(key, value) {
    dirtyRef.current = true;
    setForm(f => ({ ...f, [key]: value }));
    setSaved(false);
  }

  // Keeps the unsaved edits saved as the draft, as they happen.
  useEffect(() => {
    if (!form || !dirtyRef.current) return;
    const fields = {};
    for (const key of EDITABLE_FIELDS) fields[key] = form[key];
    setSavedDraft({ fields });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form]);

  function handleSubmit(e) {
    e.preventDefault();
    if (readOnly) return;
    setSaving(true);
    setError('');
    api.put('/abcfold/settings', form)
      .then(res => {
        dirtyRef.current = false;
        setSavedDraft(null);
        setForm(res.data);
        setSaved(true);
      })
      .catch(err => setError(err.response?.data?.message || err.message))
      .finally(() => setSaving(false));
  }

  // After a folder is saved: what the server now says about all three, and the
  // script preview, which uses them.
  function folderSaved(data) {
    setForm(f => ({ ...f, ...data }));
    api.post('/abcfold/settings/preview', form)
      .then(p => setForm(f => (f ? { ...f, sbatchPreview: p.data.sbatchPreview } : f)))
      .catch(() => {});
  }

  function saveFolder(value) {
    if (readOnly) return;
    setFolderSaving(true);
    setFolderMessage({ text: '', ok: false });
    api.put('/abcfold/site-settings', { modelParams: value })
      .then(res => {
        setFolderDraft(null);
        setFolderMessage({ text: 'Saved.', ok: true });
        folderSaved(res.data);
      })
      .catch(err => setFolderMessage({ text: err.response?.data?.message || err.response?.data?.error || err.message, ok: false }))
      .finally(() => setFolderSaving(false));
  }

  if (loading) return <div className={styles.loading}>Loading...</div>;
  if (!form) return <div className={styles.errorBanner}>{error || 'Failed to load settings'}</div>;

  const workspace = form.workspace || { active: false, path: null, reason: null };
  // 'no_slurm_access': this specific user isn't registered as a Slurm user
  // at all (checked against sacctmgr on the Slurm module's side) - a
  // per-user permission fact, not the same thing as the module being down.
  // 'unreachable': anything else (not installed, network error, timeout).
  // Only affects the live partitions list below - it never blocks a job,
  // since default_partition always provides a real value to fall back on.
  // 'no_slurm_module_access': core has not granted this person the Slurm
  // module itself (it answers 404 for them) - a different fix for an
  // administrator than registering the account with Slurm.
  let slurmMessage = 'The Slurm module is not reachable right now.';
  if (form.slurmError === 'no_slurm_access') {
    slurmMessage = "You don't have Slurm access - ask an administrator to register your account with Slurm.";
  } else if (form.slurmError === 'no_slurm_module_access') {
    slurmMessage = "Your account hasn't been granted access to the Slurm module, so jobs can't be submitted or checked - ask an administrator to grant it.";
  }
  const slurmDetail = (form.slurmErrorStatus || form.slurmErrorMessage)
    ? `status: ${form.slurmErrorStatus ?? 'none'}, error: ${form.slurmErrorMessage || 'none'}`
    : null;

  return (
    <form className={styles.form} onSubmit={handleSubmit}>
      <p className={styles.submissionNote}>
        Partition/CPUs/memory/wall time below are this module&apos;s own resource request for an ABCFold
        job - real defaults, not something waiting on any external configuration. Partition is a dropdown
        of this cluster&apos;s actual GPU partitions when that data is available, defaulting to one that
        actually has GPUs; otherwise it&apos;s a plain field you can type into yourself. GRES scales with
        the GPU count you choose in the Run tab. Account, email, and each job&apos;s output directory are
        pulled automatically, from your core account and core-provisioned workspace.
      </p>

      {form.slurmError && (
        <p className={styles.errorBanner}>
          {slurmMessage}
          {' '}<Help coreApi={coreApi} page="faq" anchor="cannot-run" label="Why can't I run a job?" />
          {slurmDetail && <><br /><code>{slurmDetail}</code></>}
        </p>
      )}

      {!workspace.active && !form.projectStorage && (
        <p className={styles.errorBanner}>
          Your workspace storage isn&apos;t available ({workspace.reason || 'unknown reason'}) — you
          can&apos;t create or submit ABCFold jobs until this is resolved. Contact an administrator.
          {' '}<Help coreApi={coreApi} page="faq" anchor="cannot-run" label="Why can't I run a job?" />
        </p>
      )}

      <h4 className={styles.sectionTitle}>Environment <Help coreApi={coreApi} page="setup" anchor="setup" label="Setup" /></h4>
      <div className={styles.grid}>
        <label className={styles.field}>
          <span><Tip coreApi={coreApi} tab="setup" tipKey="env_manager" anchor="setup">Environment manager</Tip></span>
          <select value={form.env_manager} onChange={e => updateField('env_manager', e.target.value)}>
            <option value="micromamba">micromamba</option>
            <option value="conda">conda</option>
          </select>
        </label>
        {FIELDS.map(field => (
          <label key={field.key} className={styles.field}>
            <span><Tip coreApi={coreApi} tab="setup" tipKey={field.key} anchor="setup">{field.label}</Tip></span>
            <input
              type={field.type}
              value={form[field.key] ?? ''}
              onChange={e => updateField(field.key, field.type === 'number' ? Number(e.target.value) : e.target.value)}
            />
          </label>
        ))}
      </div>

      <h4 className={styles.sectionTitle}>Resource request</h4>
      <div className={styles.grid}>
        <label className={styles.field}>
          <span><Tip coreApi={coreApi} tab="setup" tipKey="default_partition" anchor="setup">Partition</Tip></span>
          {form.partitions && form.partitions.length > 0 ? (
            <select value={form.default_partition ?? ''} onChange={e => updateField('default_partition', e.target.value)}>
              {form.partitions.map(p => (
                <option key={p.name} value={p.name}>
                  {p.name}{p.gpusPerNode > 0 ? ` (${p.gpusPerNode} GPUs/node)` : ''}
                </option>
              ))}
            </select>
          ) : (
            <input
              type="text"
              value={form.default_partition ?? ''}
              onChange={e => updateField('default_partition', e.target.value)}
              placeholder={form.slurmError ? slurmMessage : ''}
            />
          )}
        </label>
        {RESOURCE_FIELDS.map(field => (
          <label key={field.key} className={styles.field}>
            <span><Tip coreApi={coreApi} tab="setup" tipKey={field.key} anchor="setup">{field.label}</Tip></span>
            <input
              type={field.type}
              value={form[field.key] ?? ''}
              onChange={e => updateField(field.key, field.type === 'number' ? Number(e.target.value) : e.target.value)}
            />
          </label>
        ))}
      </div>

      <div className={styles.checkboxes}>
        {CHECKBOXES.map(cb => (
          <label key={cb.key} className={styles.checkboxField}>
            <input
              type="checkbox"
              checked={!!form[cb.key]}
              onChange={e => updateField(cb.key, e.target.checked)}
            />
            <span><Tip coreApi={coreApi} tab="setup" tipKey={cb.key} anchor="setup">{cb.label}</Tip></span>
          </label>
        ))}
      </div>

      <h4 className={styles.sectionTitle}>From your core account</h4>
      <div className={styles.grid}>
        <label className={styles.field}>
          <span><Tip coreApi={coreApi} tab="setup" tipKey="account" anchor="setup">Account</Tip></span>
          <input type="text" value={form.account ?? ''} disabled />
        </label>
        <label className={styles.field}>
          <span><Tip coreApi={coreApi} tab="setup" tipKey="email" anchor="setup">Email</Tip></span>
          <input type="text" value={form.email ?? ''} disabled placeholder="Not available yet" />
        </label>
        <label className={styles.field}>
          <span><Tip coreApi={coreApi} tab="setup" tipKey="workspace_dir" anchor="setup">Workspace directory</Tip></span>
          <input
            type="text"
            value={workspace.active ? workspace.path : ''}
            disabled
            placeholder={workspace.active ? '' : 'Not available'}
          />
        </label>
      </div>

      {form.modelParams && (
        <>
          <h4 className={styles.sectionTitle}>For the whole site</h4>
          {form.modelParams.canEdit ? (
            <>
              <label className={styles.field}>
                <span><Tip coreApi={coreApi} tab="setup" tipKey="model_params" anchor="site">AlphaFold 3 model parameters folder</Tip></span>
                <input
                  type="text"
                  value={folderDraft !== null ? folderDraft : (form.modelParams.value || '')}
                  placeholder={form.modelParams.serverValue || '/full/path/to/the/folder'}
                  disabled={readOnly}
                  onChange={e => { setFolderDraft(e.target.value); setFolderMessage({ text: '', ok: false }); }}
                  onKeyDown={e => {
                    if (e.key === 'Enter') { e.preventDefault(); saveFolder(folderDraft !== null ? folderDraft : (form.modelParams.value || '')); }
                  }}
                />
              </label>
              <p className={styles.hint}>
                Used by every AlphaFold 3 job, for everyone. It must be a full path that every user can read. Leave it empty to
                remove it: AlphaFold 3 jobs are then refused.
                {form.modelParams.source === 'server' && ' Nothing is saved here, so the folder set on the server is used.'}
              </p>
              {!form.modelParams.set && <p className={styles.fieldError}>No folder is set: AlphaFold 3 jobs are refused until one is saved here.</p>}
              {form.modelParams.problem && <p className={styles.fieldError}>{form.modelParams.problem}</p>}
              {folderMessage.text && <p className={folderMessage.ok ? styles.success : styles.fieldError}>{folderMessage.text}</p>}
              <button
                type="button"
                className={styles.saveButton}
                disabled={folderSaving || readOnly || folderDraft === null}
                onClick={() => saveFolder(folderDraft)}
              >
                {folderSaving ? 'Saving...' : 'Save folder'}
              </button>
            </>
          ) : (
            <p className={form.modelParams.set && !form.modelParams.problem ? styles.hint : styles.fieldError}>
              {form.modelParams.problem
                ? form.modelParams.problem
                : form.modelParams.set
                ? 'The AlphaFold 3 model parameters folder is set.'
                : 'The AlphaFold 3 model parameters folder is not set in Setup; ask an administrator. AlphaFold 3 jobs are refused until it is.'}
            </p>
          )}
          {SITE_FOLDERS.map(folder => form[folder.name] && (
            <SiteFolder
              key={folder.name}
              coreApi={coreApi}
              readOnly={readOnly}
              folder={folder}
              saved={form[folder.name]}
              onSaved={folderSaved}
            />
          ))}
        </>
      )}

      {error && <p className={styles.fieldError}>{error}</p>}
      {saved && <p className={styles.success}>Settings saved.</p>}

      {readOnly && <p className={styles.hint}>You can only read this page: saving needs write access.</p>}
      <button type="submit" className={styles.saveButton} disabled={saving || readOnly}>
        {saving ? 'Saving...' : 'Save settings'}
      </button>

      {/* Opens and closes like the script block on the Run tab. */}
      <details open={scriptOpen}>
        <summary
          className={`${styles.sectionTitle} ${styles.sectionToggle}`}
          onClick={e => { e.preventDefault(); setScriptOpen(!scriptOpen); }}
        >
          sbatch script preview
        </summary>
        <p className={styles.hint}>
          Generated from these settings using a placeholder job (single protein sequence, AlphaFold3) -
          actual jobs created in the Run tab will differ based on what you enter there. It cannot be edited.
          {' '}<Help coreApi={coreApi} page="setup" anchor="setup" label="sbatch script preview" />
        </p>
        <textarea
          className={styles.scriptEditor}
          value={form.sbatchPreview ?? ''}
          readOnly
          spellCheck={false}
        />
      </details>
    </form>
  );
}

export default SetupTab;
