// Results tab - lists job drafts, submits them to Slurm, and shows live
// status/files once submitted. Submission goes through
// backend/routes/abcfoldRoutes.js's POST /jobs/:id/submit
// (backend/services/slurmClient.js, built on coreApi.callModule() - see
// docs/MFF-Core_module-core-api.md's callModule section) - it fails with a
// clear error if no Slurm module is installed/reachable, rather than
// pretending to work.
import React, { useEffect, useState } from 'react';
import styles from '../styles/ResultsTab.module.css';

// Chip color by status intent, per core's Module UI Guide (green/red/info/
// neutral). 'draft'/'SUBMITTED' are this module's own states; the rest are
// the Slurm module's own state vocabulary, passed through verbatim from
// GET /jobs/:id/status - not invented here.
const STATUS_COLORS = {
  draft: '#6c757d',
  SUBMITTED: '#17a2b8',
  PENDING: '#6c757d',
  RUNNING: '#17a2b8',
  COMPLETED: '#28a745',
  FAILED: '#dc3545',
  CANCELLED: '#dc3545'
};

function ResultsTab({ coreApi }) {
  const { api } = coreApi;
  const [jobs, setJobs] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [selectedJob, setSelectedJob] = useState(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [scriptDraft, setScriptDraft] = useState('');

  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const [statusInfo, setStatusInfo] = useState(null);
  const [statusLoading, setStatusLoading] = useState(false);
  const [statusError, setStatusError] = useState('');
  const [files, setFiles] = useState([]);
  const [filesLoading, setFilesLoading] = useState(false);
  const [filesError, setFilesError] = useState('');

  function loadJobs() {
    setLoading(true);
    api.get('/abcfold/jobs')
      .then(res => setJobs(res.data))
      .catch(err => setError(err.message))
      .finally(() => setLoading(false));
  }

  useEffect(loadJobs, [api]);

  function refreshStatus(id) {
    setStatusLoading(true);
    setStatusError('');
    api.get(`/abcfold/jobs/${id}/status`)
      .then(res => setStatusInfo(res.data))
      .catch(err => setStatusError(err.response?.data?.message || err.message))
      .finally(() => setStatusLoading(false));
  }

  function refreshFiles(id) {
    setFilesLoading(true);
    setFilesError('');
    api.get(`/abcfold/jobs/${id}/files`)
      .then(res => setFiles(res.data))
      .catch(err => setFilesError(err.response?.data?.message || err.message))
      .finally(() => setFilesLoading(false));
  }

  function viewJob(id) {
    setDetailLoading(true);
    setSubmitError('');
    setStatusInfo(null);
    setFiles([]);
    api.get(`/abcfold/jobs/${id}`)
      .then(res => {
        setSelectedJob(res.data);
        setScriptDraft(res.data.sbatch_script);
        if (res.data.status !== 'draft') {
          refreshStatus(id);
          refreshFiles(id);
        }
      })
      .catch(err => setError(err.message))
      .finally(() => setDetailLoading(false));
  }

  function submitJob() {
    setSubmitting(true);
    setSubmitError('');
    api.post(`/abcfold/jobs/${selectedJob.id}/submit`, { scriptContent: scriptDraft })
      .then(res => {
        setSelectedJob(res.data);
        setScriptDraft(res.data.sbatch_script);
        refreshStatus(res.data.id);
        refreshFiles(res.data.id);
      })
      .catch(err => setSubmitError(err.response?.data?.message || err.message))
      .finally(() => setSubmitting(false));
  }

  function downloadFile(filename) {
    api.get(`/abcfold/jobs/${selectedJob.id}/download`, { params: { file: filename }, responseType: 'blob' })
      .then(res => {
        const url = window.URL.createObjectURL(new Blob([res.data]));
        const a = document.createElement('a');
        a.href = url;
        a.download = filename.split('/').pop();
        document.body.appendChild(a);
        a.click();
        a.remove();
        window.URL.revokeObjectURL(url);
      })
      .catch(() => setFilesError('Failed to download file'));
  }

  function statusBadge(status) {
    return (
      <span className={styles.statusBadge} style={{ backgroundColor: STATUS_COLORS[status] || STATUS_COLORS.draft }}>
        {status}
      </span>
    );
  }

  if (selectedJob) {
    const isDraft = selectedJob.status === 'draft';
    return (
      <div className={styles.detail}>
        <button type="button" className={styles.backButton} onClick={() => setSelectedJob(null)}>&larr; Back to list</button>
        <h4>{`J${selectedJob.job_number} — ${selectedJob.name}`}</h4>
        {statusBadge(selectedJob.status)}

        {isDraft ? (
          <>
            <p className={styles.submissionNote}>
              This job hasn&apos;t been submitted yet. Submitting requires a Slurm module to be
              installed and reachable — if it isn&apos;t, submission will fail with an error below rather
              than silently doing nothing.
            </p>
            <button type="button" className={styles.submitButton} onClick={submitJob} disabled={submitting}>
              {submitting ? 'Submitting...' : 'Submit to Slurm'}
            </button>
            {submitError && <p className={styles.fieldError}>{submitError}</p>}
          </>
        ) : (
          <>
            <h5>Slurm status</h5>
            <button type="button" className={styles.refreshButton} onClick={() => refreshStatus(selectedJob.id)} disabled={statusLoading}>
              {statusLoading ? 'Refreshing...' : 'Refresh status'}
            </button>
            {statusError && <p className={styles.fieldError}>{statusError}</p>}
            {statusInfo && (
              <dl className={styles.statusGrid}>
                <dt>State</dt><dd>{statusInfo.state}</dd>
                {statusInfo.reason && <><dt>Reason</dt><dd>{statusInfo.reason}</dd></>}
                {statusInfo.exitCode !== undefined && <><dt>Exit code</dt><dd>{statusInfo.exitCode}</dd></>}
                {statusInfo.submittedAt && <><dt>Submitted</dt><dd>{new Date(statusInfo.submittedAt).toLocaleString()}</dd></>}
                {statusInfo.startedAt && <><dt>Started</dt><dd>{new Date(statusInfo.startedAt).toLocaleString()}</dd></>}
                {statusInfo.endedAt && <><dt>Ended</dt><dd>{new Date(statusInfo.endedAt).toLocaleString()}</dd></>}
              </dl>
            )}

            <h5>Files</h5>
            {filesError && <p className={styles.fieldError}>{filesError}</p>}
            {filesLoading ? (
              <p className={styles.loading}>Loading...</p>
            ) : files.length === 0 ? (
              <p className={styles.empty}>No files yet.</p>
            ) : (
              <ul className={styles.fileList}>
                {files.map(f => (
                  <li key={f}>
                    <span>{f}</span>
                    <button type="button" className={styles.viewButton} onClick={() => downloadFile(f)}>Download</button>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}

        <h5>Input JSON</h5>
        <pre className={styles.pre}>{selectedJob.input_json}</pre>

        <h5>abcfold command</h5>
        <pre className={styles.pre}>{selectedJob.abcfold_command}</pre>

        <h5>sbatch script</h5>
        {isDraft ? (
          <>
            <p className={styles.hint}>
              This module can&apos;t generate every cluster-specific line yet (environment
              modules, GPU driver workarounds, etc.) - edit the script below before
              submitting if yours needs any. Whatever&apos;s in this box is exactly what gets submitted.
            </p>
            <textarea
              className={styles.scriptEditor}
              value={scriptDraft}
              onChange={e => setScriptDraft(e.target.value)}
              spellCheck={false}
            />
          </>
        ) : (
          <pre className={styles.pre}>{selectedJob.sbatch_script}</pre>
        )}
      </div>
    );
  }

  if (loading) return <div className={styles.loading}>Loading...</div>;
  if (error) return <div className={styles.errorBanner}>{error}</div>;

  return (
    <div className={styles.list}>
      {jobs.length === 0 ? (
        <p className={styles.empty}>No draft jobs yet — create one in the Run tab.</p>
      ) : (
        <div className={styles.tableWrapper}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th>Job</th>
                <th>Name</th>
                <th>Models</th>
                <th>Status</th>
                <th>Created</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {jobs.map(job => (
                <tr key={job.id}>
                  <td>{`J${job.job_number}`}</td>
                  <td>{job.name}</td>
                  <td>{job.models_selected}</td>
                  <td>{statusBadge(job.status)}</td>
                  <td>{new Date(job.created_at).toLocaleString()}</td>
                  <td>
                    <button type="button" className={styles.viewButton} onClick={() => viewJob(job.id)} disabled={detailLoading}>View</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export default ResultsTab;
