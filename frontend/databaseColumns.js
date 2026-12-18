// The sortable columns of the Genetic databases tab. Every date column hands
// core's sorter the raw moment (sortableDate: epoch milliseconds or ISO text)
// with type 'date': never the dd/MM/yyyy text on screen.
import { sortableDate } from './slurmTimes';
import { STATUS, JOB_STATE } from './databaseText';

export const DATABASE_COLUMNS = {
  name: row => row.name,
  usedBy: row => (row.usedBy || []).join(', '),
  size: { value: row => row.bytes, type: 'number' },
  files: { value: row => row.files, type: 'number' },
  release: { value: row => row.release, type: 'text' },
  dataDate: { value: row => sortableDate(row.dataDate), type: 'date' },
  updatedAt: { value: row => sortableDate(row.updatedAt), type: 'date' },
  status: row => (STATUS[row.status] || STATUS.unknown).label
};

export const historyColumns = name => ({
  database: name,
  action: job => job.kind,
  started: { value: job => sortableDate(job.startedAt), type: 'date' },
  ended: { value: job => sortableDate(job.endedAt), type: 'date' },
  by: job => job.startedBy,
  state: job => (JOB_STATE[job.state] || {}).label,
  result: job => job.result
});
