// Top-level component registered via registerMenuPage in ../index.js.
// coreApi's registerMenuPage/registerDashboardTab render whatever gets
// registered as `<entry.component />` with zero props and no routing (see
// dev/src/App.dev.js) - so Setup/Run/Results switching below is plain React
// state, not real routes.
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
      <h3>ABCFold</h3>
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

      {activeTab === 'setup' && <SetupTab coreApi={coreApi} />}
      {activeTab === 'run' && <RunTab coreApi={coreApi} onJobCreated={() => setActiveTab('results')} />}
      {activeTab === 'results' && <ResultsTab coreApi={coreApi} />}
    </div>
  );
}

export default ABCFoldTab;
