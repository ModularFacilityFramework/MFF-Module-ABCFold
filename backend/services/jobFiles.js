// Every read of a job folder goes through here: only ordinary files that really
// lie inside the folder ABCFold made for the job are used.
//
// ABCFold makes <workspace>/module-ABCFold/J<n>. The workspace is core's; the
// two folders below it must be real folders, not links.
//
// Treat everything in a job folder as written by someone else: jobs can change
// it at any time, also while the backend is reading, writing or removing. So
// folders are opened first and then used through the open handle
// (/proc/self/fd, so Linux): a link swapped in afterwards redirects nothing.
const fsp = require('fs/promises');
const { constants } = require('fs');
const path = require('path');

// err.code of a refusal made here.
const OUTSIDE = 'EOUTSIDE';
const NOT_A_FILE = 'ENOTFILE';

const refusal = (code, message) => Object.assign(new Error(message), { code });
const outside = () => refusal(OUTSIDE, 'This is not inside the folder ABCFold made for the job, so it is not used.');
const isUnder = (root, file) => file.startsWith(root + path.sep);

// Deepest folder nesting that is walked or removed: each level holds a handle.
const MAX_DEPTH = 64;
const DIR_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

// A path inside an opened folder.
const inside = (handle, name = '') => `/proc/self/fd/${handle.fd}${name ? `/${name}` : ''}`;

// Opens a folder that must really be at `expected` (and not be a link).
async function openRealDir(dirPath, expected = dirPath) {
  let handle;
  try {
    handle = await fsp.open(dirPath, DIR_FLAGS);
  } catch (err) {
    if (err.code === 'ELOOP' || err.code === 'ENOTDIR') throw outside();
    throw err;
  }
  try {
    if (await fsp.readlink(inside(handle)) !== expected) throw outside();
    return handle;
  } catch (err) {
    await handle.close();
    throw err;
  }
}

// The job folder's real path. Throws ENOENT when it is not there, EOUTSIDE
// when it, or the folder holding it, is a link.
async function realJobDir(jobDir) {
  const dir = path.resolve(jobDir);
  const parent = path.dirname(dir);
  const expected = path.join(await fsp.realpath(path.dirname(parent)), path.basename(parent), path.basename(dir));
  if (await fsp.realpath(dir) !== expected) throw outside();
  return expected;
}

// Where the folder holding the job folders really is, if it is not a link.
async function expectedParent(jobDir) {
  const parent = path.dirname(path.resolve(jobDir));
  return path.join(await fsp.realpath(path.dirname(parent)), path.basename(parent));
}

// Makes a new job folder and writes its files ([name, content]) into it. The
// folder must not exist yet; only ever new files.
async function createJobFolder(jobDir, files) {
  const name = path.basename(path.resolve(jobDir));
  await fsp.mkdir(path.dirname(path.dirname(path.resolve(jobDir))), { recursive: true });
  const parent = await expectedParent(jobDir);
  await fsp.mkdir(parent).catch(err => {
    if (err.code !== 'EEXIST') throw err;
  });
  const parentHandle = await openRealDir(parent);
  try {
    await fsp.mkdir(inside(parentHandle, name));
    const handle = await openRealDir(inside(parentHandle, name), path.join(parent, name));
    try {
      for (const [file, content] of files) {
        if (file !== path.basename(file)) throw outside();
        await fsp.writeFile(inside(handle, file), content, { encoding: 'utf8', flag: 'wx' });
      }
    } finally {
      await handle.close();
    }
  } finally {
    await parentHandle.close();
  }
}

// Removes one entry of an opened folder and everything in it. A link is removed
// itself, never what it points at.
async function removeEntry(parentHandle, name, depth) {
  const target = inside(parentHandle, name);
  let refused;
  try {
    await fsp.unlink(target);
    return;
  } catch (err) {
    if (err.code === 'ENOENT') return;
    if (err.code !== 'EISDIR' && err.code !== 'EPERM') throw err;
    refused = err;
  }
  if (depth >= MAX_DEPTH) throw new Error('Folders are nested too deeply to remove here.');
  let handle;
  try {
    handle = await fsp.open(target, DIR_FLAGS);
  } catch (err) {
    if (err.code === 'ENOTDIR') throw refused;
    // not ours to look into, but an empty one can still be removed
    if (err.code === 'EACCES') {
      await fsp.rmdir(target).catch(() => { throw err; });
      return;
    }
    throw err;
  }
  try {
    for (const entry of await fsp.readdir(inside(handle))) await removeEntry(handle, entry, depth + 1);
  } finally {
    await handle.close();
  }
  await fsp.rmdir(target);
}

// Removes a job folder; fine when it is not there. The folder holding it must
// not be a link.
async function removeJobFolder(jobDir) {
  try {
    const handle = await openRealDir(await expectedParent(jobDir));
    try {
      await removeEntry(handle, path.basename(path.resolve(jobDir)), 0);
    } finally {
      await handle.close();
    }
  } catch (err) {
    if (err.code === 'ENOENT') return;
    // A job can leave folders that only its owner may empty.
    if (['EACCES', 'EPERM', 'ENOTEMPTY'].includes(err.code)) {
      const name = path.basename(path.resolve(jobDir));
      // a member's job sits in the project owner's storage (jobStorage.js)
      const where = name.startsWith('project-') ? "the project owner's storage" : 'your workspace';
      err.message = `The folder module-ABCFold/${name} in ${where} could not be removed completely: `
        + 'some of what the job wrote there can only be removed by you. Remove it, then try again.';
      throw err;
    }
    // the person is shown the message: no internal handle paths in it
    err.message = err.message.replace(/\/proc\/self\/fd\/\d+/g, '<job folder>');
    throw err;
  }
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
    // a second name for a file elsewhere is as good as a link out of the folder
    if (stat.nlink > 1) throw outside();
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

module.exports = {
  realJobDir, openRealDir, inside, createJobFolder, removeJobFolder, openUnder, openJobFile,
  MAX_DEPTH, OUTSIDE, NOT_A_FILE
};
