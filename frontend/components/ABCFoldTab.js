// Top-level component registered via registerMenuPage in ../index.js.
// coreApi's registerMenuPage/registerDashboardTab render whatever gets
// registered as `<entry.component />` with zero props and no routing (see
// dev/src/App.dev.js) - so Setup/Run/Results switching below is plain React
// state, not real routes.
//
// No page-level heading here on purpose: the persistent header/sidebar
// already labels this page via manifest.label ("ABCFold"), and core's
// module UI guide is explicit that a module shouldn't add a second
// page-level title next to that.
//
// Tab visibility is gated by GET /abcfold/page-access (see
// backend/routes/pageAccessRoutes.js): staff (canManageUsers) always see
// every tab plus the staff-only Page Access tab itself; everyone else only
// sees tabs a role of theirs has been granted.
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
  const { canManageUsers, roles: userRoles } = useRoles(userData);
  const [access, setAccess] = useState(null);
  const [activeTab, setActiveTab] = useState(null);

  useEffect(() => {
    api.get('/abcfold/page-access')
      .then(res => setAccess(res.data.access))
      .catch(() => setAccess({}));
  }, [api]);

  if (access === null) return <div className={styles.loading}>Loading...</div>;

  const visibleTabs = TABS.filter(
    tab => canManageUsers || (access[tab.key] || []).some(role => userRoles.includes(role))
  );
  if (canManageUsers) visibleTabs.push({ key: 'page-access', label: 'Page Access', component: PageAccessTab });

  const currentTab = visibleTabs.find(t => t.key === activeTab) || visibleTabs[0];
  if (!currentTab) return <div className={styles.loading}>You don&apos;t have access to any tab in this module.</div>;

  const ActiveComponent = currentTab.component;
  // RunTab and ResultsTab are the two tabs that need an extra prop, both
  // for the same reason: jumping to another tab is plain React state here,
  // not routing - RunTab needs to land on Results after creating a job,
  // ResultsTab needs a way back to Setup (e.g. to adjust resource/
  // environment settings before resubmitting a failed job).
  let extraProps = {};
  if (currentTab.key === 'run') extraProps = { onJobCreated: () => setActiveTab('results') };
  if (currentTab.key === 'results') extraProps = { onGoToSetup: () => setActiveTab('setup') };

  return (
    <div className={styles.container}>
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
