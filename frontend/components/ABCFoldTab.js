// Top-level component registered via registerDashboardTab in ../index.js.
// coreApi renders whatever gets registered as `<entry.component />` with
// zero props and no routing - so Setup/Run/Results switching below is
// plain React state, not real routes.
//
// No page-level heading here on purpose: this already renders as a
// labeled tab inside Dashboard's own tab bar (manifest.label, "ABCFold"),
// plus a matching sidebar button (sidebarEntry: true) - core's module UI
// guide is explicit that a module shouldn't add a second title on top of
// either.
//
// Who sees this module and which of its tabs is core's call alone, never
// this module's: coreApi.useModuleAccess answers for the logged-in user
// (see docs/MFF-Core_module-core-api.md), against the pages declared in
// module.manifest.json. Admins set it in core's Access screen.
import React, { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { usePageState } from '../usePageState';
import { Help } from '../help';
import SetupTab from './SetupTab';
import RunTab from './RunTab';
import ResultsTab from './ResultsTab';
import DatabasesTab from './DatabasesTab';
import manifest from '../../module.manifest.json';
import styles from '../styles/ABCFoldTab.module.css';

const TABS = [
  { key: 'setup', label: 'Setup', component: SetupTab },
  { key: 'run', label: 'Run', component: RunTab },
  { key: 'results', label: 'Results', component: ResultsTab },
  { key: 'databases', label: 'Genetic databases', component: DatabasesTab }
];

function ABCFoldTab({ coreApi }) {
  // pages is null when nothing is restricted (every declared tab shows),
  // otherwise the page keys this user may see.
  const access = coreApi.useModuleAccess(manifest.id);
  const { loading, visible, pages } = access;
  // Which tab is open, remembered per user across leaving the page and reloads
  // (see usePageState.js). A saved tab this user can no longer see falls back
  // to the default below.
  const [activeTab, setActiveTab] = usePageState(coreApi, 'tab', null, v => v === null || TABS.some(t => t.key === v));
  // Run tab prefill, and which job (if any) it's editing in place - see
  // ResultsTab.js's Resubmit/Clone actions and RunTab.js's own prefill/
  // editingJobId props. null editingJobId with a non-null prefill is
  // Clone (pre-filled, but still creates a brand new job on submit).
  // runPrefillStatus distinguishes a real restore ('found') from "asked to
  // restore, but this job predates saved parameters" ('not_found') from
  // "no restore was attempted at all, ordinary fresh Run tab" (null) - the
  // three need different (or no) banners in RunTab.js, not the silence a
  // bare nullable prefill value used to produce either way.
  const [runPrefill, setRunPrefill] = useState(null);
  const [runPrefillStatus, setRunPrefillStatus] = useState(null);
  // Set between a submit on the Run tab and the Results tab showing it, so
  // saved Results state cannot hide the new job (see projectView.js).
  const [submitted, setSubmitted] = useState(null);
  // Which job the Run tab is re-running in place. Remembered with the Run
  // tab's own saved draft: after a reload the form is still that edit, not a
  // new job (the fields themselves are the Run tab's saved draft).
  const [editingJobId, setEditingJobId] = usePageState(coreApi, 'run.editingJobId', null, v => v === null || Number.isFinite(Number(v)));

  // A link to one job (the daily report's): ?job=<id>. It is taken out of the
  // address once read, so a reload does not jump back to that job.
  const [searchParams, setSearchParams] = useSearchParams();
  const linkParam = searchParams.get('job');
  const [linked, setLinked] = useState(null); // { jobId, projectId } to open
  const [linkProject, setLinkProject] = useState(null); // the project chosen for it
  useEffect(() => {
    if (!linkParam) return;
    setSearchParams(previous => {
      const next = new URLSearchParams(previous);
      next.delete('job');
      return next;
    }, { replace: true });
    if (!/^\d+$/.test(linkParam)) return;
    setActiveTab('results');
    coreApi.api.get(`/abcfold/jobs/${linkParam}`)
      .then(res => {
        const projectId = res.data.project_id || null;
        setLinkProject(projectId);
        setLinked({ jobId: Number(linkParam), projectId });
      })
      .catch(() => {}); // gone, or not theirs to see: the list is shown
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linkParam]);

  if (loading) return <div className={styles.loading}>Loading...</div>;

  const visibleTabs = visible ? TABS.filter(tab => pages === null || pages.includes(tab.key)) : [];

  // Opens on Results (the tab people come back to most) whenever they can
  // see it; otherwise the first tab they do have.
  const currentTab = visibleTabs.find(t => t.key === activeTab)
    || visibleTabs.find(t => t.key === 'results')
    || visibleTabs[0];
  // Core normally doesn't mount a module it denies, but a failed lookup also
  // lands here (useModuleAccess fails closed). Say so instead of a blank page.
  if (!currentTab) return <div className={styles.loading}>No ABCFold pages are available to you.</div>;

  const ActiveComponent = currentTab.component;
  // One tab per project at the top of the page, drawn by core; the chosen one
  // is remembered per user. Everything below shows that project. Missing on a
  // core older than v0.1.227.
  const ProjectTabs = coreApi.ui && coreApi.ui.ProjectTabs;
  // RunTab and ResultsTab are the two tabs that need extra props, all for
  // the same reason: jumping to another tab is plain React state here, not
  // routing. RunTab needs to land on Results after creating/resubmitting a
  // job, plus whatever prefill/editingJobId Results handed it (if any).
  // ResultsTab needs a way back to Setup (e.g. to adjust resource/
  // environment settings), and a way to push a job's own parameters into
  // Run tab state before switching there (Resubmit edits that same job in
  // place, Clone always starts a new one - see RunTab.js's own handling of
  // editingJobId).
  // Results offers a way to another tab only to someone who has that tab:
  // without it the button would do nothing, and the server refuses its routes
  // (requirePage). Rerun and Cancel stay: their routes accept 'results'.
  const has = key => visibleTabs.some(t => t.key === key);
  // Whether this person may change things on a page, or only read it (core
  // v0.1.328; an older core has no levels). The server checks it again.
  const may = key => typeof access.canWrite !== 'function' || access.canWrite(key);
  // Resubmit, Rerun and Cancel are allowed from Run or Results.
  const maySend = may('run') || may('results');
  let extraProps = {};
  if (currentTab.key === 'setup' || currentTab.key === 'databases') {
    extraProps = { readOnly: !may(currentTab.key) };
  }
  if (currentTab.key === 'run') {
    extraProps = {
      prefill: runPrefill,
      prefillStatus: runPrefillStatus,
      editingJobId,
      readOnly: !(editingJobId ? maySend : may('run')),
      // The prefill is applied once; after that the Run tab's own saved draft
      // is the form (see RunTab.js).
      onPrefillApplied: () => {
        setRunPrefill(null);
        setRunPrefillStatus(null);
      },
      onEditingGone: () => setEditingJobId(null),
      onJobCreated: info => {
        setSubmitted(info);
        setRunPrefill(null);
        setRunPrefillStatus(null);
        setEditingJobId(null);
        setActiveTab('results');
      }
    };
  }
  if (currentTab.key === 'results') {
    extraProps = {
      onGoToSetup: has('setup') ? () => setActiveTab('setup') : undefined,
      submitted,
      onSubmittedShown: () => setSubmitted(null),
      linked,
      onLinkedShown: () => setLinked(null),
      // result is loadJobParams()'s own { status, params? } shape (see
      // ResultsTab.js) - passed straight through rather than unwrapped
      // here, so RunTab.js can tell "found" and "not_found" apart itself.
      canSend: maySend,
      canDelete: may('results'),
      onEditJob: has('run') && maySend ? (result, jobId) => {
        setRunPrefill(result.status === 'found' ? result.params : null);
        setRunPrefillStatus(result.status);
        setEditingJobId(jobId);
        setActiveTab('run');
      } : undefined,
      onCloneJob: has('run') && may('run') ? result => {
        setRunPrefill(result.status === 'found' ? result.params : null);
        setRunPrefillStatus(result.status);
        setEditingJobId(null);
        setActiveTab('run');
      } : undefined
    };
  }

  // A plain function, not a component: it must not use hooks.
  const renderPage = selection => (
    <div>
      <div className={styles.tabBar}>
        {visibleTabs.map(tab => (
          <button
            key={tab.key}
            type="button"
            className={tab.key === currentTab.key ? `${styles.tabButton} ${styles.tabButtonActive}` : styles.tabButton}
            onClick={() => setActiveTab(tab.key)}
          >
            {tab.label}
          </button>
        ))}
        <Help coreApi={coreApi} page="abcfold" anchor="project" label="ABCFold and projects" />
      </div>

      <div className={styles.content}>
        {currentTab.key === 'results' && selection && !selection.ready
          ? null // nothing project-specific until the tabs have loaded
          : (
            <ActiveComponent
              // Each project keeps its own Results view (the open job).
              key={currentTab.key === 'results' ? `results-${(selection && selection.projectId) || 0}` : currentTab.key}
              coreApi={coreApi}
              selection={selection}
              {...extraProps}
            />
          )}
      </div>
    </div>
  );

  if (!ProjectTabs) return renderPage(null);
  return (
    <ProjectTabs
      rememberAs={`${manifest.id}.main`}
      moduleId={manifest.id}
      // Its own choice, except after a link to a job: then that job's project,
      // and whatever is chosen from there.
      value={linkProject || undefined}
      onChange={id => { if (linkProject && id) setLinkProject(id); }}
    >
      {renderPage}
    </ProjectTabs>
  );
}

export default ABCFoldTab;
