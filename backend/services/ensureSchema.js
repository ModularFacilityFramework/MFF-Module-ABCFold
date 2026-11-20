// Makes sure the live tables have every column backend/db/schema.sql defines.
//
// Why this exists: schema.sql stays the single source of truth, and core adds
// new columns to an existing table when the module is updated (see
// docs/MFF-Core_module-database-provisioning.md, "Schema diffing"). But when
// that step did not happen or did not reach a column - a code-only deploy, an
// Update that stopped part-way, an Apply Schema never clicked - every query
// naming the new column fails ("Unknown column 'queued_at'") and the module is
// unusable until someone fixes the database by hand. So the module checks for
// itself, once when it starts, and adds what is missing.
//
// It does exactly what core's diffing does and no more: ADD COLUMN only, for a
// column that is nullable or has a DEFAULT (so it is safe on a table that
// already has rows). It never alters, renames or drops anything, never touches
// a table that does not exist yet (creating tables is core's CREATE TABLE IF
// NOT EXISTS), and a column it cannot add safely is reported, not attempted.
// It reads schema.sql itself, so there is no second list of columns to keep in
// step with it.
const fs = require('fs/promises');
const path = require('path');

const SCHEMA_PATH = path.join(__dirname, '..', 'db', 'schema.sql');
const NOT_A_COLUMN = /^(PRIMARY|UNIQUE|KEY|INDEX|CONSTRAINT|FOREIGN|FULLTEXT|SPATIAL|CHECK)\b/i;

// Removes "-- ..." comments (outside quotes) and splits `text` on commas that
// are not inside parentheses or quotes.
function splitTopLevel(text) {
  const parts = [];
  let current = '';
  let depth = 0;
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      current += ch;
      if (ch === '\\') { current += text[++i] || ''; } else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '-' && text[i + 1] === '-') {
      while (i < text.length && text[i] !== '\n') i++;
      current += '\n';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; current += ch; continue; }
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { parts.push(current); current = ''; continue; }
    current += ch;
  }
  if (current.trim()) parts.push(current);
  return parts.map(p => p.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

// [{ table, columns: [{ name, definition }] }] for every CREATE TABLE in the file.
function parseSchema(sql) {
  const tables = [];
  const header = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?`?(\w+)`?\s*\(/gi;
  let match;
  while ((match = header.exec(sql)) !== null) {
    // The body runs to the matching close paren (quotes and comments respected).
    let depth = 1;
    let quote = null;
    let i = header.lastIndex;
    for (; i < sql.length && depth > 0; i++) {
      const ch = sql[i];
      if (quote) {
        if (ch === '\\') i++; else if (ch === quote) quote = null;
      } else if (ch === '-' && sql[i + 1] === '-') {
        while (i < sql.length && sql[i] !== '\n') i++;
      } else if (ch === "'" || ch === '"' || ch === '`') quote = ch;
      else if (ch === '(') depth++;
      else if (ch === ')') depth--;
    }
    const body = sql.slice(header.lastIndex, i - 1);
    const columns = [];
    for (const item of splitTopLevel(body)) {
      if (NOT_A_COLUMN.test(item)) continue;
      const m = /^`?(\w+)`?\s+(.+)$/.exec(item);
      if (m) columns.push({ name: m[1], definition: m[2] });
    }
    tables.push({ table: match[1], columns });
  }
  return tables;
}

// Whether a column can be added to a table that already has rows.
function safeToAdd(definition) {
  if (/AUTO_INCREMENT/i.test(definition) || /PRIMARY\s+KEY/i.test(definition)) return false;
  if (/NOT\s+NULL/i.test(definition) && !/DEFAULT/i.test(definition)) return false;
  return true;
}

// pool: this module's own mariadb pool. Never throws; returns what it did.
async function ensureSchema(pool, { schemaPath = SCHEMA_PATH, log = console } = {}) {
  const result = { added: [], skipped: [], error: null };
  let conn;
  try {
    const tables = parseSchema(await fs.readFile(schemaPath, 'utf8'));
    conn = await pool.getConnection();
    for (const { table, columns } of tables) {
      const existing = await conn.query(
        'SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?',
        [table]
      );
      if (existing.length === 0) continue; // not created yet: core's CREATE TABLE IF NOT EXISTS does that
      const have = new Set(existing.map(row => String(row.name).toLowerCase()));
      for (const column of columns) {
        if (have.has(column.name.toLowerCase())) continue;
        if (!safeToAdd(column.definition)) {
          result.skipped.push(`${table}.${column.name}`);
          log.warn(`abcfold: column ${table}.${column.name} is missing and cannot be added automatically (NOT NULL without DEFAULT, or a key).`);
          continue;
        }
        try {
          await conn.query(`ALTER TABLE \`${table}\` ADD COLUMN \`${column.name}\` ${column.definition}`);
          result.added.push(`${table}.${column.name}`);
          log.log(`abcfold: added missing column ${table}.${column.name}`);
        } catch (err) {
          // 1060 = another process (or core's own Update) added it first.
          if (err && (err.errno === 1060 || /Duplicate column/i.test(err.message))) continue;
          result.skipped.push(`${table}.${column.name}`);
          log.error(`abcfold: could not add column ${table}.${column.name}: ${err.message}`);
        }
      }
    }
  } catch (err) {
    result.error = err.message;
    log.error(`abcfold: checking the database columns failed: ${err.message}`);
  } finally {
    if (conn) conn.release();
  }
  return result;
}

module.exports = { ensureSchema, parseSchema, safeToAdd };
