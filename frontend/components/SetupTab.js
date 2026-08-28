// Setup tab - sbatch/cluster and ABCFold defaults, one row per user
// (GET/PUT /abcfold/settings). Only ever touches core through the coreApi
// prop - see docs/MFF-Module_ABCFold_coreApi.md for the contract.
import React, { useEffect, useState } from 'react';
import styles from '../styles/SetupTab.module.css';

const FIELDS = [
  { key: 'micromamba_env', label: 'micromamba environment', type: 'text' },
  { key: 'output_base_dir', label: 'Output base directory', type: 'text' },
  { key: 'slurm_mail_type', label: 'Mail type (optional, e.g. END,FAIL)', type: 'text' }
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
  if (!form) return <div className={styles.errorBanner}>{error || 'Failed to load settings'}</div>;

  return (
    <form className={styles.form} onSubmit={handleSubmit}>
      <p className={styles.submissionNote}>
        Cluster resources (partition, GPU, CPUs, memory, wall time) and your Slurm account and
        notification email aren&apos;t configured here — they&apos;re pulled automatically from the Slurm
        module and your core account when a job draft is created. Both are currently unavailable
        (the Slurm module isn&apos;t installed, and core doesn&apos;t expose account email yet), so generated
        sbatch scripts will show clearly-marked placeholders for those values until they are.
      </p>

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

      {error && <p className={styles.fieldError}>{error}</p>}
      {saved && <p className={styles.success}>Settings saved.</p>}

      <button type="submit" className={styles.saveButton} disabled={saving}>
        {saving ? 'Saving...' : 'Save settings'}
      </button>
    </form>
  );
}

export default SetupTab;
