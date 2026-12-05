// Words and numbers for the Genetic databases tab. Dates are always day month
// year: `dateTime` formats a timestamp, and a plain date is turned round here.

export const STATUS = {
  up_to_date: { label: 'Up to date', tone: 'ok' },
  update_available: { label: 'Update available', tone: 'warn' },
  updating: { label: 'Updating', tone: 'info' },
  failed: { label: 'Failed', tone: 'danger' },
  stopped: { label: 'Stopped', tone: 'warn' },
  missing: { label: 'Missing', tone: 'danger' },
  unknown: { label: 'Unknown', tone: 'info' }
};

export const JOB_STATE = {
  running: { label: 'Running', tone: 'info' },
  stopping: { label: 'Stopping', tone: 'warn' },
  stopped: { label: 'Stopped', tone: 'warn' },
  done: { label: 'Done', tone: 'ok' },
  failed: { label: 'Failed', tone: 'danger' }
};

const known = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;

export function formatBytes(value) {
  if (!known(value)) return null;
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let size = value;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${unit === 0 || size >= 100 ? Math.round(size) : size.toFixed(1)} ${units[unit]}`;
}

export function formatDuration(seconds) {
  if (!known(seconds)) return null;
  const total = Math.round(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (hours) return `${hours} h ${minutes} min`;
  return minutes ? `${minutes} min` : `${total} s`;
}

// A release date ("2026-03-09", with or without a time) as 09/03/2026.
export function formatDay(value) {
  const parts = /^(\d{4})-(\d{2})-(\d{2})/.exec(value || '');
  return parts ? `${parts[3]}/${parts[2]}/${parts[1]}` : null;
}

// How far a job is, 0 to 1, or null when its size is not known.
export function progressOf(job) {
  const [done, total] = known(job.bytesTotal) && job.bytesTotal > 0
    ? [job.bytesDone, job.bytesTotal]
    : [job.filesDone, job.filesTotal];
  return known(done) && known(total) && total > 0 ? Math.min(done / total, 1) : null;
}

const of = (done, total, format) => {
  if (!known(done)) return null;
  return known(total) ? `${format(done)} of ${format(total)}` : format(done);
};

// "12 GB of 40 GB · 3 of 9 files · 25 MB/s · 8 min so far · this step ends
// about 05/12/2026 14:00 (20 min left)"; unknown parts are left out.
export function progressLine(job, dateTime, now = Date.now()) {
  const left = formatDuration(job.secondsLeft);
  const files = of(job.filesDone, job.filesTotal, String);
  return [
    of(job.bytesDone, job.bytesTotal, formatBytes),
    files && `${files} files`,
    known(job.bytesPerSecond) && `${formatBytes(job.bytesPerSecond)}/s`,
    formatDuration(job.elapsedSeconds) && `${formatDuration(job.elapsedSeconds)} so far`,
    left && `this step ends about ${dateTime(now + job.secondsLeft * 1000)} (${left} left)`
  ].filter(Boolean).join(' · ');
}

export const isBusy = job => !!job && (job.state === 'running' || job.state === 'stopping');

const groupName = (database, group) => (group === 'pdb' ? 'PDB structures and sequences' : database.name);

// One card per database (the two PDB rows share one) whose latest job has not
// finished successfully.
export function jobCards(databases) {
  const cards = new Map();
  for (const database of databases || []) {
    const job = database.job;
    if (!job || job.state === 'done') continue;
    const group = database.group || database.id;
    if (!cards.has(group)) {
      cards.set(group, { group, job, title: `${job.kind === 'check' ? 'Check' : 'Update'}: ${groupName(database, group)}` });
    }
  }
  return [...cards.values()];
}

export function updateQuestion(database) {
  if ((database.group || database.id) === 'pdb' || database.id === 'pdb_mmcif' || database.id === 'pdb_seqres') {
    return 'Update the PDB structures and sequences now? Only new and changed entries are downloaded, then pdb_seqres is replaced. It can take hours.';
  }
  const size = formatBytes(database.bytes);
  return `Download ${database.name} again${size ? ` (about ${size} once unpacked)` : ''}? The old file stays in use until the new one is whole.${
    database.status === 'up_to_date' ? ' It is up to date: this downloads the same release again.' : ''}`;
}
