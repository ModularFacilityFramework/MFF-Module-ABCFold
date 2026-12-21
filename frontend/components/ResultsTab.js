// Results tab - a card per job (POST /abcfold/jobs creates AND submits in
// one request now, see RunTab.js - there's no more draft-review step), each
// opening into a detail view whose large blocks are sections that start closed. status='draft' only ever means "created
// but failed to submit to Slurm" from here on - never an intentional pause -
// so it's shown as an error state with a Resubmit action, not a normal one.
// A job that reached Slurm and then finished (TERMINAL_STATES below -
// failed, cancelled, or even completed) gets the same Resubmit action, plus
// a shortcut back to Setup - both non-'draft' cases are otherwise ordinary,
// successfully-submitted jobs. Both the list view and an open job's detail
// view auto-poll GET /jobs/:id/status for anything still in flight, so a
// job failing (or finishing) shows up without a manual refresh.
//
// Resubmit and Clone both hand a job's own job.json (see
// abcfoldRoutes.js's JOB_PARAMS_FILENAME - the exact Run tab fields it was
// submitted with, read back via the existing GET /jobs/:id/download route,
// same as stdout/stderr) up to ABCFoldTab.js, which switches to the Run tab
// pre-filled with them - a real chance to review or edit before it runs
// again, not a blind rerun. They differ only in what happens on submit:
// Resubmit reuses this same job's row/workDir (POST /jobs/:id/submit,
// which wipes it clean first), Clone always creates a brand new one
// (ordinary POST /jobs) - see onEditJob/onCloneJob below.
import React, { useEffect, useRef, useState } from 'react';
import { jobBelongsToTab, viewAfterSubmit } from '../projectView';
import { momentOf } from '../slurmTimes';
import { modelNames } from '../models';
import MsaSources from './MsaSources';
import styles from '../styles/ResultsTab.module.css';

// Chip color by status intent, per core's Module UI Guide (green/red/info/
// neutral). 'draft' is this module's own error state; the rest are the
// Slurm module's own state vocabulary, passed through verbatim from
// GET /jobs/:id/status - not invented here.
const STATUS_TONES = {
  draft: 'danger',
  // This module's own: waiting in the user's queue, not sent to Slurm yet.
  queued: 'muted',
  SUBMITTED: 'info',
  PENDING: 'muted',
  RUNNING: 'info',
  COMPLETED: 'ok',
  FAILED: 'danger',
  CANCELLED: 'danger',
  TIMEOUT: 'danger',
  NODE_FAIL: 'danger',
  OUT_OF_MEMORY: 'danger',
  PREEMPTED: 'danger',
  DEADLINE: 'danger',
  BOOT_FAIL: 'danger'
};

// Slurm's own standard job-state vocabulary that means a job is done and
// safe to resubmit - as opposed to still queued/running. Duplicated in
// backend/routes/abcfoldRoutes.js (frontend and backend can't share a JS
// module directly in this architecture) - keep both lists in sync if this
// ever changes.
const TERMINAL_STATES = ['COMPLETED', 'FAILED', 'CANCELLED', 'TIMEOUT', 'NODE_FAIL', 'OUT_OF_MEMORY', 'PREEMPTED', 'DEADLINE', 'BOOT_FAIL'];

// A job's own inputs as they were sent: from its job.json, else (a job whose
// folder was never written, or is gone) from the copy kept with the job.
function keptParams(job) {
  try {
    return job && job.run_params ? { status: 'found', params: JSON.parse(job.run_params) } : { status: 'not_found' };
  } catch (parseErr) {
    return { status: 'not_found' };
  }
}

// Finished badly (or never reached Slurm): what Resubmit on a card is for.
const needsResubmit = status => status === 'draft' || (TERMINAL_STATES.includes(status) && status !== 'COMPLETED');

// The detail view's large blocks. All start closed; which are open is
// remembered per user.
const SECTIONS = [
  { key: 'script', label: 'sbatch script' },
  { key: 'stdout', label: 'stdout' },
  { key: 'stderr', label: 'stderr' },
  { key: 'report', label: 'Report' },
  { key: 'definition', label: 'Job definition' },
  { key: 'msa', label: 'MSAs & methods' },
  { key: 'files', label: 'Files' }
];

const NONE_OPEN = [];

// While a log section is open on a job that's still in flight, slurm.out/err are
// re-read this often - the first fetch alone is only ever a snapshot of the
// first few seconds of a run (the real failure this replaced: a job's logs
// fetched once, 3 s after it started, then never again).
const LOG_POLL_MS = 3000;

// While anything is queued or running, the job list (and an open queued job)
// is re-read this often. That is what keeps a user's queue moving: the
// backend sends their next queued job from their own requests (it has no
// identity of its own to do it in the background), so an open Results tab is
// the clock. 15 s is fine for jobs that take hours.
const QUEUE_POLL_MS = 15000;

// abcfold/tqdm output is hard to read or paste as-is: ANSI colour escapes
// show up as stray "[37m" text, and tqdm redraws its progress bar with bare
// carriage returns, which a <pre> glues into one multi-KB line. Strip the
// colours, and make every redraw its own line.
// eslint-disable-next-line no-control-regex
const ANSI_COLOR = /\x1b\[[0-9;]*m/g;
function cleanLog(text) {
  return text.replace(ANSI_COLOR, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

// "Homo-oligomer: 4 copies of the first protein", or "Copies: A \u00d72, B \u00d73"
// when other proteins are repeated too; nothing for an ordinary job.
function copiesLabel(job) {
  if (job.chain_copies) return `Copies: ${job.chain_copies}`;
  const n = Number(job.homo_copies);
  return Number.isInteger(n) && n > 1 ? `Homo-oligomer: ${n} copies of the first protein` : '';
}

function projectLabel(project) {
  if (project && project.number === null) return 'A project you cannot open';
  return project ? `${project.number} — ${project.title}` : 'No project';
}

function ResultsTab({ coreApi, selection, onGoToSetup, onEditJob, onCloneJob, canSend, canDelete, submitted, onSubmittedShown, linked, onLinkedShown }) {
  const { HelpIcon, HelpTip } = coreApi.ui;
  const { api } = coreApi;
  // Administrators and developers see and may change every user's jobs (the
  // server decides; this is only for the wording).
  const { userData } = coreApi.useAuth();
  const staff = coreApi.useRoles(userData).isAdministrator;
  const [jobs, setJobs] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [selectedJob, setSelectedJob] = useState(null);
  const [detailLoading, setDetailLoading] = useState(false);
  // The open sections, the same for every job (core's usePageState).
  const [openSections, setOpenSections] = coreApi.usePageState('abcfold.results.open', NONE_OPEN, Array.isArray);
  const isOpen = key => openSections.includes(key);
  const toggleSection = key => setOpenSections(keys => (keys.includes(key) ? keys.filter(k => k !== key) : [...keys, key]));
  // Core's search box over the job cards: filters as you type, kept per user.
  const search = coreApi.useSearchedRows(jobs.filter(j => jobBelongsToTab(j, selection)), {
    rememberAs: 'abcfold.results',
    fields: [
      'name', job => `J${job.job_number}`, 'owner_name', 'status',
      job => projectLabel(job.project), job => modelNames(job.models_selected)
    ]
  });
  const reportOpen = isOpen('report');
  const stdoutOpen = isOpen('stdout');
  const stderrOpen = isOpen('stderr');
  const msaOpen = isOpen('msa');
  // Which job is open, remembered per user across leaving the page and reloads.
  // { jobId } or null for the list. Each project tab keeps its own: this
  // component is remounted per project.
  const tabProjectId = (selection && selection.projectId) || 0;
  const [savedView, setSavedView] = coreApi.usePageState(
    `abcfold.results.view.p${tabProjectId}`, null,
    v => v === null || (typeof v === 'object' && v !== null && v.jobId !== undefined && v.jobId !== null)
  );
  // False until the saved view has been put back (or found to be gone), so
  // the effect that saves the view cannot overwrite it with the empty list
  // this component starts out showing.
  const [viewRestored, setViewRestored] = useState(false);

  // Loading state shared by both Resubmit and Clone while job.json is
  // being fetched, before handing off to ABCFoldTab.js and switching away
  // from this tab entirely - there's nothing left to show once that
  // happens, so one flag/error pair covers both actions.
  const [paramsLoading, setParamsLoading] = useState(false);
  const [paramsError, setParamsError] = useState('');

  // Rerun stays on this detail view (unlike Resubmit/Clone, which navigate
  // away), so it needs its own loading/error pair rather than sharing
  // paramsLoading/paramsError.
  const [rerunning, setRerunning] = useState(false);
  const [rerunError, setRerunError] = useState('');

  // Delete has its own inline two-step confirm (no modal library exists
  // anywhere in this codebase) - confirmingDelete just tracks whether the
  // "Really delete?" step is showing, reset on every fresh viewJob() so it
  // never carries over from one job's detail view into another's.
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState('');

  const [statusInfo, setStatusInfo] = useState(null);
  const [statusLoading, setStatusLoading] = useState(false);
  const [statusError, setStatusError] = useState('');

  // null = not fetched yet, '' = fetched and genuinely empty - distinct
  // states so the tab can tell "still loading" apart from "loaded, nothing
  // there".
  const [stdout, setStdout] = useState(null);
  const [stdoutLoading, setStdoutLoading] = useState(false);
  const [stdoutError, setStdoutError] = useState('');
  const [stderrText, setStderrText] = useState(null);
  const [stderrLoading, setStderrLoading] = useState(false);
  const [stderrError, setStderrError] = useState('');

  // Which job's detail view is open right now, readable from inside a
  // request that's already in flight - a log response that lands after the
  // user has gone back to the list (or opened a different job) must not
  // overwrite what's now on screen. With logs re-read every few seconds
  // that overlap is a real case, not a theoretical one.
  const selectedJobId = selectedJob ? selectedJob.id : null;
  const selectedIdRef = useRef(null);
  useEffect(() => {
    selectedIdRef.current = selectedJobId;
  }, [selectedJobId]);

  const [files, setFiles] = useState([]);
  const [filesLoading, setFilesLoading] = useState(false);
  const [filesError, setFilesError] = useState('');
  const [unreadable, setUnreadable] = useState(0);
  // "Download all" (one zip of the whole job folder) - see downloadAll().
  const [downloadingAll, setDownloadingAll] = useState(false);
  const [downloadAllError, setDownloadAllError] = useState('');

  // "MSAs & methods": where each chain's MSA came from, read when the section
  // is open and again when the job's status changes.
  const [msaInfo, setMsaInfo] = useState(null);
  const [msaError, setMsaError] = useState('');

  // reportUrl: where the Report iframe points (a ticketed URL into this
  // job's own output folder - see the report routes in abcfoldRoutes.js), or
  // null if not loaded/no report exists. reportError 'none' is a sentinel for
  // "ABCFold wrote no index.html for this job" - distinct from a real
  // failure, so the tab can show an accurate empty-state message either way.
  const [reportUrl, setReportUrl] = useState(null);
  const [reportLoading, setReportLoading] = useState(false);
  // True when job.json says the job was run with "Skip visualizations" - the
  // one case where a finished job has no report by the user's own choice.
  const [reportSkipped, setReportSkipped] = useState(false);
  const [reportError, setReportError] = useState('');

  const selectedStatus = selectedJob ? selectedJob.status : null;
  useEffect(() => {
    if (!msaOpen || !selectedJobId) return undefined;
    let current = true;
    setMsaError('');
    api.get(`/abcfold/jobs/${selectedJobId}/msa`)
      .then(res => { if (current) setMsaInfo(res.data); })
      .catch(err => { if (current) setMsaError(err.response?.data?.message || err.message); });
    return () => { current = false; };
  }, [msaOpen, selectedJobId, selectedStatus]); // eslint-disable-line react-hooks/exhaustive-deps

  // Cards only ever show whatever status was last fetched - a job that
  // finishes (or fails) between one load and the next otherwise just sits
  // showing stale SUBMITTED/PENDING/RUNNING forever until someone happens
  // to open it. After the list loads, re-check every job that isn't
  // already 'draft' or terminal, updating each card in place as answers
  // come back - a handful of individual GET .../status calls, fine at the
  // scale of one person's own job list.
  function refreshJobsNeedingStatus(jobList) {
    jobList
      .filter(job => job.status !== 'draft' && job.status !== 'queued' && job.slurm_job_id && !TERMINAL_STATES.includes(job.status))
      .forEach(job => {
        api.get(`/abcfold/jobs/${job.id}/status`)
          .then(res => setJobs(current => current.map(j => (j.id === job.id ? { ...j, status: res.data.state } : j))))
          .catch(() => {});
      });
  }

  function loadJobs() {
    setLoading(true);
    api.get('/abcfold/jobs')
      .then(res => {
        setJobs(res.data);
        refreshJobsNeedingStatus(res.data);
      })
      .catch(err => setError(err.message))
      .finally(() => setLoading(false));
  }

  useEffect(() => {
    loadJobs();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api]);

  function refreshStatus(id) {
    setStatusLoading(true);
    setStatusError('');
    api.get(`/abcfold/jobs/${id}/status`)
      .then(res => {
        setJobs(current => current.map(j => (j.id === id ? { ...j, status: res.data.state } : j)));
        // An answer for a job that is no longer the open one must not touch
        // the open one (its status, its detail grid).
        if (selectedIdRef.current !== id) return;
        setStatusInfo(res.data);
        // The badge (and the polling stop-condition below) read
        // selectedJob.status, not statusInfo - without this, a refresh
        // that finds a job just finished would update the detail grid but
        // leave the badge (and polling) stuck on the old in-flight status.
        setSelectedJob(current => (current && current.id === id ? { ...current, status: res.data.state } : current));
      })
      .catch(err => setStatusError(err.response?.data?.message || err.message))
      .finally(() => setStatusLoading(false));
  }

  function refreshFiles(id) {
    setFilesLoading(true);
    setFilesError('');
    setUnreadable(0);
    return api.get(`/abcfold/jobs/${id}/files`)
      .then(res => {
        if (selectedIdRef.current !== id) return res.data;
        setFiles(res.data);
        setUnreadable(Number(res.headers?.['x-unreadable-items']) || 0);
        return res.data;
      })
      .catch(err => { setFilesError(err.response?.data?.message || err.message); return []; })
      .finally(() => setFilesLoading(false));
  }

  // Shared by the stdout/stderr tabs - both are just a named file read
  // straight from the job's own workDir, same as everything else in
  // "Files", just fetched eagerly as text instead of downloaded on click.
  // A 404 (job hasn't produced that file yet) reads as "nothing there",
  // not an error. `silent` is for the background re-reads of a running job's
  // logs: no loading flag (the panel keeps showing the last content instead
  // of flickering to "Loading..." every few seconds), and a failed re-read
  // is ignored rather than replacing good content with an error.
  function loadTextFile(id, filename, setContent, setLoadingState, setErrorState, silent = false) {
    if (!silent) {
      setLoadingState(true);
      setErrorState('');
    }
    api.get(`/abcfold/jobs/${id}/download`, { params: { file: filename }, responseType: 'text' })
      .then(res => {
        if (selectedIdRef.current !== id) return;
        setContent(typeof res.data === 'string' ? cleanLog(res.data) : '');
        if (silent) setErrorState('');
      })
      .catch(err => {
        if (selectedIdRef.current !== id) return;
        if (err.response?.status === 404) setContent('');
        else if (!silent) setErrorState('Failed to load file');
      })
      .finally(() => {
        if (!silent) setLoadingState(false);
      });
  }

  // (Re)reads one of the two log files for the open job. Every caller goes
  // through here so stdout/stderr can never drift apart in how they're loaded.
  function reloadLog(tab, silent) {
    if (!selectedJob) return;
    if (tab === 'stdout') loadTextFile(selectedJob.id, 'slurm.out', setStdout, setStdoutLoading, setStdoutError, silent);
    if (tab === 'stderr') loadTextFile(selectedJob.id, 'slurm.err', setStderrText, setStderrLoading, setStderrError, silent);
  }

  function loadReport(id, currentFiles) {
    // ABCFold writes index.html only when visualizations are on, so its
    // absence is an answer, not an error.
    // /files lists paths relative to the job folder; ABCFold writes into output/.
    if (!currentFiles.includes('output/index.html')) {
      setReportError('none');
      setReportSkipped(false);
      loadJobParams(id)
        .then(result => {
          if (selectedIdRef.current === id) setReportSkipped(result.status === 'found' && !!result.params.noVisuals);
        })
        .catch(() => {});
      return;
    }
    setReportLoading(true);
    setReportError('');
    api.post(`/abcfold/jobs/${id}/report-ticket`)
      .then(res => {
        if (selectedIdRef.current !== id) return;
        // The ticket request itself is the one URL known to reach the API, so
        // the report URL is that exact address with its tail swapped - not
        // reassembled from the client's baseURL, which is what put the
        // iframe on the web server's own 404 page twice.
        const ticketUrl = res.request?.responseURL
          || `${(api.defaults.baseURL || '').replace(/\/$/, '')}/abcfold/jobs/${id}/report-ticket`;
        const base = ticketUrl.replace(/\/report-ticket$/, '');
        const url = `${base}/report/${res.data.ticket}/${res.data.entry}`;
        // Probe first: a wrong address otherwise renders as whatever page the
        // web server answers with (its own 404 page, once), with no hint of
        // what was being opened. The ticket is the credential, so a plain
        // fetch is enough.
        return fetch(url).then(probe => probe.text().then(body => {
          if (selectedIdRef.current !== id) return;
          if (probe.ok && body.includes('ABCFold')) {
            setReportUrl(url);
          } else {
            const shown = url.replace(/\/report\/[0-9a-f]+\//, '/report/…/');
            setReportError(`Could not open output/index.html — ${shown} returned ${probe.status}${probe.ok ? ' but it is not an ABCFold report page' : ''}.`);
          }
        }));
      })
      .catch(err => {
        if (selectedIdRef.current !== id) return;
        setReportError(err.response?.status === 404
          ? 'none'
          : `Failed to open the report (output/index.html): ${err.response?.data?.message || err.message}`);
      })
      .finally(() => setReportLoading(false));
  }

  // The report is read while its section is open: a fresh file list and a fresh
  // ticket (they expire after 30 idle minutes) each time it is opened, and when
  // the job's state changes - ABCFold writes it as the job finishes.
  useEffect(() => {
    if (!reportOpen || !selectedJobId) return;
    const id = selectedJobId;
    setReportUrl(null);
    setReportError('');
    refreshFiles(id).then(list => { if (selectedIdRef.current === id) loadReport(id, list); });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reportOpen, selectedJobId, selectedStatus]);

  // Auto-poll while the open job is still in flight, so a job that fails
  // (or finishes) while someone's looking at it updates on its own instead
  // of needing a manual "Refresh status" click. Stops itself the moment
  // the status is 'draft' or terminal - depends on id/status specifically
  // (not the whole selectedJob object, which refreshStatus replaces on
  // every poll) so the interval isn't torn down and rebuilt every 15s for
  // no reason.
  useEffect(() => {
    if (!selectedJob || selectedJob.status === 'draft' || TERMINAL_STATES.includes(selectedJob.status)) return undefined;
    const interval = setInterval(() => refreshStatus(selectedJob.id), 15000);
    return () => clearInterval(interval);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedJob?.id, selectedJob?.status]);

  // A log is read when its section is opened and when the job's state changes
  // (so the final lines, usually the actual error, are never missed). What is
  // already there stays on screen while the fresh copy loads.
  useEffect(() => {
    if (stdoutOpen) reloadLog('stdout', stdout !== null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stdoutOpen, selectedJobId, selectedStatus]);
  useEffect(() => {
    if (stderrOpen) reloadLog('stderr', stderrText !== null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stderrOpen, selectedJobId, selectedStatus]);

  // Live logs: while a log section is open on a job that's still in flight,
  // keep re-reading it (silently - see loadTextFile).
  const jobInFlight = !!selectedJob && selectedJob.status !== 'draft' && !TERMINAL_STATES.includes(selectedJob.status);
  useEffect(() => {
    if (!jobInFlight || !(stdoutOpen || stderrOpen)) return undefined;
    const interval = setInterval(() => {
      if (stdoutOpen) reloadLog('stdout', true);
      if (stderrOpen) reloadLog('stderr', true);
    }, LOG_POLL_MS);
    return () => clearInterval(interval);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedJobId, jobInFlight, stdoutOpen, stderrOpen]);

  // Puts the saved view back on mount: reopens the job that was open (a job
  // deleted since just leaves the list, quietly). Straight after a submit,
  // another open job is set aside so the submitted one is seen.
  useEffect(() => {
    const view = viewAfterSubmit(savedView, submitted, tabProjectId);
    if (submitted) onSubmittedShown();
    if (view && view.jobId) viewJob(view.jobId, true);
    else setViewRestored(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // A link to one job opens it once its project is the one shown, also when
  // this tab is already open. It wins over the saved view.
  useEffect(() => {
    if (!linked || !jobBelongsToTab({ project_id: linked.projectId }, selection)) return;
    onLinkedShown();
    if (linked.jobId !== selectedIdRef.current) viewJob(linked.jobId, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linked, tabProjectId]);
  // A job that has since moved to another project belongs under that tab.
  useEffect(() => {
    if (selectedJob && !jobBelongsToTab(selectedJob, selection)) setSelectedJob(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedJob, tabProjectId]);
  // Saves what is open as it changes.
  useEffect(() => {
    if (!viewRestored) return;
    if (selectedJobId) setSavedView({ jobId: selectedJobId });
    else if (!detailLoading) setSavedView(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewRestored, selectedJobId, detailLoading]);

  // List view: keep it fresh while something is queued or with Slurm - see
  // QUEUE_POLL_MS. Each read also nudges the backend to send the next queued
  // job once a running one has ended.
  const listNeedsPolling = !selectedJob && jobs.some(j => j.status === 'queued'
    || (j.slurm_job_id && j.status !== 'draft' && !TERMINAL_STATES.includes(j.status)));
  useEffect(() => {
    if (!listNeedsPolling) return undefined;
    const timer = setInterval(() => {
      api.get('/abcfold/jobs')
        .then(res => { setJobs(res.data); refreshJobsNeedingStatus(res.data); })
        .catch(() => {});
    }, QUEUE_POLL_MS);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listNeedsPolling, api]);

  // Detail view of a queued job: its place in line changes, and one day it is
  // sent - at which point the page switches to the live status.
  const openJobQueued = !!selectedJob && selectedJob.status === 'queued';
  useEffect(() => {
    if (!openJobQueued) return undefined;
    const id = selectedJobId;
    const timer = setInterval(() => {
      api.get(`/abcfold/jobs/${id}`)
        .then(res => {
          if (selectedIdRef.current !== id) return;
          setSelectedJob(res.data);
          setJobs(current => current.map(j => (j.id === id ? { ...j, status: res.data.status, queue_position: res.data.queue_position } : j)));
          if (res.data.status !== 'queued' && res.data.slurm_job_id) {
            refreshStatus(id);
            refreshFiles(id);
          }
        })
        .catch(() => {});
    }, QUEUE_POLL_MS);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openJobQueued, selectedJobId, api]);

  // restoring: the job comes from a saved view, not a click - if it is gone
  // (or cannot be read) the list is shown without an error.
  function viewJob(id, restoring = false) {
    setDetailLoading(true);
    setParamsError('');
    setRerunError('');
    setConfirmingDelete(false);
    setDeleteError('');
    setStatusInfo(null);
    setStdout(null);
    setStdoutError('');
    setStderrText(null);
    setStderrError('');
    setFiles([]);
    setMsaInfo(null);
    setMsaError('');
    setReportUrl(null);
    setReportError('');
    // The job being opened is the one every late answer is checked against.
    selectedIdRef.current = id;
    api.get(`/abcfold/jobs/${id}`)
      .then(res => {
        if (selectedIdRef.current !== id) return;
        setSelectedJob(res.data);
        if (res.data.slurm_job_id) {
          refreshStatus(id);
          refreshFiles(id);
        }
      })
      .catch(err => {
        if (!restoring) setError(err.message);
      })
      .finally(() => {
        setDetailLoading(false);
        if (restoring) setViewRestored(true);
      });
  }

  // Reads a job's own job.json back (written by submitJobToSlurm() next to
  // submit.sh/the input JSON - see abcfoldRoutes.js) via the same generic
  // download route everything else in this tab already uses. Not gated on
  // slurm_job_id having ever been set - a job stuck in 'draft' because the
  // Slurm call itself failed can still have a real job.json on disk from
  // before that call. A 404 (job predates this feature, or never got far
  // enough to write it) resolves { status: 'not_found' } rather than
  // rejecting - that's a legitimate, expected outcome the Run tab needs to
  // show a real "couldn't restore, fill in manually" message for, not
  // silence. A genuine failure (network error, 500, anything that isn't
  // "this file doesn't exist") still rejects, so it surfaces through
  // paramsError below instead of being mistaken for "nothing to restore".
  function loadJobParams(id, job = selectedJob) {
    // A queued job has not been written to disk yet (that happens when it is
    // sent), so there is no job.json - its parameters are on the row itself.
    const kept = job && job.id === id ? job : null;
    if (kept && kept.status === 'queued' && kept.run_params) return Promise.resolve(keptParams(kept));
    return api.get(`/abcfold/jobs/${id}/download`, { params: { file: 'job.json' }, responseType: 'text' })
      .then(res => {
        try {
          return { status: 'found', params: JSON.parse(res.data) };
        } catch (parseErr) {
          return { status: 'not_found' };
        }
      })
      .catch(err => {
        if (err.response?.status === 404) return keptParams(kept);
        throw err;
      });
  }

  function handleResubmit() {
    setParamsLoading(true);
    setParamsError('');
    const id = selectedJob.id;
    loadJobParams(id)
      .then(result => onEditJob(result, id))
      .catch(err => setParamsError(err.response?.data?.message || err.message))
      .finally(() => setParamsLoading(false));
  }

  function handleClone() {
    setParamsLoading(true);
    setParamsError('');
    loadJobParams(selectedJob.id)
      .then(result => onCloneJob(result))
      .catch(err => setParamsError(err.response?.data?.message || err.message))
      .finally(() => setParamsLoading(false));
  }

  // Rerun: same job, same parameters, immediately - no Run tab detour at
  // all, unlike Resubmit. Only possible when job.json actually exists
  // (loadJobParams's 'found' case) - there's nothing to instantly rerun
  // with otherwise (a job predating this module's job.json feature, e.g.),
  // and that's a real, honest limitation, not a bug to work around.
  function handleRerun() {
    if (selection && !selection.canCreate) return;
    setRerunning(true);
    setRerunError('');
    const id = selectedJob.id;
    loadJobParams(id)
      .then(result => {
        if (result.status === 'not_found') {
          setRerunError('No saved parameters to rerun with — use Resubmit instead.');
          return null;
        }
        // Stale tab caches: this overwrites the same job's own folder, so
        // its previous run's stdout/stderr/report must not linger - same
        // reasoning as Resubmit's own folder-wipe on the backend side.
        setStdout(null);
        setStdoutError('');
        setStderrText(null);
        setStderrError('');
        setReportUrl(null);
        setReportError('');
        return api.post(`/abcfold/jobs/${id}/submit`, { ...result.params, projectId: (selection && selection.projectId) || undefined });
      })
      .then(res => {
        if (!res) return;
        setSelectedJob(res.data);
        setJobs(current => current.map(j => (j.id === res.data.id ? { ...j, status: res.data.status } : j)));
        refreshStatus(res.data.id);
        refreshFiles(res.data.id);
      })
      .catch(err => setRerunError(err.response?.data?.message || err.response?.data?.error || err.message))
      .finally(() => setRerunning(false));
  }

  // Cancels a job. pendingOnly ("Cancel not running"): a job that has already
  // started keeps running. Otherwise ("Cancel all including running") a
  // running job is stopped too. A cancelled job becomes CANCELLED (resubmit /
  // clone / delete work as for any finished job).
  const [cancelling, setCancelling] = useState('');
  const [cancelError, setCancelError] = useState('');
  const [cancelNote, setCancelNote] = useState('');
  function handleCancel(pendingOnly) {
    setCancelling(pendingOnly ? 'pending' : 'all');
    setCancelError('');
    setCancelNote('');
    const id = selectedJob.id;
    api.post(`/abcfold/jobs/${id}/cancel`, { pendingOnly })
      .then(res => {
        const { cancelled, started, ...job } = res.data;
        setSelectedJob(job);
        setJobs(current => current.map(j => (j.id === id ? { ...j, ...job } : j)));
        if (cancelled === false && started) setCancelNote('This job had already started, so it keeps running.');
      })
      .catch(err => {
        setCancelError(err.response?.data?.message || err.response?.data?.error || err.message);
        // 409: it was sent or has ended in the meantime - show what it is now.
        if (err.response?.status === 409) viewJob(id);
      })
      .finally(() => setCancelling(''));
  }

  function handleDelete() {
    setDeleting(true);
    setDeleteError('');
    const id = selectedJob.id;
    api.delete(`/abcfold/jobs/${id}`)
      .then(() => { setSelectedJob(null); loadJobs(); })
      .catch(err => {
        setConfirmingDelete(false);
        setDeleteError(err.response?.data?.message || err.response?.data?.error || err.message);
        // 409 means this detail view's own cached status is stale - the
        // job actually started running again since it was last checked.
        // Refresh so the badge (and the isDraft/isTerminal gate that
        // showed the Delete button at all) catch up to reality.
        if (err.response?.status === 409) refreshStatus(id);
      })
      .finally(() => setDeleting(false));
  }

  // Resubmit and Delete on a card, without opening the job. One job at a time;
  // what went wrong is said on its card. The list's own "failed" reason and
  // state are re-read afterwards, from the server.
  const [cardBusy, setCardBusy] = useState(null);
  const [cardConfirm, setCardConfirm] = useState(null);
  const [cardError, setCardError] = useState(null);

  function reloadCards() {
    return api.get('/abcfold/jobs')
      .then(res => { setJobs(res.data); refreshJobsNeedingStatus(res.data); })
      .catch(() => {});
  }

  function cardAction(id, run) {
    setCardBusy(id);
    setCardError(null);
    run()
      .catch(err => setCardError({ id, text: err.response?.data?.message || err.response?.data?.error || err.message }))
      .then(reloadCards)
      .finally(() => { setCardBusy(null); setCardConfirm(null); });
  }

  // The same inputs again; the server builds the script anew, so it uses the
  // folders and settings as they are now.
  function resubmitCard(job) {
    cardAction(job.id, () => api.get(`/abcfold/jobs/${job.id}`)
      .then(res => loadJobParams(job.id, res.data))
      .then(result => {
        if (result.status !== 'found') throw new Error('No saved inputs for this job: open it and use Resubmit.');
        return api.post(`/abcfold/jobs/${job.id}/submit`, { ...result.params, projectId: (selection && selection.projectId) || undefined });
      }));
  }

  function deleteCard(job) {
    cardAction(job.id, () => api.delete(`/abcfold/jobs/${job.id}`));
  }

  // Changing a job is its maker's, or an administrator's or developer's; the
  // rest of the project reads it.
  function mayChange(job) {
    return staff || job.mine !== false;
  }

  // The buttons sit inside a clickable card: their clicks and keys stay theirs.
  function cardActions(job) {
    const offerResubmit = mayChange(job) && canSend && needsResubmit(job.status);
    // a job with Slurm cannot be removed: nothing here can stop it
    const offerDelete = mayChange(job) && canDelete && (job.status === 'draft' || job.status === 'queued' || TERMINAL_STATES.includes(job.status));
    if (!offerResubmit && !offerDelete) return null;
    const busy = cardBusy !== null;
    const blocked = Boolean(selection && !selection.canCreate);
    return (
      <div className={styles.cardActions} onClick={e => e.stopPropagation()} onKeyDown={e => e.stopPropagation()}>
        {offerResubmit && (
          <button
            type="button"
            className={`mff-btn mff-btn-small ${styles.refreshButton}`}
            onClick={() => resubmitCard(job)}
            disabled={busy || blocked}
            title={blocked ? selection.reason || undefined : undefined}
          >
            {cardBusy === job.id && cardConfirm !== job.id ? 'Resubmitting...' : 'Resubmit'}
          </button>
        )}
        {offerDelete && (cardConfirm === job.id ? (
          <>
            <button type="button" className={`mff-btn mff-btn-danger mff-btn-small ${styles.dangerButton}`} onClick={() => deleteCard(job)} disabled={busy}>
              {cardBusy === job.id ? 'Deleting...' : `Delete J${job.job_number} permanently`}
            </button>
            <button type="button" className={`mff-btn mff-btn-small ${styles.refreshButton}`} onClick={() => setCardConfirm(null)} disabled={busy}>Keep it</button>
          </>
        ) : (
          <button type="button" className={`mff-btn mff-btn-small ${styles.refreshButton}`} onClick={() => setCardConfirm(job.id)} disabled={busy}>Delete</button>
        ))}
      </div>
    );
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

  // "Download all": the whole job folder as one zip. The archive is streamed
  // by the backend and saved by the browser's own download (an ordinary link),
  // not fetched through axios into memory - outputs can be gigabytes. The link
  // carries a short-lived ticket (the Authorization header cannot ride on a
  // plain link) that the backend only hands out after the same checks as the
  // single-file downloads. The link is probed first so a wrong address says so
  // instead of landing a JSON error page in the downloads folder.
  function downloadAll() {
    const id = selectedJob.id;
    setDownloadingAll(true);
    setDownloadAllError('');
    api.post(`/abcfold/jobs/${id}/download-ticket`)
      .then(res => {
        const ticketUrl = res.request?.responseURL
          || `${(api.defaults.baseURL || '').replace(/\/$/, '')}/abcfold/jobs/${id}/download-ticket`;
        const url = `${ticketUrl.replace(/\/download-ticket$/, '')}/download-all/${res.data.ticket}`;
        return fetch(url, { method: 'HEAD' }).then(probe => {
          if (!probe.ok) {
            const shown = url.replace(/\/download-all\/[0-9a-f]+$/, '/download-all/…');
            throw new Error(`${shown} returned ${probe.status}`);
          }
          const a = document.createElement('a');
          a.href = url;
          a.download = '';
          document.body.appendChild(a);
          a.click();
          a.remove();
        });
      })
      .catch(err => setDownloadAllError(`Could not start the download: ${err.response?.data?.message || err.response?.data?.error || err.message}`))
      .finally(() => setDownloadingAll(false));
  }

  // One status-grid row for a Slurm timestamp, or nothing when there's no
  // usable value (see slurmTimes.js).
  function timeRow(label, value) {
    const text = coreApi.dates.formatDateTime(momentOf(value));
    return text ? <><dt>{label}</dt><dd>{text}</dd></> : null;
  }

  // Shared by the stdout/stderr sections. text === null means "never loaded";
  // '' means loaded and genuinely empty. "Loading..." only shows while
  // there's nothing to show yet - a refresh keeps the current content on
  // screen, and a failed refresh is shown above it rather than replacing it.
  function renderLog(tab, text, isLoading, errorMsg, emptyMsg) {
    return (
      <>
        <button
          type="button"
          className={`mff-btn mff-btn-small ${styles.refreshButton}`}
          onClick={() => reloadLog(tab, false)}
          disabled={isLoading}
        >
          {isLoading ? 'Refreshing...' : 'Refresh'}
        </button>
        {jobInFlight && <span className="mff-hint"> live — updates every {LOG_POLL_MS / 1000}s</span>}
        {errorMsg && <p className={`mff-danger-text ${styles.fieldError}`}>{errorMsg}</p>}
        {text === null
          ? (isLoading ? <p className="mff-loading">Loading...</p> : null)
          : (text === '' ? <p className="mff-empty">{emptyMsg}</p> : <coreApi.ui.LogViewer text={text} maxLines={5000} />)}
      </>
    );
  }

  function statusBadge(status, queuePosition) {
    return (
      <span className={`mff-chip mff-chip-${STATUS_TONES[status] || STATUS_TONES.draft}`}>
        {status === 'queued' && queuePosition ? `queued · ${queuePosition}` : status}
      </span>
    );
  }

  // What is inside one open section.
  function sectionBody(key) {
    if (key === 'script') return <pre className="mff-pre">{selectedJob.sbatch_script}</pre>;
    if (key === 'stdout') {
      return renderLog('stdout', stdout, stdoutLoading, stdoutError, jobInFlight ? 'No output yet.' : 'Nothing was written to stdout.');
    }
    if (key === 'stderr') {
      return renderLog('stderr', stderrText, stderrLoading, stderrError, jobInFlight ? 'No error output yet.' : 'Nothing was written to stderr.');
    }
    if (key === 'report') return reportBody();
    if (key === 'definition') {
      return (
        <>
          <h5>Input JSON</h5>
          <pre className="mff-pre">{selectedJob.input_json}</pre>
          <h5>abcfold command</h5>
          <pre className="mff-pre">{selectedJob.abcfold_command}</pre>
        </>
      );
    }
    if (key === 'msa') return <MsaSources coreApi={coreApi} info={msaInfo} error={msaError} />;
    return filesBody();
  }

  function reportBody() {
    if (reportUrl) {
      return (
        <>
          <p className="mff-hint">
            Showing <code>output/index.html</code> — {reportUrl.replace(/\/report\/[0-9a-f]+\//, '/report/…/')} —{' '}
            <a href={reportUrl} target="_blank" rel="noopener noreferrer">open in a new tab</a>
          </p>
          <iframe className={styles.reportFrame} src={reportUrl} sandbox="allow-scripts allow-popups allow-downloads" title="ABCFold report" />
        </>
      );
    }
    if (reportLoading || filesLoading) return <p className="mff-loading">Loading...</p>;
    if (reportError === 'none') {
      let why = 'ABCFold did not write a report for this job (it only writes one when at least one model produced a structure). Check stdout and stderr.';
      if (jobInFlight) why = 'No report yet — ABCFold writes it when the job finishes.';
      else if (reportSkipped) why = 'No report: this job was run with "Skip visualizations" ticked, so ABCFold did not create one. Use Resubmit, untick it, and run again.';
      return <p className="mff-empty">{why}</p>;
    }
    if (reportError) return <p className={`mff-danger-text ${styles.fieldError}`}>{reportError}</p>;
    return <p className="mff-empty">No report found for this job.</p>;
  }

  function filesBody() {
    if (filesError) return <p className={`mff-danger-text ${styles.fieldError}`}>{filesError}</p>;
    if (filesLoading) return <p className="mff-loading">Loading...</p>;
    if (files.length === 0) return <p className="mff-empty">No files yet.</p>;
    return (
      <>
        {unreadable > 0 && (
          <p className={`mff-danger-text ${styles.fieldError}`}>
            {unreadable === 1 ? 'One file or folder' : `${unreadable} files or folders`} of this job cannot be read by the
            server, so {unreadable === 1 ? 'it is' : 'they are'} not listed or included in Download all. You can still open{' '}
            {unreadable === 1 ? 'it' : 'them'} in the job folder.
          </p>
        )}
        <div className={styles.downloadAllRow}>
          <button type="button" className={`mff-btn mff-btn-primary ${styles.submitButton}`} onClick={downloadAll} disabled={downloadingAll}>
            {downloadingAll ? 'Preparing...' : 'Download all'}
          </button>
          <span className="mff-hint"> every file of this job as one zip, folders kept</span>
          {downloadAllError && <p className={`mff-danger-text ${styles.fieldError}`}>{downloadAllError}</p>}
        </div>
        <ul className={styles.fileList}>
          {files.map(f => (
            <li key={f}>
              <span>{f}</span>
              <button type="button" className="mff-btn mff-btn-primary mff-btn-small" onClick={() => downloadFile(f)}>Download</button>
            </li>
          ))}
        </ul>
      </>
    );
  }

  // One block of the detail view: its heading opens and closes it with a click.
  function section({ key, label }, body) {
    const open = isOpen(key);
    return (
      <section key={key} className={styles.section}>
        <button type="button" className={styles.sectionHeader} aria-expanded={open} onClick={() => toggleSection(key)}>
          <span aria-hidden="true">{open ? '▾' : '▸'}</span> {label}
        </button>
        {open && <div className={styles.sectionBody}>{body}</div>}
      </section>
    );
  }

  if (selectedJob) {
    const isDraft = selectedJob.status === 'draft';
    const isQueued = selectedJob.status === 'queued';
    const isTerminal = TERMINAL_STATES.includes(selectedJob.status);
    // Has it ever been with Slurm? A queued job has not, nor has one that was
    // cancelled while queued - there is no Slurm status to show for those.
    const sent = !!selectedJob.slurm_job_id;
    // Finished, the folder listing has genuinely loaded (it always contains
    // at least submit.sh), and neither Slurm log is in it - see the banner
    // below. files.length > 0 matters: before the listing arrives it's [].
    const neverStarted = isTerminal && !filesLoading && !filesError && files.length > 0
      && !files.includes('slurm.out') && !files.includes('slurm.err');
    // Why a finished-badly job failed: the last lines of its slurm.err plus
    // Slurm's exit code (stored by the backend; the live status refresh
    // carries the newest). A job that failed to even reach Slurm ('draft')
    // keeps the submit error here too.
    const failedBadly = isDraft || (isTerminal && selectedJob.status !== 'COMPLETED');
    const failureText = failedBadly ? ((statusInfo && statusInfo.failureReason) || selectedJob.failure_reason || '') : '';
    const failureExitCode = (statusInfo && statusInfo.exitCode !== undefined && statusInfo.exitCode !== null)
      ? statusInfo.exitCode
      : selectedJob.exit_code;
    // someone else's job in a shared project is for reading (and cloning)
    const changeable = mayChange(selectedJob);
    const mayEdit = changeable && onEditJob;
    const maySend = changeable && canSend;
    // Two buttons, no question asked: the first leaves a job that has already
    // started alone, the second stops it as well.
    const cancelButtons = (
      <>
        <button type="button" className={`mff-btn mff-btn-danger mff-btn-small ${styles.dangerButton}`} onClick={() => handleCancel(true)} disabled={Boolean(cancelling)}>
          {cancelling === 'pending' ? 'Cancelling...' : 'Cancel not running'}
        </button>
        <button type="button" className={`mff-btn mff-btn-danger mff-btn-small ${styles.dangerButton}`} onClick={() => handleCancel(false)} disabled={Boolean(cancelling)}>
          {cancelling === 'all' ? 'Cancelling...' : 'Cancel all including running'}
        </button>
      </>
    );
    const mayDelete = changeable && canDelete;
    return (
      <div className={styles.detail}>
        <button type="button" className={`mff-btn mff-btn-small ${styles.backButton}`} onClick={() => { selectedIdRef.current = null; setSelectedJob(null); }}>&larr; Back to list</button>
        <h4>{`J${selectedJob.job_number} — ${selectedJob.name}`} <HelpIcon module="abcfold" page="results" anchor="results" label="Jobs" /></h4>
        {selectedJob.owner_name && <p className="mff-hint">Owner: {selectedJob.owner_name}</p>}
        {statusBadge(selectedJob.status, selectedJob.queue_position)}
        <HelpTip module="abcfold" tab="results" tipKey="status" anchor="results" />
        <p className="mff-hint">
          <HelpTip module="abcfold" tab="results" tipKey="project">Project</HelpTip>: {projectLabel((jobs.find(j => j.id === selectedJob.id) || {}).project)}
        </p>
        {copiesLabel(selectedJob) && <p className="mff-hint">{copiesLabel(selectedJob)}</p>}
        {selectedJob.run_name && selectedJob.run_name !== selectedJob.name && (
          // The name typed above is what this app shows; AlphaFold 3 names
          // its own output folder after the cleaned-up form, which is what
          // the job actually ran under (see backend/services/runName.js).
          <p className="mff-hint">Run as <code>{selectedJob.run_name}</code> (the name cleaned up the way AlphaFold 3 names its output).</p>
        )}

        {isQueued && (
          <div className="mff-box">
            <strong>
              <HelpTip module="abcfold" tab="results" tipKey="queue_position" anchor="queue">
                Queued{selectedJob.queue_position
                  ? ` — place ${selectedJob.queue_position} in ${selectedJob.mine === false ? 'its owner\'s' : 'your'} queue`
                  : ''}
              </HelpTip>
            </strong>
            {' '}<HelpIcon module="abcfold" page="results" anchor="queue" label="Waiting jobs" />
            {!changeable ? (
              <p className="mff-hint">It is sent automatically when its owner&apos;s turn comes.</p>
            ) : (
              <p className="mff-hint">
                Only a few of your jobs are with Slurm at a time. This one is sent automatically, oldest first, once
                one of them has ended, even if you have closed ABCFold or your browser. You can {mayEdit ? 'edit or cancel' : 'cancel'}{' '}
                it until it is sent.
              </p>
            )}
            {selectedJob.failure_reason && <p className={`mff-danger-text ${styles.fieldError}`}>{selectedJob.failure_reason}</p>}
          </div>
        )}

        {sent && (
          <>
            <button type="button" className={`mff-btn mff-btn-small ${styles.refreshButton}`} onClick={() => refreshStatus(selectedJob.id)} disabled={statusLoading}>
              {statusLoading ? 'Refreshing...' : 'Refresh status'}
            </button>
            {statusError && <p className={`mff-danger-text ${styles.fieldError}`}>{statusError}</p>}
            {statusInfo && (
              <dl className="mff-facts">
                <dt>State</dt><dd>{statusInfo.state}</dd>
                {statusInfo.reason && <><dt>Reason</dt><dd>{statusInfo.reason}</dd></>}
                {statusInfo.exitCode !== undefined && <><dt>Exit code</dt><dd>{statusInfo.exitCode}</dd></>}
                {timeRow('Submitted', statusInfo.submittedAt)}
                {timeRow('Started', statusInfo.startedAt)}
                {timeRow('Ended', statusInfo.endedAt)}
              </dl>
            )}
            {failureText && (
              <div className={styles.failureBox}>
                <strong>{!sent && selectedJob.status === 'CANCELLED' ? 'Cancelled' : 'Why it failed'}</strong>
                {' '}<HelpIcon module="abcfold" page="faq" anchor="failed" label="My job failed" />
                {failureExitCode !== null && failureExitCode !== undefined && failureExitCode !== '' && (
                  <span> — Slurm exit code {String(failureExitCode)}</span>
                )}
                <pre className={styles.failureText}>{failureText}</pre>
              </div>
            )}
            {neverStarted && (
              // A job that actually ran always leaves slurm.out and slurm.err
              // in its folder (Slurm opens both before it starts the script).
              // Neither exists here although the folder listing has loaded -
              // so the script never started and there is no log to wait for;
              // stdout/stderr would otherwise just say "No output
              // yet." and leave no clue why.
              <p className="mff-error">
                Slurm ended this job without ever starting its script: no slurm.out or slurm.err was
                created, so there is no log to show. Slurm reported {selectedJob.status}
                {statusInfo && statusInfo.exitCode !== undefined ? `, exit code ${statusInfo.exitCode}` : ''}
                {statusInfo && statusInfo.reason && statusInfo.reason !== 'None' ? `, reason ${statusInfo.reason}` : ''}.
              </p>
            )}
          </>
        )}

        {(isDraft || isTerminal) && (
          <p className="mff-warning">
            {isDraft ? 'This job failed to submit to Slurm.' : `This job has finished (${selectedJob.status}).`}
            {changeable && !canSend && ' You can only read this page: running it again needs write access.'}
            {selectedJob.mine === false && (changeable
              ? ' This is another user\'s job: resubmitting runs it again as theirs.'
              : ' This is another user\'s job: you can see its results, and Clone makes one of your own.')}
            {maySend && (
              <>
                {' '}{mayEdit && 'Resubmit and Clone both go to the Run tab to review or edit first; '}Rerun runs it again
                immediately, unchanged.
                {selection && !selection.canCreate && ` Rerun is off here${selection.reason ? ` (${selection.reason})` : ''}: ${onEditJob ? 'use Resubmit or Clone, then choose' : 'choose'} a project you can write.`}
              </>
            )}
          </p>
        )}

        <div className={styles.actionRow}>
          <HelpIcon module="abcfold" page="results" anchor="again" label="Running a job again" />
          {isQueued && (
            <>
              {mayEdit && (
                <button type="button" className={`mff-btn mff-btn-primary ${styles.submitButton}`} onClick={handleResubmit} disabled={paramsLoading}>
                  {paramsLoading ? 'Loading...' : 'Edit'}
                </button>
              )}
              {maySend && cancelButtons}
            </>
          )}
          {sent && !isTerminal && maySend && cancelButtons}
          {(isDraft || isTerminal) && (
            <>
              {mayEdit && (
                <button type="button" className={`mff-btn mff-btn-primary ${styles.submitButton}`} onClick={handleResubmit} disabled={paramsLoading}>
                  {paramsLoading ? 'Loading...' : 'Resubmit'}
                </button>
              )}
              {maySend && (
                <button
                  type="button"
                  className={`mff-btn mff-btn-small ${styles.refreshButton}`}
                  onClick={handleRerun}
                  disabled={rerunning || Boolean(selection && !selection.canCreate)}
                  title={selection && !selection.canCreate ? selection.reason || undefined : undefined}
                >
                  {rerunning ? 'Rerunning...' : 'Rerun'}
                </button>
              )}
            </>
          )}
          {onCloneJob && (
            <button type="button" className={`mff-btn mff-btn-small ${styles.refreshButton}`} onClick={handleClone} disabled={paramsLoading}>
              {paramsLoading ? 'Loading...' : 'Clone'}
            </button>
          )}
          {(isDraft || isTerminal) && onGoToSetup && (
            <button type="button" className={`mff-btn mff-btn-small ${styles.refreshButton}`} onClick={onGoToSetup}>
              Go to Setup
            </button>
          )}
          {(isDraft || isTerminal) && mayDelete && (
            confirmingDelete ? (
              <>
                <button type="button" className={`mff-btn mff-btn-danger mff-btn-small ${styles.dangerButton}`} onClick={handleDelete} disabled={deleting}>
                  {deleting ? 'Deleting...' : `Really delete J${selectedJob.job_number}?`}
                </button>
                <button type="button" className={`mff-btn mff-btn-small ${styles.refreshButton}`} onClick={() => setConfirmingDelete(false)} disabled={deleting}>
                  Cancel
                </button>
              </>
            ) : (
              <button type="button" className={`mff-btn mff-btn-small ${styles.refreshButton}`} onClick={() => setConfirmingDelete(true)}>
                Delete
              </button>
            )
          )}
        </div>

        {paramsError && <p className={`mff-danger-text ${styles.fieldError}`}>{paramsError}</p>}
        {rerunError && <p className={`mff-danger-text ${styles.fieldError}`}>{rerunError}</p>}
        {deleteError && <p className={`mff-danger-text ${styles.fieldError}`}>{deleteError}</p>}
        {cancelError && <p className={`mff-danger-text ${styles.fieldError}`}>{cancelError}</p>}
        {cancelNote && <p className="mff-hint">{cancelNote}</p>}

        <HelpIcon module="abcfold" page="results" anchor="job-tabs" label="Looking inside a job" />
        {SECTIONS.map(item => section(item, isOpen(item.key) && sectionBody(item.key)))}
      </div>
    );
  }

  if (loading) return <div className="mff-loading">Loading...</div>;
  if (error) return <div className="mff-error">{error}</div>;

  const inProject = jobs.some(j => jobBelongsToTab(j, selection));

  return (
    <div>
      {!inProject ? (
        <p className="mff-empty">{!selection || !selection.projectId ? 'No jobs yet — create one in the Run tab.' : 'No jobs in this project.'}
          {' '}<HelpIcon module="abcfold" page="results" anchor="results" label="Jobs" /></p>
      ) : (
        <>
        <coreApi.ui.SearchBox search={search} placeholder="Search jobs" />
        {search.rows.length === 0 && <p className="mff-empty">No job matches the search.</p>}
        <div className={styles.cardGrid}>
          {search.rows.map(job => (
            <div
              key={job.id}
              className={styles.card}
              role="button"
              tabIndex={0}
              onClick={() => viewJob(job.id)}
              onKeyDown={e => { if (e.key === 'Enter') viewJob(job.id); }}
            >
              <div className={styles.cardTitle}>{`J${job.job_number} — ${job.name}`}</div>
              {statusBadge(job.status, job.queue_position)}
              {job.failure_reason && job.status !== 'COMPLETED' && (
                <div className={styles.cardFailure} title={job.failure_reason}>
                  {job.failure_reason.split('\n').pop()}
                </div>
              )}
              {job.owner_name && <div className={styles.cardMeta}>Owner: {job.owner_name}</div>}
              <div className={styles.cardMeta}>{projectLabel(job.project)}</div>
              <div className={styles.cardMeta}>{modelNames(job.models_selected)}</div>
              {copiesLabel(job) && <div className={styles.cardMeta}>{copiesLabel(job)}</div>}
              <div className={styles.cardMeta}>{coreApi.dates.formatDateTime(momentOf(job.created_at))}</div>
              {cardError && cardError.id === job.id && <div className={styles.cardFailure} role="alert">{cardError.text}</div>}
              {cardActions(job)}
            </div>
          ))}
        </div>
        </>
      )}
      {detailLoading && <p className="mff-loading">Loading...</p>}
    </div>
  );
}

export default ResultsTab;
