// Settings that belong to the whole site, not to one person: kept in the
// module's own database and changed on the Setup page by administrators and
// developers. (Per-person settings are abcfold_settings.)
//
// The AlphaFold 3 model parameters folder lives here. An older deployment may
// still have it as core's MODULE_ABCFOLD_MODEL_PARAMS; that value is used only
// while nothing is set in Setup.
const fs = require('fs/promises');
const fields = require('./jobFields');

const MODEL_PARAMS_KEY = 'model_params';
const MODEL_PARAMS_MISSING = 'The model parameters folder is not set in Setup; ask an administrator.';
const MODEL_PARAMS_NOT_FOUND = 'The model parameters folder set in Setup does not exist on the server; ask an administrator.';
const MODEL_PARAMS_NO_MODEL = 'The model parameters folder set in Setup does not hold the AlphaFold 3 model file (af3.bin or af3.bin.zst); ask an administrator.';
const BAD_MODEL_PARAMS = 'The model parameters folder must be a full path, starting with "/".';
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

// What a job uses: { value, source } with source 'setup', 'server' (the older
// core setting) or null when nothing is set.
async function modelParams(coreApi, db) {
  const fromSetup = await stored(db, MODEL_PARAMS_KEY);
  if (fromSetup) return { value: fromSetup, source: 'setup', stored: fromSetup };
  const config = (typeof coreApi.getModuleConfig === 'function' && coreApi.getModuleConfig()) || {};
  const fromServer = typeof config.MODEL_PARAMS === 'string' ? config.MODEL_PARAMS.trim() : '';
  return fromServer ? { value: fromServer, source: 'server', stored: '' } : { value: '', source: null, stored: '' };
}

// The folder as it will be kept, or '' to clear it. Throws JobFieldError.
function checkModelParams(text) {
  let value = typeof text === 'string' ? text.trim() : '';
  if (value === '') return '';
  if (value.length > MAX_PATH_CHARS) throw new fields.JobFieldError(BAD_MODEL_PARAMS);
  try {
    fields.sitePath(value, 'The model parameters folder'); // a site path, as before
  } catch (err) {
    throw new fields.JobFieldError(BAD_MODEL_PARAMS);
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

async function saveModelParams(db, value, userId) {
  if (value === '') {
    await db.query('DELETE FROM abcfold_site_settings WHERE setting_key = ?', [MODEL_PARAMS_KEY]);
    return;
  }
  await db.query(
    `INSERT INTO abcfold_site_settings (setting_key, setting_value, updated_by) VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value), updated_by = VALUES(updated_by)`,
    [MODEL_PARAMS_KEY, value, userId]
  );
}

module.exports = { modelParams, checkModelFolder, checkModelParams, saveModelParams, MODEL_PARAMS_MISSING, BAD_MODEL_PARAMS };
