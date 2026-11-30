// Every read of a job folder goes through here. The folder is in its owner's
// workspace and the owner chooses what the job script does, so nothing in it
// can be trusted: it may hold links to any file the backend can read, and the
// folder itself may have been swapped for a link. The backend reads with its
// own rights, so it must never follow one out of the folder.
//
// ABCFold makes <workspace>/module-ABCFold/J<n>. The workspace is core's; the
// two folders below it must be real folders, not links.
const fsp = require('fs/promises');
const { constants } = require('fs');
const path = require('path');

// err.code of a refusal made here.
const OUTSIDE = 'EOUTSIDE';
const NOT_A_FILE = 'ENOTFILE';

const refusal = (code, message) => Object.assign(new Error(message), { code });
const outside = () => refusal(OUTSIDE, 'This is not inside the folder ABCFold made for the job, so it is not used.');
const isUnder = (root, file) => file.startsWith(root + path.sep);

// The job folder's real path. Throws ENOENT when it is not there, EOUTSIDE
// when it, or the folder holding it, is a link.
async function realJobDir(jobDir) {
  const dir = path.resolve(jobDir);
  const parent = path.dirname(dir);
  const expected = path.join(await fsp.realpath(path.dirname(parent)), path.basename(parent), path.basename(dir));
  if (await fsp.realpath(dir) !== expected) throw outside();
  return expected;
}

// Before a job folder is created or removed: the folder holding it must not be
// a link (removing or writing "through" one would act somewhere else). Fine
// when it does not exist yet. A job folder that is itself a link needs no
// check here: removing it removes the link only.
async function assertOwnJobParent(jobDir) {
  const parent = path.dirname(path.resolve(jobDir));
  try {
    await fsp.lstat(parent);
  } catch (err) {
    if (err.code === 'ENOENT') return;
    throw err;
  }
  const expected = path.join(await fsp.realpath(path.dirname(parent)), path.basename(parent));
  const real = await fsp.realpath(parent).catch(() => null);
  if (real !== expected) throw outside();
}

// Opens a regular file that really lies under realRoot: { handle, stat }; the
// caller closes the handle. The check is made again on the file actually
// opened (/proc/self/fd, so Linux), so swapping a link in between the check
// and the open gains nothing - a running job could try. O_NONBLOCK: opening a
// named pipe must not wait for a writer.
async function openUnder(realRoot, file) {
  const real = await fsp.realpath(file);
  if (!isUnder(realRoot, real)) throw outside();
  const handle = await fsp.open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!isUnder(realRoot, await fsp.readlink(`/proc/self/fd/${handle.fd}`))) throw outside();
    const stat = await handle.stat();
    if (!stat.isFile()) throw refusal(NOT_A_FILE, 'Not a file.');
    return { handle, stat };
  } catch (err) {
    await handle.close();
    throw err;
  }
}

// A file of a job, by its path relative to the job folder. A link that stays
// inside is followed. `within` narrows what counts as inside to one
// subfolder, which then must not be a link itself.
async function openJobFile(jobDir, relative, within = '') {
  const root = await realJobDir(jobDir);
  return openUnder(path.join(root, within), path.join(root, relative));
}

module.exports = { realJobDir, assertOwnJobParent, openUnder, openJobFile, OUTSIDE, NOT_A_FILE };
