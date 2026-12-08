// The "Genetic databases" tab: the same panel as AlphaPulldown's, on its
// routes (see backend/routes/databaseRoutes.js). Lists the databases, updates
// and checks them, and shows progress, the log and the history.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { usePageState } from '../usePageState';
import { Help, Tip } from '../help';
import { formatDateTime } from '../dates';
import {
  STATUS, JOB_STATE, formatBytes, formatDay, progressOf, progressLine, isBusy, jobCards, updateQuestion
} from '../databaseText';
import styles from '../styles/DatabasesTab.module.css';

const BUSY_POLL_MS = 5000;
const IDLE_POLL_MS = 60000;
const BASE = '/abcfold';

const said = err => err.response?.data?.error || err.response?.data?.message || err.message;

const DATABASE_COLUMNS = {
  name: row => row.name,
  usedBy: row => (row.usedBy || []).join(', '),
  size: { value: row => row.bytes, type: 'number' },
  files: { value: row => row.files, type: 'number' },
  release: { value: row => row.release, type: 'text' },
  dataDate: { value: row => row.dataDate, type: 'date' },
  updatedAt: { value: row => row.updatedAt, type: 'date' },
  status: row => (STATUS[row.status] || STATUS.unknown).label
};

const chip = entry => <span className={`${styles.chip} ${styles[entry.tone]}`}>{entry.label}</span>;

function History({ coreApi, jobs, names }) {
  const { SortHeader } = coreApi.ui;
  const dateTime = value => formatDateTime(coreApi, value);
  const name = job => names[job.databaseId] || job.databaseId;
  const table = coreApi.useSortedRows(jobs, {
    database: name,
    action: job => job.kind,
    started: { value: job => job.startedAt, type: 'date' },
    ended: { value: job => job.endedAt, type: 'date' },
    by: job => job.startedBy,
    state: job => (JOB_STATE[job.state] || {}).label,
    result: job => job.result
  }, { rememberAs: 'abcfold.databases.history' });
  const head = [['database', 'Database'], ['action', 'Action'], ['started', 'Started'], ['ended', 'Ended'],
    ['by', 'By'], ['state', 'State'], ['result', 'Result']];
  if (!jobs.length) return <p className={styles.muted}>Nothing has been run yet.</p>;
  return (
    <div className={styles.tableWrap}>
      <table className={styles.table}>
        <thead><tr>{head.map(([column, label]) => <SortHeader key={column} table={table} column={column}>{label}</SortHeader>)}</tr></thead>
        <tbody>
          {table.rows.map(job => (
            <tr key={job.id}>
              <td>{name(job)}</td>
              <td>{job.kind === 'check' ? 'Check' : 'Update'}</td>
              <td>{dateTime(job.startedAt)}</td>
              <td>{dateTime(job.endedAt)}</td>
              <td>{job.startedBy}</td>
              <td>{chip(JOB_STATE[job.state] || { label: job.state, tone: 'info' })}</td>
              <td>{job.result}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function DatabasesTab({ coreApi, readOnly }) {
  const { api } = coreApi;
  const { SortHeader } = coreApi.ui;
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [working, setWorking] = useState(false);
  const [history, setHistory] = useState(null);
  const [log, setLog] = useState(null);
  const [logJob, setLogJob] = usePageState(coreApi, 'databases.log', null, v => v === null || Number.isInteger(v));
  const [showHistory, setShowHistory] = usePageState(coreApi, 'databases.history', false, v => typeof v === 'boolean');
  // Counts loads, so that the log and history are read again with the list.
  const [loaded, setLoaded] = useState(0);
  const alive = useRef(true);

  const load = useCallback(() => api.get(`${BASE}/genetic-databases`)
    .then(res => {
      if (!alive.current) return;
      setData(res.data);
      setError('');
      setLoaded(n => n + 1);
    })
    .catch(err => { if (alive.current) setError(said(err)); }), [api]);

  useEffect(() => {
    alive.current = true;
    load();
    return () => { alive.current = false; };
  }, [load]);

  const databases = (data && data.databases) || [];
  const busy = databases.some(d => isBusy(d.job) || d.statusNote === 'Counting the files.') || !!(data && data.otherUpdate);

  useEffect(() => {
    const timer = setInterval(load, busy ? BUSY_POLL_MS : IDLE_POLL_MS);
    return () => clearInterval(timer);
  }, [load, busy]);

  useEffect(() => {
    if (!showHistory) return;
    api.get(`${BASE}/genetic-database-jobs`)
      .then(res => { if (alive.current) setHistory(res.data.jobs || []); })
      .catch(err => { if (alive.current) setActionError(said(err)); });
  }, [api, showHistory, loaded]);

  const cards = jobCards(databases);
  const openCard = cards.find(card => card.job.id === logJob);

  useEffect(() => {
    if (!openCard) return;
    api.get(`${BASE}/genetic-database-jobs/${openCard.job.id}/log`)
      .then(res => { if (alive.current) setLog({ id: openCard.job.id, lines: res.data.lines || [] }); })
      .catch(err => { if (alive.current) setLog({ id: openCard.job.id, lines: [said(err)] }); });
    // The card object is new on every render; its job id is what matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, openCard && openCard.job.id, loaded]);

  const table = coreApi.useSortedRows(databases, DATABASE_COLUMNS, { rememberAs: 'abcfold.databases.table' });

  const act = path => {
    setWorking(true);
    setActionError('');
    api.post(`${BASE}${path}`)
      .catch(err => { if (alive.current) setActionError(said(err)); })
      .then(load)
      .then(() => { if (alive.current) setWorking(false); });
  };

  const dateTime = value => formatDateTime(coreApi, value);
  const names = Object.fromEntries(databases.map(d => [d.id, d.name]));

  if (!data) return error ? <p className={styles.error}>{error}</p> : <p className={styles.muted}>Loading...</p>;

  const head = (column, label, tipKey) => (
    <SortHeader table={table} column={column} label={label}>
      <Tip coreApi={coreApi} tab="databases" tipKey={tipKey} anchor="table">{label}</Tip>
    </SortHeader>
  );

  return (
    <div>
      <p className={styles.muted}>
        Folder: {data.folder}
        {formatBytes(data.diskFreeBytes) ? ` · ${formatBytes(data.diskFreeBytes)} free` : ''}
        {data.checkedAt ? ` · looked at ${dateTime(data.checkedAt)}` : ''}
        {' '}<Help coreApi={coreApi} page="databases" anchor="table" label="Genetic databases" />
      </p>
      {(readOnly || data.canChange === false) && (
        <p className={styles.muted}>
          You can look at the databases, the history and the logs.{' '}
          {data.canChange === false ? 'Only staff can update, check, stop or resume them.' : 'Updating, checking, stopping and resuming need write access.'}
        </p>
      )}
      {error && <p className={styles.error}>{error}</p>}
      {actionError && <p className={styles.error}>{actionError}</p>}
      {(data.warnings || []).map(warning => <div key={warning} className={styles.warning}>{warning}</div>)}
      {data.otherUpdate && <div className={styles.warning}>{data.otherUpdate.note}</div>}

      {cards.map(({ group, title, job }) => {
        const progress = progressOf(job);
        const open = logJob === job.id;
        return (
          <div key={group} className={styles.card}>
            <div className={styles.cardHead}>
              <span>{title}</span>
              {chip(JOB_STATE[job.state] || { label: job.state, tone: 'info' })}
              {!readOnly && job.canStop && <button type="button" className={styles.button} disabled={working} onClick={() => act(`/genetic-database-jobs/${job.id}/stop`)}>Stop</button>}
              {!readOnly && job.canResume && <button type="button" className={styles.button} disabled={working} onClick={() => act(`/genetic-database-jobs/${job.id}/resume`)}>Resume</button>}
              <button type="button" className={styles.button} aria-expanded={open} onClick={() => setLogJob(open ? null : job.id)}>{open ? 'Hide log' : 'Log'}</button>
              <Help coreApi={coreApi} page="databases" anchor="progress" label="Progress of an update" />
            </div>
            {isBusy(job) && (
              <>
                {job.phase && <p className={styles.muted}>{job.phase}</p>}
                {progress !== null && <progress value={progress} max={1} />}
                <p className={styles.muted}>{progressLine(job, dateTime)}</p>
              </>
            )}
            {!isBusy(job) && job.result && <p className={styles.muted}>{job.result}</p>}
            {open && <pre className={styles.log}>{log && log.id === job.id ? log.lines.join('\n') || 'Nothing logged yet.' : 'Loading...'}</pre>}
          </div>
        );
      })}

      <div className={styles.tableWrap}>
        <table className={styles.table}>
          <thead>
            <tr>
              {head('name', 'Database', 'database')}
              {head('usedBy', 'Used for', 'used_for')}
              {head('size', 'Size', 'size')}
              {head('files', 'Files', 'files')}
              {head('release', 'Release', 'release')}
              {head('dataDate', 'Data date', 'data_date')}
              {head('updatedAt', 'Last updated', 'last_updated')}
              {head('status', 'Status', 'status')}
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {table.rows.map(database => (
              <tr key={database.id}>
                <td>
                  <strong>{database.name}</strong>
                  <div className={styles.muted}>{database.what}</div>
                  <div className={styles.muted}>{database.path}</div>
                </td>
                <td>{(database.usedBy || []).join(', ')}</td>
                <td>{formatBytes(database.bytes)}</td>
                <td>{database.files}</td>
                <td>{database.release}</td>
                <td>{formatDay(database.dataDate)}</td>
                <td>{dateTime(database.updatedAt)}</td>
                <td>
                  {chip(STATUS[database.status] || STATUS.unknown)}
                  {database.statusNote && <div className={styles.muted}>{database.statusNote}</div>}
                </td>
                <td>
                  {!readOnly && database.canUpdate && (
                    <button type="button" className={styles.button} disabled={working}
                      onClick={() => { if (window.confirm(updateQuestion(database))) act(`/genetic-databases/${database.id}/update`); }}>Update</button>
                  )}
                  {!readOnly && database.canCheck && <button type="button" className={styles.button} disabled={working} onClick={() => act(`/genetic-databases/${database.id}/check`)}>Check</button>}
                  {!database.canUpdate && !database.canCheck && <span className={styles.muted}>{database.noUpdateReason}</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!databases.length && <p className={styles.muted}>No databases were found.</p>}

      <p>
        <button type="button" className={styles.button} aria-expanded={showHistory} onClick={() => setShowHistory(!showHistory)}>
          {showHistory ? 'Hide history' : 'History'}
        </button>
        <Help coreApi={coreApi} page="databases" anchor="history" label="History" />
      </p>
      {showHistory && (history ? <History coreApi={coreApi} jobs={history} names={names} /> : <p className={styles.muted}>Loading...</p>)}
    </div>
  );
}

export default DatabasesTab;
