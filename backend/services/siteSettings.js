// Settings that belong to the whole site, not to one person: kept in the
// module's own database and changed on the Setup page by administrators and
// developers. (Per-person settings are abcfold_settings.)
//
// The three folders of this site live here: the AlphaFold 3 model parameters,
// the local sequence database and the shared MSA library. A deployment may
// still have them in core's configuration (MODULE_ABCFOLD_*); such a value is
// used only while nothing is saved in Setup for that folder.
const fs = require('fs/promises');
const fields = require('./jobFields');

// The name the Setup page uses -> where the folder is kept here and in core's
// configuration, and what a refusal calls it.
const FOLDERS = {
  modelParams: { key: 'model_params', config: 'MODEL_PARAMS', what: 'The model parameters folder' },
  databaseDir: { key: 'database_dir', config: 'DATABASE_DIR', what: 'The sequence database folder' },
  libraryDir: { key: 'library_dir', config: 'LIBRARY_DIR', what: 'The shared MSA library folder' }
};
const FOLDER_NAMES = Object.keys(FOLDERS);
const MODEL_PARAMS_MISSING = 'The model parameters folder is not set in Setup; ask an administrator.';
const MODEL_PARAMS_NOT_FOUND = 'The model parameters folder set in Setup does not exist on the server; ask an administrator.';
const MODEL_PARAMS_NO_MODEL = 'The model parameters folder set in Setup does not hold the AlphaFold 3 model file (af3.bin or af3.bin.zst); ask an administrator.';
const MAX_PATH_CHARS = 500;

// The stored text for a key, '' when there is none. A database that does not
// have the table yet (schema not applied) reads as nothing set.
async function stored(db, key) {
  try {
    const rows = await db.query('SELECT setting_value FROM abcfold_site_settings WHERE setting_key = ?', [key]);
    return rows.length > 0 && rows[0].setting_value ? String(rows[0].setting_value) : '';
  } catch (err) {
    if (err.code === 'ER_NO_SUCH_TABLE' || err.errno === 1146) return '';
    throw err;
  }
}

function serverConfig(coreApi) {
  return (typeof coreApi.getModuleConfig === 'function' && coreApi.getModuleConfig()) || {};
}

// What a job uses for one folder: { value, source, stored } with source
// 'setup', 'server' (core's configuration) or null when nothing is set.
async function folder(coreApi, db, name) {
  const fromSetup = await stored(db, FOLDERS[name].key);
  if (fromSetup) return { value: fromSetup, source: 'setup', stored: fromSetup };
  const set = serverConfig(coreApi)[FOLDERS[name].config];
  const fromServer = typeof set === 'string' ? set.trim() : '';
  return fromServer ? { value: fromServer, source: 'server', stored: '' } : { value: '', source: null, stored: '' };
}

const modelParams = (coreApi, db) => folder(coreApi, db, 'modelParams');

// This site's values for a job's command and script: core's configuration,
// with the folders saved in Setup over it.
async function site(coreApi, db) {
  const [databaseDir, libraryDir] = await Promise.all([folder(coreApi, db, 'databaseDir'), folder(coreApi, db, 'libraryDir')]);
  return { ...serverConfig(coreApi), DATABASE_DIR: databaseDir.value, LIBRARY_DIR: libraryDir.value };
}

// The folder as it will be kept, or '' to clear it. Throws JobFieldError.
function checkFolder(name, text) {
  let value = typeof text === 'string' ? text.trim() : '';
  if (value === '') return '';
  const bad = `${FOLDERS[name].what} must be a full path, starting with "/".`;
  if (value.length > MAX_PATH_CHARS) throw new fields.JobFieldError(bad);
  try {
    fields.sitePath(value, FOLDERS[name].what); // a site path, as before
  } catch (err) {
    throw new fields.JobFieldError(bad);
  }
  if (value.length > 1) value = value.replace(/\/+$/, '') || '/';
  return value;
}

// What is in the folder, as far as this backend can see: { problem: null } when
// it holds af3.bin (or af3.bin.zst), otherwise { problem: <what to tell> }.
// A folder this backend may not read tells nothing: not a problem (the job
// itself runs as someone who may be able to).
async function checkModelFolder(folder) {
  if (!folder) return { problem: null };
  let names;
  try {
    names = await fs.readdir(folder);
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return { problem: MODEL_PARAMS_NOT_FOUND };
    return { problem: null };
  }
  return names.some(name => name === 'af3.bin' || name === 'af3.bin.zst')
    ? { problem: null }
    : { problem: MODEL_PARAMS_NO_MODEL };
}

async function saveFolder(db, name, value, userId) {
  if (value === '') {
    await db.query('DELETE FROM abcfold_site_settings WHERE setting_key = ?', [FOLDERS[name].key]);
    return;
  }
  await db.query(
    `INSERT INTO abcfold_site_settings (setting_key, setting_value, updated_by) VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value), updated_by = VALUES(updated_by)`,
    [FOLDERS[name].key, value, userId]
  );
}

module.exports = { FOLDER_NAMES, folder, modelParams, site, checkModelFolder, checkFolder, saveFolder, MODEL_PARAMS_MISSING };
