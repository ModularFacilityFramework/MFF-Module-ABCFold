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
// backend/routes/pageAccessRoutes.js): staff (canManageUsers) always see
// every tab plus the staff-only Page Access tab itself; everyone else only
// sees tabs a role of theirs has been granted. Who may open the module at all
// is core's call, not this module's.
import React, { useEffect, useState } from 'react';
import SetupTab from './SetupTab';
import RunTab from './RunTab';
import ResultsTab from './ResultsTab';
import PageAccessTab from './PageAccessTab';
import styles from '../styles/ABCFoldTab.module.css';

// Core's role lists are documented only as "[...]"; take role-name strings, or
// objects carrying the name, so either shape matches the names in Page Access.
function roleNames(list) {
  if (!Array.isArray(list)) return [];
  return list.map(r => (typeof r === 'string' ? r : r && (r.role || r.name))).filter(Boolean);
}

const TABS = [
  { key: 'setup', label: 'Setup', component: SetupTab },
  { key: 'run', label: 'Run', component: RunTab },
  { key: 'results', label: 'Results', component: ResultsTab }
];

function ABCFoldTab({ coreApi }) {
  const { api, useAuth, useRoles } = coreApi;
  const { userData } = useAuth();
  const { canManageUsers, roles: hookRoles } = useRoles(userData);
  // From GET /abcfold/page-access: { access, myTabs, yourRoles, rolesSource } -
  // myTabs is the backend's own match of the caller's roles against the grants.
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
      .then(res => setAccess({
        access: res.data.access || {},
        myTabs: res.data.myTabs || [],
        backendRoles: res.data.yourRoles || [],
        rolesSource: res.data.rolesSource
      }))
      .catch(err => setAccess({ access: {}, myTabs: [], backendRoles: [], error: err.message }));
  }, [api]);

  if (access === null) return <div className={styles.loading}>Loading...</div>;

  // Every role list core hands this module: the backend's (already matched into
  // myTabs), useRoles()'s, and useAuth()'s userData.roles. A tab shows if any of
  // them has a role that Page Access grants for it - whichever core fills in.
  const coreRoles = [...roleNames(hookRoles), ...roleNames(userData && userData.roles)];
  const visibleTabs = TABS.filter(
    tab => canManageUsers
      || access.myTabs.includes(tab.key)
      || (access.access[tab.key] || []).some(role => coreRoles.includes(role))
  );
  if (canManageUsers) visibleTabs.push({ key: 'page-access', label: 'Page Access', component: PageAccessTab });

  // Opens on Results (the tab people come back to most) whenever they can
  // see it; otherwise the first tab they do have.
  const currentTab = visibleTabs.find(t => t.key === activeTab)
    || visibleTabs.find(t => t.key === 'results')
    || visibleTabs[0];
  // Who may open the module at all is core's decision (docs/MFF-Core_module-access.md)
  // and the module draws no "no access" screen of its own. A role that core let in
  // but that Page Access grants no tab simply has nothing to show.
  if (!currentTab) {
    return (
      <div className={styles.loading}>
        {access.error
          ? `Could not load this module's Page Access (${access.error}).`
          : `No ABCFold tab is enabled for your roles in this module's Page Access. `
            + `Roles seen - backend: ${access.backendRoles.join(', ') || 'none'} (${access.rolesSource || 'unknown'}); `
            + `core hook: ${roleNames(hookRoles).join(', ') || 'none'}; core user data: ${roleNames(userData && userData.roles).join(', ') || 'none'}.`}
      </div>
    );
  }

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
