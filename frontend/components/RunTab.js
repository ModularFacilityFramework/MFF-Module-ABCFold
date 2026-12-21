// Run tab - collects one or more protein sequences and zero or more ligand
// SMILES/CCD entries, plus model selection, and runs the job: POST /abcfold/jobs
// creates AND submits to Slurm in one request, no separate draft/submit steps.
// The server builds the job script from these fields; the box below only shows
// it.
import React, { useEffect, useRef, useState } from 'react';
import styles from '../styles/RunTab.module.css';
import { MAX_COPIES, COPIES_MESSAGE, copiesNumber } from '../copies';
import { MODEL_LABELS } from '../models';

let nextEntryKey = 1;
// How an entry is called on screen: the name the user gave it, else its place.
// The chain ids AlphaFold 3 sees are made by the server (A, B, C ...).
function entryName(entry, index) {
  return (entry.id || '').trim() || `${entry.type === 'ligand' ? 'ligand' : 'protein'} ${index + 1}`;
}

function newProteinEntry() {
  return { key: nextEntryKey++, type: 'protein', id: '', sequence: '' };
}
function newLigandEntry() {
  return { key: nextEntryKey++, type: 'ligand', id: '', smiles: '', ccd: '' };
}

// Everything typed into this form is kept as a saved draft (core's usePageState):
// leaving the tab, reloading the browser or logging out must not cost anyone a
// half-filled form. Starts as a fresh form, and goes back to one once the job
// has been created. The sbatch script / input JSON previews are saved too
// (separately), because a hand-edited script cannot be regenerated.
function freshDraft() {
  return {
    jobName: '',
    entries: [newProteinEntry()],
    modelSeeds: '1',
    models: { alphafold3: true, boltz: true, chai1: true, openfold3: true, protenix: true },
    mmseqs2: true,
    templates: false,
    customTemplatePath: '',
    ligandSmilesAffinity: '',
    ligandCcdAffinity: '',
    ligandChainAffinity: '',
    override: true,
    noVisuals: false,
    noServer: true,
    gpuCount: 1,
    // Homo-oligomer: copies of the first protein, kept as typed (text) so a
    // wrong value stays visible until it is corrected.
    copies: '1'
  };
}

// The generated sbatch script and the input JSON it refers to.
const SCRIPT_FIELDS = ['scriptPreview', 'inputJsonFilename', 'inputJsonPreview'];
function pickFields(source, names) {
  const out = {};
  names.forEach(n => { out[n] = source[n] !== undefined ? source[n] : ''; });
  return out;
}

// A saved draft is only trusted if it still has the shape this form needs;
// anything else (an older version of the form, a damaged value) starts fresh.
function usableDraft(draft) {
  return draft && typeof draft === 'object' && Array.isArray(draft.entries) && draft.entries.length > 0
    && draft.models && typeof draft.models === 'object' && typeof draft.jobName === 'string';
}

function RunTab({ coreApi, selection, onJobCreated, onPrefillApplied, onEditingGone, prefill, prefillStatus, editingJobId, readOnly }) {
  const { HelpIcon, HelpTip, ProjectTask } = coreApi.ui;
  const { api } = coreApi;
  // The form fields are one saved draft. The generated script and input JSON
  // are saved separately: each saved value has a size limit, and a long
  // sequence list must not push the form itself over it.
  const [savedDraft, setDraft] = coreApi.usePageState('abcfold.run.draft', null, v => v === null || usableDraft(v));
  const [savedScript, setScript] = coreApi.usePageState('abcfold.run.script', null, v => v === null || typeof v === 'object');
  // The script block starts closed; whether it is open is remembered.
  const [scriptOpen, setScriptOpen] = coreApi.usePageState('abcfold.run.scriptOpen', false, v => typeof v === 'boolean');
  // One fresh form per mount (new entry keys must not change on every render).
  const freshRef = useRef(null);
  if (freshRef.current === null) freshRef.current = freshDraft();
  const baseOf = current => (usableDraft(current) ? { ...freshRef.current, ...current } : freshRef.current);
  const draft = {
    ...baseOf(savedDraft),
    ...pickFields({}, SCRIPT_FIELDS),
    ...(savedScript && typeof savedScript === 'object' ? savedScript : {})
  };
  // Whether the draft came from an earlier visit is settled on the first render only.
  const restoredRef = useRef(null);
  if (restoredRef.current === null) restoredRef.current = savedDraft !== null;
  const restoredDraft = restoredRef.current && usableDraft(savedDraft);
  // Entry keys must stay unique after a restore.
  draft.entries.forEach(e => { if (e.key >= nextEntryKey) nextEntryKey = e.key + 1; });
  // [value, setter] for one field of the draft; the setter takes a value or
  // an updater function exactly like useState's.
  const field = name => [
    draft[name],
    value => {
      if (SCRIPT_FIELDS.includes(name)) {
        setScript(current => {
          const base = { ...pickFields(freshRef.current, SCRIPT_FIELDS), ...(current || {}) };
          return { ...base, [name]: typeof value === 'function' ? value(base[name]) : value };
        });
      } else {
        setDraft(current => {
          const base = baseOf(current);
          return { ...base, [name]: typeof value === 'function' ? value(base[name]) : value };
        });
      }
    }
  ];
  const [jobName, setJobName] = field('jobName');
  const [entries, setEntries] = field('entries');
  const [modelSeeds, setModelSeeds] = field('modelSeeds');
  const [models, setModels] = field('models');
  const [mmseqs2, setMmseqs2] = field('mmseqs2');
  const [templates, setTemplates] = field('templates');
  const [customTemplatePath, setCustomTemplatePath] = field('customTemplatePath');
  const [ligandSmilesAffinity, setLigandSmilesAffinity] = field('ligandSmilesAffinity');
  const [ligandCcdAffinity, setLigandCcdAffinity] = field('ligandCcdAffinity');
  const [ligandChainAffinity, setLigandChainAffinity] = field('ligandChainAffinity');
  const [override, setOverride] = field('override');
  const [noVisuals, setNoVisuals] = field('noVisuals');
  const [noServer, setNoServer] = field('noServer');
  const [gpuCount, setGpuCount] = field('gpuCount');
  const [copies, setCopies] = field('copies');
  // The count the Homo-oligomer button goes back to after it was switched off.
  const lastCopiesRef = useRef(2);
  const copiesValue = copiesNumber(copies);
  if (copiesValue > 1) lastCopiesRef.current = copiesValue;
  // The job runs in the project whose tab is selected. selection.canCreate is
  // false for the Project template, an archived or read-only project, and a
  // person with no project; the server checks all of that again.
  const projectId = (selection && selection.projectId) || null;
  // The job being resubmitted, to say when that moves it to another project.
  const [editingJob, setEditingJob] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [scriptPreview, setScriptPreview] = field('scriptPreview');
  // The input file's name, as the previewed script refers to it ("Download
  // files" saves both).
  const [inputJsonFilename, setInputJsonFilename] = field('inputJsonFilename');
  // The actual AF3 input JSON text (not just its filename) - only needed
  // for the "Download files" button below, so a user can take the exact
  // submit.sh + input JSON this tab would submit and run/debug it by hand
  // outside this module entirely.
  const [inputJsonPreview, setInputJsonPreview] = field('inputJsonPreview');
  // Mirrors prefillStatus into local state so it can be dismissed (the
  // 'found' case) without the parent needing to track that too - null
  // means no restore was attempted (an ordinary fresh Run tab), 'found'
  // means fields below were just populated from a real job.json, 'not_found'
  // means a Resubmit/Clone was requested but this job predates saved
  // parameters (see ABCFoldTab.js's onEditJob/onCloneJob).
  const [restoreBanner, setRestoreBanner] = useState(null);

  useEffect(() => {
    api.get('/abcfold/settings').then(res => {
      const s = res.data;
      // The Setup defaults only start a NEW form; a restored draft keeps
      // whatever the user had chosen in it.
      if (!restoredDraft) {
        setMmseqs2(!!s.default_mmseqs2);
        setTemplates(!!s.default_templates);
      }
    }).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api]);

  // prefill: a job's own job.json (see abcfoldRoutes.js's JOB_PARAMS_FILENAME),
  // handed down by ABCFoldTab.js after ResultsTab.js's Resubmit or Clone
  // action loads it - restores every field below to that job's own values,
  // ready to edit before running again. Only runs when prefillStatus is
  // 'found' - 'not_found' (the job predates saved parameters) deliberately
  // leaves every field untouched (there's nothing to restore) and just
  // raises restoreBanner instead; null (an ordinary fresh Run tab, no
  // restore attempted at all) does nothing here. Keyed on prefillStatus/
  // prefill's own identity (a fresh pair every time Resubmit/Clone fires,
  // see ResultsTab.js/ABCFoldTab.js), not on any one field of it, so it
  // only re-applies when a genuinely new prefill request comes in - not on
  // every keystroke afterwards, which would stomp whatever's being typed.
  useEffect(() => {
    if (prefillStatus === 'not_found') {
      setRestoreBanner('not_found');
      if (onPrefillApplied) onPrefillApplied();
      return;
    }
    if (prefillStatus !== 'found' || !prefill) return;
    setJobName(prefill.name || '');
    const restoredEntries = (prefill.sequences || []).map(s => (s.type === 'protein'
      ? { key: nextEntryKey++, type: 'protein', id: s.id || '', sequence: s.sequence || '', copies: String(copiesNumber(s.copies) || 1) }
      : { key: nextEntryKey++, type: 'ligand', id: s.id || '', smiles: s.smiles || '', ccd: s.ccd || '' }));
    setEntries(restoredEntries.length > 0 ? restoredEntries : [newProteinEntry()]);
    setModelSeeds((prefill.modelSeeds && prefill.modelSeeds.length > 0 ? prefill.modelSeeds : [1]).join(','));
    const restoredModels = prefill.models || [];
    setModels(Object.keys(MODEL_LABELS).reduce((acc, key) => ({ ...acc, [key]: restoredModels.includes(key) }), {}));
    setMmseqs2(prefill.msaMethod ? prefill.msaMethod === 'mmseqs2' : !!prefill.mmseqs2);
    setTemplates(!!prefill.templates);
    setCustomTemplatePath(prefill.customTemplatePath || '');
    setLigandSmilesAffinity(prefill.ligandSmiles || '');
    setLigandCcdAffinity(prefill.ligandCcd || '');
    setLigandChainAffinity(prefill.ligandChain || '');
    setOverride(prefill.override !== undefined ? !!prefill.override : true);
    setNoVisuals(prefill.noVisuals !== undefined ? !!prefill.noVisuals : false);
    setNoServer(prefill.noServer !== undefined ? !!prefill.noServer : true);
    setGpuCount(prefill.gpuCount || 1);
    // the first protein's number may have been sent on the job or on the entry
    const restoredFirst = restoredEntries.find(e => e.type === 'protein');
    setCopies(String(copiesNumber(prefill.copies) > 1 ? copiesNumber(prefill.copies) : copiesNumber(restoredFirst && restoredFirst.copies) || 1));
    setRestoreBanner('found');
    // Used once: the form is a saved draft from here on, so leaving the tab
    // and coming back must show what was typed since, not apply this again.
    if (onPrefillApplied) onPrefillApplied();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prefillStatus, prefill]);

  // A Resubmit that is still open after a reload or a long absence refers to a
  // job that may have been deleted since: then it is no longer an edit of that
  // job, just a form - the draft stays, without an error.
  useEffect(() => {
    setEditingJob(null);
    if (!editingJobId) return;
    let cancelled = false;
    api.get(`/abcfold/jobs/${editingJobId}`).then(res => {
      if (!cancelled) setEditingJob(res.data);
    }).catch(err => {
      if (!cancelled && err.response && err.response.status === 404 && onEditingGone) onEditingGone();
    });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editingJobId]);

  // The copies of a protein after the first one (the first has its own control
  // below): nothing when it is 1, as typed when it is not a good number.
  function otherCopies(entry) {
    if (entry === entries.find(e => e.type === 'protein')) return undefined;
    const typed = entry.copies === undefined ? '1' : entry.copies;
    const n = copiesNumber(typed);
    return n === null ? typed : (n > 1 ? n : undefined);
  }

  function buildPayload() {
    return {
      name: jobName,
      sequences: entries.map(e => (e.type === 'protein'
        ? { type: 'protein', id: e.id, sequence: e.sequence, copies: otherCopies(e) }
        : { type: 'ligand', id: e.id, smiles: e.smiles || undefined, ccd: e.ccd || undefined })),
      modelSeeds: modelSeeds.split(',').map(s => parseInt(s.trim(), 10)).filter(n => !Number.isNaN(n)),
      models: Object.keys(models).filter(k => models[k]),
      // the MSA method, by the names the shared feature store uses
      msaMethod: mmseqs2 ? 'mmseqs2' : 'jackhmmer',
      mmseqs2Server: mmseqs2 ? 'public' : undefined,
      templates,
      customTemplatePath: customTemplatePath || undefined,
      ligandSmiles: ligandSmilesAffinity || undefined,
      ligandCcd: ligandCcdAffinity || undefined,
      ligandChain: ligandChainAffinity || undefined,
      override,
      noVisuals,
      noServer,
      gpuCount,
      // A number when it is a good one; otherwise as typed, so the server
      // refuses it too.
      copies: copiesValue === null ? copies : copiesValue,
      projectId: projectId || undefined
    };
  }

  function refreshPreview() {
    return api.post('/abcfold/jobs/preview', buildPayload())
      .then(res => {
        setScriptPreview(res.data.sbatchScript);
        setInputJsonFilename(res.data.inputJsonFilename);
        setInputJsonPreview(res.data.inputJson);
      })
      .catch(() => {});
  }

  // Live preview: regenerate the sbatch script shortly after any field
  // changes - same debounced-refresh pattern already used by the Setup
  // tab's own preview. Skipped once the user has directly edited the box,
  // same as there too. Also skipped while the form doesn't even clear
  // buildJobArtifacts's own minimum bar (name + at least one entry id) -
  // without this, a blank/fresh mount (the default state, and what a
  // Resubmit/Clone with no saved parameters to restore leaves the form at)
  // fires a guaranteed-to-400 preview call every time, self-swallowed by
  // refreshPreview()'s own .catch(() => {}) but still a real, pointless
  // failed request on every single Run tab visit.
  useEffect(() => {
    if (!jobName.trim() || entries.every(e => !e.sequence.trim() && !(e.smiles || '').trim() && !(e.ccd || '').trim())) return undefined;
    if (copiesValue === null) return undefined;
    const timer = setTimeout(refreshPreview, 400);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    jobName, entries, modelSeeds, models, mmseqs2, templates, customTemplatePath,
    ligandSmilesAffinity, ligandCcdAffinity, ligandChainAffinity, override, noVisuals, noServer, gpuCount, copies
  ]);

  // Which alignment sets the shared library holds for each protein, per MSA
  // method. Looked up shortly after the sequences stop changing; nothing is
  // shown when the library cannot be read.
  const proteinSequences = entries.filter(e => e.type === 'protein').map(e => e.sequence.replace(/\s+/g, '').toUpperCase());
  const setsKey = JSON.stringify(proteinSequences);
  const [msaSets, setMsaSets] = useState(null);
  useEffect(() => {
    const wanted = proteinSequences.filter(Boolean);
    if (wanted.length === 0) {
      setMsaSets(null);
      return undefined;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      api.post('/abcfold/msa-sets', { sequences: wanted })
        .then(res => { if (!cancelled) setMsaSets(res.data && res.data.library ? { sequences: wanted, results: res.data.results } : null); })
        .catch(() => { if (!cancelled) setMsaSets(null); });
    }, 700);
    return () => { cancelled = true; clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [setsKey, api]);

  // The sets of one protein, in words: "jackhmmer: made 21/12/2026, MMseqs2: none".
  function setsText(sequence) {
    const index = msaSets ? msaSets.sequences.indexOf(sequence.replace(/\s+/g, '').toUpperCase()) : -1;
    if (index < 0) return null;
    const result = msaSets.results[index];
    const say = (label, list) => {
      if (!list || list.length === 0) return `${label}: none stored`;
      const first = list[0];
      const when = first.madeAt ? coreApi.dates.formatDate(first.madeAt) : '';
      return `${label}: stored${when ? `, made ${when}` : ''}${list.length > 1 ? ` (${list.length} sets)` : ''}`;
    };
    return `${say('jackhmmer', result.jackhmmer)}; ${say('MMseqs2', result.mmseqs2)}`;
  }

  function updateEntry(key, field, value) {
    setEntries(list => list.map(e => (e.key === key ? { ...e, [field]: value } : e)));
  }
  function removeEntry(key) {
    const proteins = entries.filter(e => e.type === 'protein');
    // the next protein becomes the first: its number moves to the first's box
    if (proteins.length > 1 && proteins[0].key === key) setCopies(proteins[1].copies === undefined ? '1' : proteins[1].copies);
    setEntries(list => list.filter(e => e.key !== key));
  }
  function toggleModel(model) {
    setModels(m => ({ ...m, [model]: !m[model] }));
  }

  function validate() {
    if (!selection) return 'Jobs can’t be run: this version of the app has no project tabs.';
    if (!projectId || !selection.canCreate) return selection.reason || 'Choose a project to run this job in';
    if (!jobName.trim()) return 'Job name is required';
    if (entries.length === 0) return 'At least one sequence entry is required';
    for (const [i, e] of entries.entries()) {
      if (e.type === 'protein' && !e.sequence.trim()) return `${entryName(e, i)} needs a protein sequence`;
      if (e.type === 'ligand' && !e.smiles.trim() && !e.ccd.trim()) return `${entryName(e, i)} needs a SMILES string or CCD code`;
    }
    if (copiesValue === null) return COPIES_MESSAGE;
    if (entries.some(e => e.type === 'protein' && e !== entries.find(x => x.type === 'protein')
      && copiesNumber(e.copies === undefined ? '1' : e.copies) === null)) return COPIES_MESSAGE;
    if (copiesValue > 1 && !entries.some(e => e.type === 'protein')) return 'Copies need a protein entry to repeat.';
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

    const payload = buildPayload();

    // editingJobId set (Resubmit, from ResultsTab.js) means this is the
    // same job running again in its own existing workDir - POST to it
    // directly. Unset (a plain new job, or Clone) always goes through
    // POST /jobs, which creates its own new job/workDir regardless of
    // whether the fields on screen came from a clone's prefill.
    const request = editingJobId
      ? api.post(`/abcfold/jobs/${editingJobId}/submit`, payload)
      : api.post('/abcfold/jobs', payload);

    request
      .then(() => {
        // The job exists now: the next visit starts a fresh form.
        freshRef.current = freshDraft();
        setDraft(null);
        setScript(null);
        onJobCreated({ projectId: payload.projectId, jobId: editingJobId || null });
      })
      .catch(err => setError(err.response?.data?.message || err.response?.data?.error || err.message))
      .finally(() => setSubmitting(false));
  }

  // The previewed submit.sh and its input JSON, to keep or to read elsewhere.
  function downloadTextFile(filename, content) {
    const blob = new Blob([content], { type: 'text/plain' });
    const url = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.URL.revokeObjectURL(url);
  }

  function downloadFiles() {
    downloadTextFile('submit.sh', scriptPreview);
    downloadTextFile(inputJsonFilename || 'input.json', inputJsonPreview);
  }

  const firstProteinEntry = entries.find(e => e.type === 'protein');
  const firstProteinId = firstProteinEntry ? entryName(firstProteinEntry, entries.indexOf(firstProteinEntry)) : 'the first protein';

  const movesJob = Boolean(editingJob && selection && selection.canCreate
    && (editingJob.in_template || String(editingJob.project_id) !== String(projectId)));

  const form = (
    <form className={styles.form} onSubmit={handleSubmit}>
      {editingJobId && (
        <p className="mff-hint">
          Editing job {editingJobId} — Resubmit runs it again in its own folder (which gets cleared
          first), overwriting its previous attempt.
        </p>
      )}
      {movesJob && (
        <p className="mff-warning">
          Resubmitting moves job J{editingJob.job_number} into the selected project
          {selection.project ? ` (${selection.project.number} — ${selection.project.title})` : ''}.
        </p>
      )}
      {restoreBanner === 'found' && (
        <div className={`mff-ok ${styles.restoreConfirm}`}>
          <span>Parameters restored from this job&apos;s last run.</span>
          <button type="button" onClick={() => setRestoreBanner(null)} aria-label="Dismiss">×</button>
        </div>
      )}
      {restoreBanner === 'not_found' && (
        <p className="mff-warning">
          Couldn&apos;t find saved parameters for this job — fill in the form manually.
        </p>
      )}
      <p className="mff-hint">
        Partition is picked automatically from this cluster&apos;s real GPU partitions (see the Setup tab);
        CPUs, memory, and wall time use this module&apos;s own configured resource request, also editable
        there. GRES scales with the GPU count you choose below. Your account and notification email are
        pulled automatically, from your core account.
      </p>

      <label className={styles.field}>
        <span><HelpTip module="abcfold" tab="run" tipKey="job_name" anchor="run">Job name</HelpTip></span>
        <input className="mff-input" type="text" value={jobName} onChange={e => setJobName(e.target.value)} />
      </label>

      <label className={styles.field}>
        <span><HelpTip module="abcfold" tab="run" tipKey="gpu_count" anchor="run">GPU count</HelpTip></span>
        <input className="mff-input"
          type="number"
          min="1"
          value={gpuCount}
          onChange={e => setGpuCount(Math.max(1, parseInt(e.target.value, 10) || 1))}
        />
      </label>

      <h4 className={styles.sectionTitle}>Sequences <HelpIcon module="abcfold" page="run" anchor="run" label="Sequences" /></h4>
      <p className="mff-hint">
        <HelpTip module="abcfold" tab="run" tipKey="entry_id" anchor="run">Name (optional)</HelpTip> · <HelpTip module="abcfold" tab="run" tipKey="sequence" anchor="run">Protein sequence</HelpTip> · <HelpTip module="abcfold" tab="run" tipKey="smiles" anchor="run">SMILES</HelpTip> · <HelpTip module="abcfold" tab="run" tipKey="ccd" anchor="run">CCD code</HelpTip>
      </p>
      {entries.map(entry => (
        <div key={entry.key} className={styles.entryRow}>
          <select className="mff-input" value={entry.type} onChange={e => setEntries(list => list.map(x => (x.key === entry.key
            ? (e.target.value === 'protein' ? { ...newProteinEntry(), key: entry.key, id: entry.id } : { ...newLigandEntry(), key: entry.key, id: entry.id })
            : x)))}
          >
            <option value="protein">Protein</option>
            <option value="ligand">Ligand</option>
          </select>
          <input
            className={`mff-input ${styles.idInput}`}
            type="text"
            placeholder="name (optional)"
            value={entry.id}
            onChange={e => updateEntry(entry.key, 'id', e.target.value)}
          />
          {entry.type === 'protein' ? (
            <textarea
              className={`mff-input ${styles.sequenceInput}`}
              placeholder="Protein sequence"
              value={entry.sequence}
              onChange={e => updateEntry(entry.key, 'sequence', e.target.value)}
            />
          ) : (
            <div className={styles.ligandInputs}>
              <input className="mff-input"
                type="text"
                placeholder="SMILES string"
                value={entry.smiles}
                onChange={e => updateEntry(entry.key, 'smiles', e.target.value)}
              />
              <input className="mff-input"
                type="text"
                placeholder="or CCD code"
                value={entry.ccd}
                onChange={e => updateEntry(entry.key, 'ccd', e.target.value)}
              />
            </div>
          )}
          {entry.type === 'protein' && entry !== firstProteinEntry && (
            <label className={styles.copiesLabel}>
              <HelpTip module="abcfold" tab="run" tipKey="copies" anchor="homo-oligomer">Copies</HelpTip>
              <input
                className={`mff-input ${styles.copiesInput}`}
                type="number"
                min="1"
                max={MAX_COPIES}
                step="1"
                value={entry.copies === undefined ? '1' : entry.copies}
                aria-label={`Copies of ${entryName(entry, entries.indexOf(entry))}`}
                aria-invalid={copiesNumber(entry.copies === undefined ? '1' : entry.copies) === null}
                onChange={e => updateEntry(entry.key, 'copies', e.target.value)}
              />
            </label>
          )}
          <button type="button" className="mff-btn mff-btn-danger mff-btn-small" onClick={() => removeEntry(entry.key)}>Remove</button>
        </div>
      ))}
      <div className={styles.addButtons}>
        <button
          type="button"
          className="mff-btn mff-btn-primary mff-btn-small"
          aria-pressed={copiesValue > 1}
          title="Give every engine several copies of the first protein, to predict a homo-oligomer"
          onClick={() => setCopies(String(copiesValue > 1 ? 1 : lastCopiesRef.current))}
        >
          Homo-oligomer
        </button>
        <input
          className={`mff-input ${styles.copiesInput}`}
          type="number"
          min="1"
          max={MAX_COPIES}
          step="1"
          value={copies}
          aria-label={`Copies of ${firstProteinId}`}
          aria-invalid={copiesValue === null}
          onChange={e => setCopies(e.target.value)}
        />
        <span className={styles.copiesLabel}>
          <HelpTip module="abcfold" tab="run" tipKey="copies" anchor="homo-oligomer">{copiesValue === 1 ? `copy of ${firstProteinId}` : `copies of ${firstProteinId}`}</HelpTip>
          {' '}<HelpIcon module="abcfold" page="run" anchor="homo-oligomer" label="Homo-oligomers" />
        </span>
        <button type="button" className="mff-btn mff-btn-primary mff-btn-small" onClick={() => setEntries(list => [...list, newProteinEntry()])}>+ Protein</button>
        <button type="button" className="mff-btn mff-btn-primary mff-btn-small" onClick={() => setEntries(list => [...list, newLigandEntry()])}>+ Ligand</button>
      </div>

      {copiesValue === null && <p className={`mff-danger-text ${styles.fieldError}`}>{COPIES_MESSAGE}</p>}
      {copiesValue > 1 && (
        <p className="mff-hint">
          Every engine gets {copiesValue} copies of {firstProteinId}. Chains are named A, B, … AA, AB, … in the order of the
          entries; the name you type is only a label.
        </p>
      )}
      <label className={styles.field}>
        <span><HelpTip module="abcfold" tab="run" tipKey="model_seeds" anchor="run">Model seeds (comma-separated)</HelpTip></span>
        <input className="mff-input" type="text" value={modelSeeds} onChange={e => setModelSeeds(e.target.value)} />
      </label>

      <h4 className={styles.sectionTitle}><HelpTip module="abcfold" tab="run" tipKey="models" anchor="run">Models (at least one required)</HelpTip></h4>
      <div className={styles.checkboxRow}>
        {Object.entries(MODEL_LABELS).map(([key, label]) => (
          <label key={key} className="mff-check">
            <input type="checkbox" checked={!!models[key]} onChange={() => toggleModel(key)} />
            <span>{label}</span>
          </label>
        ))}
      </div>

      <h4 className={styles.sectionTitle}>MSA &amp; templates <HelpIcon module="abcfold" page="run" anchor="msa-method" label="MSA and templates" /></h4>
      <h5>
        <HelpTip module="abcfold" tab="run" tipKey="msa_method" anchor="msa-method">MSA method</HelpTip>
      </h5>
      <div className={styles.checkboxRow}>
        <label className="mff-check">
          <input type="radio" name="abcfold-msa-method" checked={!mmseqs2} onChange={() => setMmseqs2(false)} />
          <span>jackhmmer (searches the local sequence databases)</span>
        </label>
        <label className="mff-check">
          <input type="radio" name="abcfold-msa-method" checked={mmseqs2} onChange={() => setMmseqs2(true)} />
          <span>MMseqs2 (public ColabFold server, needs internet)</span>
        </label>
        <label className="mff-check">
          <input type="radio" name="abcfold-msa-method" checked={false} disabled readOnly />
          <span>MMseqs2 (local service): not installed yet</span>
        </label>
      </div>
      {entries.some(e => e.type === 'protein' && e.sequence.trim() && setsText(e.sequence)) && (
        <>
          <p className="mff-hint">
            <HelpTip module="abcfold" tab="run" tipKey="msa_sets" anchor="msa-method">Alignments already in the shared library</HelpTip>
            : a job reads only the sets of its own method, never the other one.
          </p>
          <ul className="mff-hint">
            {entries.map((e, i) => (e.type === 'protein' && e.sequence.trim() && setsText(e.sequence)
              ? <li key={e.key}>{entryName(e, i)}: {setsText(e.sequence)}</li> : null))}
          </ul>
        </>
      )}
      <div className={styles.checkboxRow}>
        <label className="mff-check">
          <input type="checkbox" checked={templates} onChange={e => setTemplates(e.target.checked)} />
          <span><HelpTip module="abcfold" tab="run" tipKey="templates" anchor="run">Use templates</HelpTip></span>
        </label>
      </div>
      <label className={styles.field}>
        <span><HelpTip module="abcfold" tab="run" tipKey="custom_template_path" anchor="run">Custom template: a file in your workspace (optional)</HelpTip></span>
        <input className="mff-input" type="text" value={customTemplatePath} onChange={e => setCustomTemplatePath(e.target.value)} />
      </label>

      <h4 className={styles.sectionTitle}><HelpTip module="abcfold" tab="run" tipKey="affinity" anchor="affinity">Ligand affinity scoring (Boltz-2, optional)</HelpTip> <HelpIcon module="abcfold" page="run" anchor="affinity" label="Ligand affinity scoring" /></h4>
      <p className="mff-hint">
        This is separate from the structure-prediction ligands entered above — it enables Boltz-2 affinity
        scoring for one specific ligand via the abcfold CLI&apos;s --ligand_smiles/--ligand_ccd/--ligand_chain flags.
      </p>
      <div className={styles.affinityRow}>
        <input className="mff-input" type="text" placeholder="SMILES" value={ligandSmilesAffinity} onChange={e => setLigandSmilesAffinity(e.target.value)} />
        <input className="mff-input" type="text" placeholder="or CCD code" value={ligandCcdAffinity} onChange={e => setLigandCcdAffinity(e.target.value)} />
        <input className="mff-input" type="text" placeholder="Chain (optional)" value={ligandChainAffinity} onChange={e => setLigandChainAffinity(e.target.value)} />
      </div>

      <h4 className={styles.sectionTitle}>Advanced <HelpIcon module="abcfold" page="run" anchor="advanced" label="Advanced options" /></h4>
      <div className={styles.checkboxRow}>
        <label className="mff-check">
          <input type="checkbox" checked={override} onChange={e => setOverride(e.target.checked)} />
          <span><HelpTip module="abcfold" tab="run" tipKey="override" anchor="advanced">Override existing output</HelpTip></span>
        </label>
        <label className="mff-check">
          <input type="checkbox" checked={noVisuals} onChange={e => setNoVisuals(e.target.checked)} />
          <span><HelpTip module="abcfold" tab="run" tipKey="no_visuals" anchor="advanced">Skip visualizations (--no_visuals: no output page, so no Report tab)</HelpTip></span>
        </label>
        <label className="mff-check">
          <input type="checkbox" checked={noServer} onChange={e => setNoServer(e.target.checked)} />
          <span><HelpTip module="abcfold" tab="run" tipKey="no_server" anchor="advanced">Don&apos;t start a local server (--no_server: the output page is still written)</HelpTip></span>
        </label>
      </div>
      {/* details, not a button: it still opens when the form is greyed out */}
      <details open={scriptOpen}>
        <summary className={`${styles.sectionTitle} ${styles.sectionToggle}`} onClick={e => { e.preventDefault(); setScriptOpen(!scriptOpen); }}>
          sbatch script
        </summary>
        <p className="mff-hint">
          The script the server will run, regenerated as the fields above change. It cannot be edited.
          {' '}<HelpIcon module="abcfold" page="run" anchor="advanced" label="The job script" />
        </p>
        <textarea
          className={styles.scriptEditor}
          value={scriptPreview}
          readOnly
          spellCheck={false}
        />
      </details>

      {error && <p className={`mff-danger-text ${styles.fieldError}`}>{error}</p>}

      {readOnly && <p className="mff-hint">You can only read this page: running a job needs write access.</p>}
      <button type="submit" className={`mff-btn mff-btn-primary ${styles.submitButton}`} disabled={submitting || readOnly}>
        {submitting ? 'Running...' : (editingJobId ? 'Resubmit' : 'Run job')}
      </button>
      <button
        type="button"
        className={`mff-btn mff-btn-small ${styles.resetButton}`}
        onClick={downloadFiles}
        disabled={!scriptPreview || !inputJsonPreview}
      >
        Download files
      </button>
    </form>
  );

  return <ProjectTask selection={selection}>{form}</ProjectTask>;
}

export default RunTab;
