// Setup tab - sbatch/cluster and ABCFold defaults, one row per user
// (GET/PUT /abcfold/settings). Only ever touches core through the coreApi
// prop - see docs/MFF-Core_module-core-api.md for the contract.
import React, { useEffect, useState } from 'react';
import styles from '../styles/SetupTab.module.css';

const FIELDS = [
  { key: 'env_name', label: 'Environment name', type: 'text' },
  { key: 'slurm_mail_type', label: 'Mail type (optional, e.g. END,FAIL)', type: 'text' }
];

const CHECKBOXES = [
  { key: 'default_mmseqs2', label: 'Use MMseqs2 by default' },
  { key: 'default_templates', label: 'Use templates by default' },
  { key: 'default_no_visuals', label: 'Skip visualizations by default' }
];

// Read-only - these come from coreApi/the Slurm module, never typed here.
// { label, resourceProfileKey } - value pulled from form.resourceProfile
// (null until a Slurm module exists), shown greyed-out either way.
const CLUSTER_FIELDS = [
  { key: 'partition', label: 'Partition' },
  { key: 'gres', label: 'GRES (GPU)' },
  { key: 'cpusPerTask', label: 'CPUs per task' },
  { key: 'mem', label: 'Memory' },
  { key: 'time', label: 'Wall time' }
];

function SetupTab({ coreApi }) {
  const { api } = coreApi;
  const [form, setForm] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    api.get('/abcfold/settings')
      .then(res => setForm(res.data))
      .catch(err => setError(err.message))
      .finally(() => setLoading(false));
  }, [api]);

  // Live preview: regenerate the sbatch preview shortly after any editable
  // field changes, without waiting for Save - POST /settings/preview builds
  // the same response GET/PUT do, but never touches the database. Only
  // sbatchPreview gets pulled from the response; nothing else in `form`
  // (read-only fields like account/workspace/partitions can't change from
  // typing anyway) gets overwritten, so this can't clobber an in-progress edit.
  useEffect(() => {
    if (!form) return undefined;
    const timer = setTimeout(() => {
      api.post('/abcfold/settings/preview', form)
        .then(res => setForm(f => (f ? { ...f, sbatchPreview: res.data.sbatchPreview } : f)))
        .catch(() => {});
    }, 400);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, form?.env_manager, form?.env_name, form?.slurm_mail_type, form?.default_mmseqs2, form?.default_templates, form?.default_no_visuals]);

  function updateField(key, value) {
    setForm(f => ({ ...f, [key]: value }));
    setSaved(false);
  }

  function handleSubmit(e) {
    e.preventDefault();
    setSaving(true);
    setError('');
    api.put('/abcfold/settings', form)
      .then(res => {
        setForm(res.data);
        setSaved(true);
      })
      .catch(err => setError(err.response?.data?.message || err.message))
      .finally(() => setSaving(false));
  }

  if (loading) return <div className={styles.loading}>Loading...</div>;
  if (!form) return <div className={styles.errorBanner}>{error || 'Failed to load settings'}</div>;

  const workspace = form.workspace || { active: false, path: null, reason: null };
  // 'no_slurm_access': this specific user isn't registered as a Slurm user
  // at all (checked against sacctmgr on the Slurm module's side) - a
  // per-user permission fact, not the same thing as the module being down.
  // 'unreachable': anything else (not installed, network error, timeout).
  // slurmShort is a short label for the individual field placeholders
  // (small inputs, no room for detail); slurmMessage is the full version,
  // shown once in a banner - a vague "not reachable" with no detail is
  // useless for diagnosing which of "not installed", "core can't reach
  // it", or "some other error" is actually happening, so whoever's
  // looking at this screen shouldn't have to go dig the real value out
  // of a network tab or an API response no one's looking at.
  const slurmShort = form.slurmError === 'no_slurm_access' ? 'No Slurm access' : 'Slurm module not reachable';
  const slurmMessage = form.slurmError === 'no_slurm_access'
    ? "You don't have Slurm access - ask an administrator to register your account with Slurm."
    : 'The Slurm module is not reachable right now.';
  const slurmDetail = (form.slurmErrorStatus || form.slurmErrorMessage)
    ? `status: ${form.slurmErrorStatus ?? 'none'}, error: ${form.slurmErrorMessage || 'none'}`
    : null;

  return (
    <form className={styles.form} onSubmit={handleSubmit}>
      <p className={styles.submissionNote}>
        Cluster resources (partition, GPU, CPUs, memory, wall time) below are admin-configured policy,
        pulled automatically from the Slurm module for a 1-GPU job as a preview (choose a different GPU
        count in the Run tab for an actual job). If the fields below are blank, either no policy has
        been set up yet for that GPU count, or the Slurm module couldn&apos;t be reached (see below if
        so) — generated sbatch scripts will show clearly-marked placeholders instead of failing silently.
        Account, email, and each job&apos;s output directory are also pulled automatically, from your
        core account and core-provisioned workspace.
      </p>

      {form.slurmError && (
        <p className={styles.errorBanner}>
          {slurmMessage}
          {slurmDetail && <><br /><code>{slurmDetail}</code></>}
        </p>
      )}

      {!workspace.active && (
        <p className={styles.errorBanner}>
          Your workspace storage isn&apos;t available ({workspace.reason || 'unknown reason'}) — you
          can&apos;t create or submit ABCFold jobs until this is resolved. Contact an administrator.
        </p>
      )}

      <h4 className={styles.sectionTitle}>Environment</h4>
      <div className={styles.grid}>
        <label className={styles.field}>
          <span>Environment manager</span>
          <select value={form.env_manager} onChange={e => updateField('env_manager', e.target.value)}>
            <option value="micromamba">micromamba</option>
            <option value="conda">conda</option>
          </select>
        </label>
        {FIELDS.map(field => (
          <label key={field.key} className={styles.field}>
            <span>{field.label}</span>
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
            <span>{cb.label}</span>
          </label>
        ))}
      </div>

      <h4 className={styles.sectionTitle}>From your core account</h4>
      <div className={styles.grid}>
        <label className={styles.field}>
          <span>Account</span>
          <input type="text" value={form.account ?? ''} disabled />
        </label>
        <label className={styles.field}>
          <span>Email</span>
          <input type="text" value={form.email ?? ''} disabled placeholder="Not available yet" />
        </label>
        <label className={styles.field}>
          <span>Workspace directory</span>
          <input
            type="text"
            value={workspace.active ? workspace.path : ''}
            disabled
            placeholder={workspace.active ? '' : 'Not available'}
          />
        </label>
      </div>

      <h4 className={styles.sectionTitle}>From the Slurm module</h4>
      <div className={styles.grid}>
        {CLUSTER_FIELDS.map(field => (
          <label key={field.key} className={styles.field}>
            <span>{field.label}</span>
            <input
              type="text"
              value={(form.resourceProfile && form.resourceProfile[field.key]) ?? ''}
              disabled
              placeholder={form.slurmError ? slurmShort : 'No policy configured for 1 GPU'}
            />
          </label>
        ))}
      </div>

      <h4 className={styles.sectionTitle}>Available Slurm partitions</h4>
      {form.partitions && form.partitions.length > 0 ? (
        <div className={styles.tableWrapper}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th>Partition</th>
                <th>Nodes</th>
                <th>GPUs/node</th>
                <th>GPU memory</th>
              </tr>
            </thead>
            <tbody>
              {form.partitions.map(p => (
                <tr key={p.name}>
                  <td>{p.name}</td>
                  <td>{p.nodes}</td>
                  <td>{p.gpusPerNode}</td>
                  <td>{p.gpuMemoryGB} GB</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className={styles.empty}>{form.slurmError ? slurmMessage : 'No GPU partitions configured on this cluster.'}</p>
      )}

      {error && <p className={styles.fieldError}>{error}</p>}
      {saved && <p className={styles.success}>Settings saved.</p>}

      <button type="submit" className={styles.saveButton} disabled={saving}>
        {saving ? 'Saving...' : 'Save settings'}
      </button>

      <h4 className={styles.sectionTitle}>sbatch script preview</h4>
      <p className={styles.hint}>
        Generated from these settings using a placeholder job (single protein sequence, AlphaFold3) -
        actual jobs created in the Run tab will differ based on what you enter there.
      </p>
      <pre className={styles.pre}>{form.sbatchPreview}</pre>
    </form>
  );
}

export default SetupTab;
