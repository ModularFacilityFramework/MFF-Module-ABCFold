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
import React, { useState } from 'react';
import SetupTab from './SetupTab';
import RunTab from './RunTab';
import ResultsTab from './ResultsTab';
import styles from '../styles/ABCFoldTab.module.css';

const TABS = [
  { key: 'setup', label: 'Setup' },
  { key: 'run', label: 'Run' },
  { key: 'results', label: 'Results' }
];

function ABCFoldTab({ coreApi }) {
  const [activeTab, setActiveTab] = useState('setup');

  return (
    <div className={styles.container}>
      <div className={styles.tabBar}>
        {TABS.map(tab => (
          <button
            key={tab.key}
            type="button"
            className={tab.key === activeTab ? `${styles.tabButton} ${styles.tabButtonActive}` : styles.tabButton}
            onClick={() => setActiveTab(tab.key)}
          >
            {tab.label}
          </button>
        ))}
      </div>

      <div className={styles.content}>
        {activeTab === 'setup' && <SetupTab coreApi={coreApi} />}
        {activeTab === 'run' && <RunTab coreApi={coreApi} onJobCreated={() => setActiveTab('results')} />}
        {activeTab === 'results' && <ResultsTab coreApi={coreApi} />}
      </div>
    </div>
  );
}

export default ABCFoldTab;
