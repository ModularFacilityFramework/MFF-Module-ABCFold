// The "MSAs & methods" tab of a job: for each protein chain, whether its MSA
// was reused from the shared library or computed, and a paragraph for a
// methods section.
import React from 'react';
import { momentOf } from '../slurmTimes';
import { chainText, methodsText, METHOD_NAME } from '../msaText';
import styles from '../styles/ResultsTab.module.css';

export default function MsaSources({ coreApi, info, error }) {
  const { HelpIcon } = coreApi.ui;
  if (error) return <p className={`mff-danger-text ${styles.fieldError}`}>{error}</p>;
  if (!info) return <p className="mff-loading">Loading...</p>;
  const dateTime = value => coreApi.dates.formatDateTime(momentOf(value));
  const report = info.report;
  return (
    <>
      <h5>Where the MSAs came from <HelpIcon module="abcfold" page="results" anchor="msa" label="MSAs and the shared library" /></h5>
      <p>
        MSA method: <strong>{METHOD_NAME[(report && report.method) || info.method] || 'not recorded'}</strong>
        {report && report.method === 'mmseqs2' && report.mmseqs2Server === 'public' ? ' (public ColabFold server)' : ''}
      </p>
      {!info.usesLibrary ? <p className="mff-empty">This job did not use the shared MSA library: it searched for its MSAs as set on the Run tab.</p>
        : !report ? <p className="mff-empty">Not recorded yet: the job writes this when it starts.</p>
          : (
            <>
              {report.note && <p className="mff-hint">{report.note}</p>}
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
