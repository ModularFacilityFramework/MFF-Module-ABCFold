// Setup tab - sbatch/cluster and ABCFold defaults, one row per user
// (GET/PUT /abcfold/settings). Only ever touches core through the coreApi
// prop - see docs/coreApi.md for the contract.
import React, { useEffect, useState } from 'react';
import styles from '../styles/SetupTab.module.css';

const FIELDS = [
  { key: 'slurm_partition', label: 'Partition', type: 'text' },
  { key: 'slurm_account', label: 'Account', type: 'text' },
  { key: 'slurm_nodes', label: 'Nodes', type: 'number' },
  { key: 'slurm_ntasks', label: 'Tasks', type: 'number' },
  { key: 'slurm_cpus_per_task', label: 'CPUs per task', type: 'number' },
  { key: 'slurm_gres', label: 'GRES (e.g. gpu:1)', type: 'text' },
  { key: 'slurm_mem', label: 'Memory (e.g. 64G)', type: 'text' },
  { key: 'slurm_time', label: 'Wall time (HH:MM:SS)', type: 'text' },
  { key: 'slurm_mail_user', label: 'Mail user (optional)', type: 'text' },
  { key: 'slurm_mail_type', label: 'Mail type (optional, e.g. END,FAIL)', type: 'text' },
  { key: 'micromamba_env', label: 'micromamba environment', type: 'text' },
  { key: 'output_base_dir', label: 'Output base directory', type: 'text' }
];

const CHECKBOXES = [
  { key: 'default_mmseqs2', label: 'Use MMseqs2 by default' },
  { key: 'default_templates', label: 'Use templates by default' },
  { key: 'default_no_visuals', label: 'Skip visualizations by default' }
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
  if (!form) return <div className={styles.error}>{error || 'Failed to load settings'}</div>;

  return (
    <form className={styles.form} onSubmit={handleSubmit}>
      <div className={styles.grid}>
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

      {error && <p className={styles.error}>{error}</p>}
      {saved && <p className={styles.success}>Settings saved.</p>}

      <button type="submit" className={styles.saveButton} disabled={saving}>
        {saving ? 'Saving...' : 'Save settings'}
      </button>
    </form>
  );
}

export default SetupTab;
