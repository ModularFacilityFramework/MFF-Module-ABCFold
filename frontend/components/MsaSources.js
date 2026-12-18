// The "MSAs & methods" tab of a job: for each protein chain, whether its MSA
// was reused from the shared library or computed, and a paragraph for a
// methods section.
import React from 'react';
import { momentOf } from '../slurmTimes';
import { chainText, methodsText } from '../msaText';
import styles from '../styles/ResultsTab.module.css';

export default function MsaSources({ coreApi, info, error }) {
  const { HelpIcon } = coreApi.ui;
  if (error) return <p className={styles.fieldError}>{error}</p>;
  if (!info) return <p className={styles.loading}>Loading...</p>;
  const dateTime = value => coreApi.dates.formatDateTime(momentOf(value));
  const report = info.report;
  return (
    <>
      <h5>Where the MSAs came from <HelpIcon module="abcfold" page="results" anchor="msa" label="MSAs and the shared library" /></h5>
      {!info.usesLibrary ? <p className={styles.empty}>This job did not use the shared MSA library: it searched for its MSAs as set on the Run tab.</p>
        : !report ? <p className={styles.empty}>Not recorded yet: the job writes this when it starts.</p>
          : (
            <>
              {report.note && <p className={styles.hint}>{report.note}</p>}
              <ul className={styles.fileList}>
                {report.chains.map(chain => <li key={chain.ids.join()}>{chainText(chain, dateTime)}</li>)}
              </ul>
              <h5>For a methods section</h5>
              <p className={styles.failureText}>{methodsText(report, dateTime)}</p>
            </>
          )}
    </>
  );
}
