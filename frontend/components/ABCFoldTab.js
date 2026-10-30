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
// Tab visibility is gated by GET /abcfold/page-access (see
// backend/routes/pageAccessRoutes.js): developers and administrators (the
// same two roles that route's PUT allows) always see every tab plus the
// Page Access tab itself; everyone else only sees tabs a role of theirs has
// been granted. The user's roles are coreApi.useRoles(userData).roles - a
// string[] spelled exactly as the role names Page Access stores (see "The
// current user's roles" in docs/MFF-Core_module-core-api.md). Who may open
// the module at all is core's call, not this module's.
import React, { useEffect, useState } from 'react';
import SetupTab from './SetupTab';
import RunTab from './RunTab';
import ResultsTab from './ResultsTab';
import PageAccessTab from './PageAccessTab';
import styles from '../styles/ABCFoldTab.module.css';

const TABS = [
  { key: 'setup', label: 'Setup', component: SetupTab },
  { key: 'run', label: 'Run', component: RunTab },
  { key: 'results', label: 'Results', component: ResultsTab }
];

function ABCFoldTab({ coreApi }) {
  const { api, useAuth, useRoles } = coreApi;
  const { userData } = useAuth();
  const { roles } = useRoles(userData);
  // access is GET /abcfold/page-access's { page_key: [role names] } grants.
  const [access, setAccess] = useState(null);
  const [activeTab, setActiveTab] = useState(null);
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
  const [editingJobId, setEditingJobId] = useState(null);

  useEffect(() => {
    api.get('/abcfold/page-access')
      .then(res => setAccess(res.data.access))
      .catch(() => setAccess({}));
  }, [api]);

  if (access === null) return <div className={styles.loading}>Loading...</div>;

  const isStaff = roles.includes('developer') || roles.includes('administrator');
  const visibleTabs = TABS.filter(
    tab => isStaff || (access[tab.key] || []).some(role => roles.includes(role))
  );
  if (isStaff) visibleTabs.push({ key: 'page-access', label: 'Page Access', component: PageAccessTab });

  // Opens on Results (the tab people come back to most) whenever they can
  // see it; otherwise the first tab they do have.
  const currentTab = visibleTabs.find(t => t.key === activeTab)
    || visibleTabs.find(t => t.key === 'results')
    || visibleTabs[0];
  // A role that core let in but that Page Access grants no tab simply sees none -
  // the module draws no "no access" screen (docs/MFF-Core_module-access.md).
  if (!currentTab) return null;

  const ActiveComponent = currentTab.component;
  // RunTab and ResultsTab are the two tabs that need extra props, all for
  // the same reason: jumping to another tab is plain React state here, not
  // routing. RunTab needs to land on Results after creating/resubmitting a
  // job, plus whatever prefill/editingJobId Results handed it (if any).
  // ResultsTab needs a way back to Setup (e.g. to adjust resource/
  // environment settings), and a way to push a job's own parameters into
  // Run tab state before switching there (Resubmit edits that same job in
  // place, Clone always starts a new one - see RunTab.js's own handling of
  // editingJobId).
  let extraProps = {};
  if (currentTab.key === 'run') {
    extraProps = {
      prefill: runPrefill,
      prefillStatus: runPrefillStatus,
      editingJobId,
      onJobCreated: () => {
        setRunPrefill(null);
        setRunPrefillStatus(null);
        setEditingJobId(null);
        setActiveTab('results');
      }
    };
  }
  if (currentTab.key === 'results') {
    extraProps = {
      onGoToSetup: () => setActiveTab('setup'),
      // result is loadJobParams()'s own { status, params? } shape (see
      // ResultsTab.js) - passed straight through rather than unwrapped
      // here, so RunTab.js can tell "found" and "not_found" apart itself.
      onEditJob: (result, jobId) => {
        setRunPrefill(result.status === 'found' ? result.params : null);
        setRunPrefillStatus(result.status);
        setEditingJobId(jobId);
        setActiveTab('run');
      },
      onCloneJob: result => {
        setRunPrefill(result.status === 'found' ? result.params : null);
        setRunPrefillStatus(result.status);
        setEditingJobId(null);
        setActiveTab('run');
      }
    };
  }

  return (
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
      </div>

      <div className={styles.content}>
        <ActiveComponent coreApi={coreApi} {...extraProps} />
      </div>
    </div>
  );
}

export default ABCFoldTab;
