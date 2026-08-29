// Run tab - collects one or more protein sequences and zero or more ligand
// SMILES/CCD entries, plus model selection, and creates a job draft
// (POST /abcfold/jobs). No submission to Slurm happens here - that's a
// separate step in the Results tab, once a draft exists.
import React, { useEffect, useState } from 'react';
import styles from '../styles/RunTab.module.css';

const MODEL_LABELS = {
  alphafold3: 'AlphaFold3',
  boltz: 'Boltz',
  chai1: 'Chai-1',
  openfold3: 'OpenFold3',
  protenix: 'Protenix',
  rosettafold3: 'RoseTTAFold3'
};

let nextEntryKey = 1;
function newProteinEntry() {
  return { key: nextEntryKey++, type: 'protein', id: '', sequence: '' };
}
function newLigandEntry() {
  return { key: nextEntryKey++, type: 'ligand', id: '', smiles: '', ccd: '' };
}

function RunTab({ coreApi, onJobCreated }) {
  const { api } = coreApi;
  const [jobName, setJobName] = useState('');
  const [entries, setEntries] = useState([newProteinEntry()]);
  const [modelSeeds, setModelSeeds] = useState('1');
  const [models, setModels] = useState({ alphafold3: true });
  const [mmseqs2, setMmseqs2] = useState(true);
  const [templates, setTemplates] = useState(false);
  const [customTemplatePath, setCustomTemplatePath] = useState('');
  const [ligandSmilesAffinity, setLigandSmilesAffinity] = useState('');
  const [ligandCcdAffinity, setLigandCcdAffinity] = useState('');
  const [ligandChainAffinity, setLigandChainAffinity] = useState('');
  const [modelParamsPath, setModelParamsPath] = useState('');
  const [override, setOverride] = useState(false);
  const [noVisuals, setNoVisuals] = useState(false);
  const [outputDirOverride, setOutputDirOverride] = useState('');
  const [gpuCount, setGpuCount] = useState(1);
  const [settingsWarning, setSettingsWarning] = useState('');
  const [workspaceActive, setWorkspaceActive] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    api.get('/abcfold/settings').then(res => {
      const s = res.data;
      setMmseqs2(!!s.default_mmseqs2);
      setTemplates(!!s.default_templates);
      setNoVisuals(!!s.default_no_visuals);
      if (s.workspace && !s.workspace.active) {
        setWorkspaceActive(false);
        setSettingsWarning('Your workspace storage isn’t available, so ABCFold jobs can’t be created — check the Setup tab.');
      }
    }).catch(() => {});
  }, [api]);

  function updateEntry(key, field, value) {
    setEntries(list => list.map(e => (e.key === key ? { ...e, [field]: value } : e)));
  }
  function removeEntry(key) {
    setEntries(list => list.filter(e => e.key !== key));
  }
  function toggleModel(model) {
    setModels(m => ({ ...m, [model]: !m[model] }));
  }

  function validate() {
    if (!jobName.trim()) return 'Job name is required';
    if (entries.length === 0) return 'At least one sequence entry is required';
    for (const e of entries) {
      if (!e.id.trim()) return 'Every entry needs an id';
      if (e.type === 'protein' && !e.sequence.trim()) return `Entry ${e.id} needs a protein sequence`;
      if (e.type === 'ligand' && !e.smiles.trim() && !e.ccd.trim()) return `Entry ${e.id} needs a SMILES string or CCD code`;
    }
    if (Object.values(models).every(v => !v)) return 'At least one model must be selected';
    return '';
  }

  function handleSubmit(e) {
    e.preventDefault();
    const validationError = validate();
    if (validationError) {
      setError(validationError);
      return;
    }
    setError('');
    setSubmitting(true);

    const payload = {
      name: jobName,
      sequences: entries.map(e => (e.type === 'protein'
        ? { type: 'protein', id: e.id, sequence: e.sequence }
        : { type: 'ligand', id: e.id, smiles: e.smiles || undefined, ccd: e.ccd || undefined })),
      modelSeeds: modelSeeds.split(',').map(s => parseInt(s.trim(), 10)).filter(n => !Number.isNaN(n)),
      models: Object.keys(models).filter(k => models[k]),
      mmseqs2,
      templates,
      customTemplatePath: customTemplatePath || undefined,
      ligandSmiles: ligandSmilesAffinity || undefined,
      ligandCcd: ligandCcdAffinity || undefined,
      ligandChain: ligandChainAffinity || undefined,
      modelParamsPath: modelParamsPath || undefined,
      override,
      noVisuals,
      outputDirOverride: outputDirOverride || undefined,
      gpuCount
    };

    api.post('/abcfold/jobs', payload)
      .then(() => onJobCreated())
      .catch(err => setError(err.response?.data?.error || err.message))
      .finally(() => setSubmitting(false));
  }

  return (
    <form className={styles.form} onSubmit={handleSubmit}>
      {settingsWarning && <p className={styles.warning}>{settingsWarning}</p>}
      <p className={styles.hint}>
        Partition, GPU model, CPUs, memory, and wall time aren&apos;t picked directly — an administrator
        sets a resource policy per GPU count on the Slurm module&apos;s side, so choosing a GPU count below
        resolves the rest automatically. If the Slurm module isn&apos;t reachable right now, the generated
        sbatch script will contain clearly-marked placeholders instead. Your account and notification
        email are also pulled automatically, from your core account.
      </p>

      <label className={styles.field}>
        <span>Job name</span>
        <input type="text" value={jobName} onChange={e => setJobName(e.target.value)} />
      </label>

      <label className={styles.field}>
        <span>GPU count</span>
        <input
          type="number"
          min="1"
          value={gpuCount}
          onChange={e => setGpuCount(Math.max(1, parseInt(e.target.value, 10) || 1))}
        />
      </label>

      <h4 className={styles.sectionTitle}>Sequences</h4>
      {entries.map(entry => (
        <div key={entry.key} className={styles.entryRow}>
          <select value={entry.type} onChange={e => setEntries(list => list.map(x => (x.key === entry.key
            ? (e.target.value === 'protein' ? { ...newProteinEntry(), key: entry.key, id: entry.id } : { ...newLigandEntry(), key: entry.key, id: entry.id })
            : x)))}
          >
            <option value="protein">Protein</option>
            <option value="ligand">Ligand</option>
          </select>
          <input
            className={styles.idInput}
            type="text"
            placeholder="id (e.g. A)"
            value={entry.id}
            onChange={e => updateEntry(entry.key, 'id', e.target.value)}
          />
          {entry.type === 'protein' ? (
            <textarea
              className={styles.sequenceInput}
              placeholder="Protein sequence"
              value={entry.sequence}
              onChange={e => updateEntry(entry.key, 'sequence', e.target.value)}
            />
          ) : (
            <div className={styles.ligandInputs}>
              <input
                type="text"
                placeholder="SMILES string"
                value={entry.smiles}
                onChange={e => updateEntry(entry.key, 'smiles', e.target.value)}
              />
              <input
                type="text"
                placeholder="or CCD code"
                value={entry.ccd}
                onChange={e => updateEntry(entry.key, 'ccd', e.target.value)}
              />
            </div>
          )}
          <button type="button" className={styles.removeButton} onClick={() => removeEntry(entry.key)}>Remove</button>
        </div>
      ))}
      <div className={styles.addButtons}>
        <button type="button" className={styles.addButton} onClick={() => setEntries(list => [...list, newProteinEntry()])}>+ Protein</button>
        <button type="button" className={styles.addButton} onClick={() => setEntries(list => [...list, newLigandEntry()])}>+ Ligand</button>
      </div>

      <label className={styles.field}>
        <span>Model seeds (comma-separated)</span>
        <input type="text" value={modelSeeds} onChange={e => setModelSeeds(e.target.value)} />
      </label>

      <h4 className={styles.sectionTitle}>Models (at least one required)</h4>
      <div className={styles.checkboxRow}>
        {Object.entries(MODEL_LABELS).map(([key, label]) => (
          <label key={key} className={styles.checkboxField}>
            <input type="checkbox" checked={!!models[key]} onChange={() => toggleModel(key)} />
            <span>{label}</span>
          </label>
        ))}
      </div>

      <h4 className={styles.sectionTitle}>MSA &amp; templates</h4>
      <div className={styles.checkboxRow}>
        <label className={styles.checkboxField}>
          <input type="checkbox" checked={mmseqs2} onChange={e => setMmseqs2(e.target.checked)} />
          <span>Use MMseqs2</span>
        </label>
        <label className={styles.checkboxField}>
          <input type="checkbox" checked={templates} onChange={e => setTemplates(e.target.checked)} />
          <span>Use templates</span>
        </label>
      </div>
      <label className={styles.field}>
        <span>Custom template path (optional)</span>
        <input type="text" value={customTemplatePath} onChange={e => setCustomTemplatePath(e.target.value)} />
      </label>

      <h4 className={styles.sectionTitle}>Ligand affinity scoring (Boltz-2, optional)</h4>
      <p className={styles.hint}>
        This is separate from the structure-prediction ligands entered above — it enables Boltz-2 affinity
        scoring for one specific ligand via the abcfold CLI&apos;s --ligand_smiles/--ligand_ccd/--ligand_chain flags.
      </p>
      <div className={styles.affinityRow}>
        <input type="text" placeholder="SMILES" value={ligandSmilesAffinity} onChange={e => setLigandSmilesAffinity(e.target.value)} />
        <input type="text" placeholder="or CCD code" value={ligandCcdAffinity} onChange={e => setLigandCcdAffinity(e.target.value)} />
        <input type="text" placeholder="Chain (optional)" value={ligandChainAffinity} onChange={e => setLigandChainAffinity(e.target.value)} />
      </div>

      <h4 className={styles.sectionTitle}>Advanced</h4>
      <label className={styles.field}>
        <span>Model params path (optional)</span>
        <input type="text" value={modelParamsPath} onChange={e => setModelParamsPath(e.target.value)} />
      </label>
      <div className={styles.checkboxRow}>
        <label className={styles.checkboxField}>
          <input type="checkbox" checked={override} onChange={e => setOverride(e.target.checked)} />
          <span>Override existing output</span>
        </label>
        <label className={styles.checkboxField}>
          <input type="checkbox" checked={noVisuals} onChange={e => setNoVisuals(e.target.checked)} />
          <span>Skip visualizations</span>
        </label>
      </div>
      <label className={styles.field}>
        <span>Output directory override (optional)</span>
        <input type="text" value={outputDirOverride} onChange={e => setOutputDirOverride(e.target.value)} />
      </label>

      {error && <p className={styles.fieldError}>{error}</p>}

      <button type="submit" className={styles.submitButton} disabled={submitting || !workspaceActive}>
        {submitting ? 'Creating...' : 'Create draft job'}
      </button>
    </form>
  );
}

export default RunTab;
