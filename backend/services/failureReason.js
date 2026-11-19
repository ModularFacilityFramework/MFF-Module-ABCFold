// Why a job failed, in a form worth storing and showing: the last lines of
// the job's slurm.err plus Slurm's own exit code, instead of a bare FAILED.
//
// slurm.err can be many megabytes (AlphaFold 3 is chatty), so only the last
// chunk of the file is ever read.
const fs = require('fs/promises');
const path = require('path');

const STDERR_FILENAME = 'slurm.err';
const TAIL_READ_BYTES = 64 * 1024;
const TAIL_LINES = 20;
const MAX_REASON_CHARS = 4000;

// The last `lines` non-empty lines of a file, or '' when the file is missing
// or empty. Reads at most TAIL_READ_BYTES from the end.
async function readLogTail(filePath, lines = TAIL_LINES) {
  let handle;
  try {
    handle = await fs.open(filePath, 'r');
    const { size } = await handle.stat();
    if (size === 0) return '';
    const length = Math.min(size, TAIL_READ_BYTES);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    // A tail read can start mid-line (and mid-character): drop that first
    // partial line unless the whole file was read.
    let text = buffer.toString('utf8');
    if (size > length) text = text.slice(text.indexOf('\n') + 1);
    return text.split(/\r?\n/).filter(line => line.trim() !== '').slice(-lines).join('\n');
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return '';
    throw err;
  } finally {
    if (handle) await handle.close();
  }
}

// What gets stored for a job that ended badly. statusResult is the Slurm
// module's own status answer ({ state, reason, exitCode, ... }). Falls back
// to Slurm's own reason when there is no stderr to quote, so the job never
// ends up with nothing to show.
async function describeFailure(workDir, statusResult) {
  const exitCode = statusResult && statusResult.exitCode !== undefined && statusResult.exitCode !== null
    ? String(statusResult.exitCode)
    : null;
  let tail = '';
  try {
    tail = await readLogTail(path.join(workDir, STDERR_FILENAME));
  } catch (err) {
    tail = '';
  }
  if (tail.length > MAX_REASON_CHARS) tail = tail.slice(-MAX_REASON_CHARS);

  let reason = tail;
  if (!reason) {
    const slurmReason = statusResult && statusResult.reason && statusResult.reason !== 'None' ? statusResult.reason : '';
    const state = statusResult && statusResult.state ? statusResult.state : 'FAILED';
    reason = slurmReason ? `${state}: ${slurmReason} (slurm.err is empty or missing)` : `${state} (slurm.err is empty or missing)`;
  }
  return { reason, exitCode };
}

module.exports = { readLogTail, describeFailure, STDERR_FILENAME };
