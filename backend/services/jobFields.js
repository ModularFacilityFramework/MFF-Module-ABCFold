// Everything a person can type that ends up in a job script. The script is
// built here on the server and nowhere else; each value must match a narrow
// shape, and paths and SMILES are quoted for the shell.
const fs = require('fs/promises');
const path = require('path');

class JobFieldError extends Error {}

const refuse = message => { throw new JobFieldError(message); };

// A value as one shell word.
const shellQuote = value => `'${String(value).replace(/'/g, "'\\''")}'`;

function matching(value, pattern, message) {
  const text = typeof value === 'number' ? String(value) : value;
  if (typeof text !== 'string' || !pattern.test(text)) refuse(message);
  return text;
}

const envName = v => matching(v, /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/, 'Environment name: letters, digits, "_", "." and "-" only.');
const mailType = v => (v === '' || v === null || v === undefined ? ''
  : matching(v, /^[A-Z0-9_]{1,20}(,[A-Z0-9_]{1,20}){0,10}$/, 'Mail type: words such as END,FAIL.'));
const partition = v => matching(v, /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}(,[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}){0,5}$/, 'Partition: not a valid partition name.');
const memory = v => matching(v, /^[0-9]{1,9}[KMGT]?$/i, 'Memory: a number with K, M, G or T, for example 64G.');
const wallTime = v => matching(v, /^([0-9]{1,4}-)?[0-9]{1,6}(:[0-9]{1,2}){0,2}$/, 'Wall time: for example 24:00:00 or 2-00:00:00.');

function wholeNumber(value, max, message) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > max) refuse(message);
  return n;
}
const cpus = v => wholeNumber(v, 1024, 'CPUs per task: a whole number from 1 to 1024.');
const gpus = v => wholeNumber(v, 64, 'GPU count: a whole number from 1 to 64.');

// An address for #SBATCH --mail-user, or null to leave the line out.
const mailAddress = v => (typeof v === 'string' && /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,190}$/.test(v) ? v : null);

const smiles = v => shellQuote(matching(v, /^[A-Za-z0-9@+\-[\]()=#$:/\\.%*]{1,2000}$/, 'Affinity SMILES: not a SMILES string.'));
const ccdCode = v => matching(v, /^[A-Za-z0-9_][A-Za-z0-9_-]{0,15}$/, 'Affinity CCD code: letters and digits only.');
const chainId = v => matching(v, /^[A-Za-z0-9]{1,8}$/, 'Affinity chain: letters and digits only.');

// A path set by the site (core's configuration), never by a user.
function sitePath(value, what) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || /[\0-\x1f]/.test(value)) { // eslint-disable-line no-control-regex
    refuse(`${what} is not set up on this server. Ask an administrator.`);
  }
  return shellQuote(value);
}

// A user's own template: an ordinary file inside their own workspace (a path
// relative to it, or the full one). Returns its real path.
async function workspaceFile(workspacePath, value) {
  const message = 'Custom template: give a file inside your own workspace.';
  if (typeof value !== 'string' || value.length > 1000 || /[\0-\x1f]/.test(value)) refuse(message); // eslint-disable-line no-control-regex
  let root;
  let real;
  try {
    root = await fs.realpath(workspacePath);
    real = await fs.realpath(path.resolve(root, value.trim()));
    if (!(await fs.stat(real)).isFile()) refuse(message);
  } catch (err) {
    refuse(message);
  }
  if (!real.startsWith(root + path.sep)) refuse(message);
  return real;
}

module.exports = {
  JobFieldError, shellQuote, envName, mailType, partition, memory, wallTime, cpus, gpus,
  mailAddress, smiles, ccdCode, chainId, sitePath, workspaceFile
};
