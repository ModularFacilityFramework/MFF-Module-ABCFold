// Results tab - lists job drafts and shows the generated AF3 input JSON,
// abcfold command, and sbatch script for one. No job here has actually been
// submitted to Slurm - coreApi has no submission hand-off to a Slurm module
// yet, so every job stays a draft (see backend/routes/abcfoldRoutes.js's
// POST /jobs).
import React, { useEffect, useState } from 'react';
import styles from '../styles/ResultsTab.module.css';

// Chip color by status intent, per core's Module UI Guide (green/red/info/
// neutral - not invented). Only 'draft' exists today (no submission path
// yet), but this stays ready for a future Slurm module writing back real
// statuses without needing a restyle.
const STATUS_COLORS = {
  draft: '#6c757d',
  queued: '#17a2b8',
  running: '#17a2b8',
  completed: '#28a745',
  failed: '#dc3545'
};

function ResultsTab({ coreApi }) {
  const { api } = coreApi;
  const [jobs, setJobs] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [selectedJob, setSelectedJob] = useState(null);
  const [detailLoading, setDetailLoading] = useState(false);

  function loadJobs() {
    setLoading(true);
    api.get('/abcfold/jobs')
      .then(res => setJobs(res.data))
      .catch(err => setError(err.message))
      .finally(() => setLoading(false));
  }

  useEffect(loadJobs, [api]);

  function viewJob(id) {
    setDetailLoading(true);
    api.get(`/abcfold/jobs/${id}`)
      .then(res => setSelectedJob(res.data))
      .catch(err => setError(err.message))
      .finally(() => setDetailLoading(false));
  }

  function statusBadge(status) {
    return (
      <span className={styles.statusBadge} style={{ backgroundColor: STATUS_COLORS[status] || STATUS_COLORS.draft }}>
        {status}
      </span>
    );
  }

  if (selectedJob) {
    return (
      <div className={styles.detail}>
        <button type="button" className={styles.backButton} onClick={() => setSelectedJob(null)}>&larr; Back to list</button>
        <h4>{selectedJob.name}</h4>
        {statusBadge(selectedJob.status)}

        <p className={styles.submissionNote}>
          Job submission to Slurm isn&apos;t available yet — it depends on a separate Slurm module that hasn&apos;t
          been installed. This draft records exactly what would be submitted once that module is available.
        </p>

        <h5>Input JSON</h5>
        <pre className={styles.pre}>{selectedJob.input_json}</pre>

        <h5>abcfold command</h5>
        <pre className={styles.pre}>{selectedJob.abcfold_command}</pre>

        <h5>sbatch script</h5>
        <pre className={styles.pre}>{selectedJob.sbatch_script}</pre>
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
