// Every date column of this module's tables is sorted by the real moment: the
// column hands core's sorter (useSortedRows, type 'date') the raw value, never
// the dd/MM/yyyy text. Tables here: Genetic databases (Data date, Last updated)
// and its History (Started, Ended). The Results job list is cards, newest
// first by the created_at TIMESTAMP column on the server.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const read = file => fs.readFileSync(path.join(__dirname, '..', 'frontend', file), 'utf8');
const plain = src => src.replace(/^import .*$/gm, '').replace(/^export /gm, '');
const sandbox = { module: { exports: {} } };
vm.runInNewContext(
  `${plain(read('slurmTimes.js'))}\n${plain(read('databaseText.js'))}\n${plain(read('databaseColumns.js'))}\nmodule.exports = { DATABASE_COLUMNS, historyColumns };`,
  sandbox
);
const { DATABASE_COLUMNS, historyColumns } = sandbox.module.exports;

// What core's sorter does with a type 'date' column: raw value in (number =
// milliseconds, text = ISO), empties last, ascending or descending.
function coreSort(rows, column, direction) {
  const { value, type } = column;
  assert.strictEqual(type, 'date', 'a date column says so');
  const key = row => {
    const raw = value(row);
    if (raw === null || raw === undefined || raw === '') return null;
    const when = typeof raw === 'number' ? raw : Date.parse(raw);
    assert.ok(!Number.isNaN(when), `unusable value reaches the sorter: ${raw}`);
    return when;
  };
  const filled = rows.filter(r => key(r) !== null).sort((a, b) => (direction === 'asc' ? key(a) - key(b) : key(b) - key(a)));
  return filled.concat(rows.filter(r => key(r) === null));
}

// 31/12/2025, 10/11/2026, 05/12/2026, 09/12/2026 09:00 and 09/12/2026 14:59
const MOMENTS = [
  new Date(2025, 11, 31, 12, 0), new Date(2026, 10, 10, 12, 0), new Date(2026, 11, 5, 12, 0),
  new Date(2026, 11, 9, 9, 0), new Date(2026, 11, 9, 14, 59)
];
const labels = ['31/12/2025', '10/11/2026', '05/12/2026', '09/12/2026 09:00', '09/12/2026 14:59'];
const shuffled = [3, 0, 4, 2, 1];

// the same moments as an API may hand them: ms, seconds, text in ISO
const FORMS = {
  milliseconds: d => d.getTime(),
  seconds: d => Math.floor(d.getTime() / 1000),
  'ISO text': d => d.toISOString(),
  'seconds as text': d => String(Math.floor(d.getTime() / 1000))
};

function check(columns, key, field) {
  for (const [form, make] of Object.entries(FORMS)) {
    const rows = shuffled.map(i => ({ i, [field]: make(MOMENTS[i]) }));
    const ascending = coreSort(rows, columns[key], 'asc').map(r => labels[r.i]);
    assert.deepStrictEqual(ascending, labels, `${key} ascending, ${form}`);
    const descending = coreSort(rows, columns[key], 'desc').map(r => labels[r.i]);
    assert.deepStrictEqual(descending, [...labels].reverse(), `${key} descending, ${form}`);
    // a missing or unusable date goes last either way
    const withEmpty = [{ i: 9, [field]: null }, ...rows, { i: 8, [field]: 'Unknown' }];
    for (const direction of ['asc', 'desc']) {
      assert.deepStrictEqual(coreSort(withEmpty, columns[key], direction).slice(-2).map(r => r.i).sort(), [8, 9], `${key} empties last`);
    }
  }
}

test('Genetic databases table: Last updated sorts by the real moment', () => check(DATABASE_COLUMNS, 'updatedAt', 'updatedAt'));
test('History table: Started and Ended sort by the real moment', () => {
  const columns = historyColumns(job => job.databaseId);
  check(columns, 'started', 'startedAt');
  check(columns, 'ended', 'endedAt');
});

test('Genetic databases table: Data date (a plain day) sorts by the day, not the dd/MM/yyyy text', () => {
  const days = ['2025-12-31', '2026-11-10', '2026-12-05', '2026-12-09', '2026-12-09T14:59:00'];
  const rows = [3, 0, 4, 2, 1].map(i => ({ i, dataDate: days[i] }));
  assert.deepStrictEqual(coreSort(rows, DATABASE_COLUMNS.dataDate, 'asc').map(r => r.i), [0, 1, 2, 3, 4]);
  assert.deepStrictEqual(coreSort(rows, DATABASE_COLUMNS.dataDate, 'desc').map(r => r.i), [4, 3, 2, 1, 0]);
});

test('no date column is sorted by its text, and no table sorts with a sort of its own', () => {
  const columnSource = read('databaseColumns.js');
  assert.strictEqual((columnSource.match(/type: 'date'/g) || []).length, 4);
  assert.doesNotMatch(columnSource, /formatDay|formatDateTime|toLocale|localeCompare/);
  for (const file of fs.readdirSync(path.join(__dirname, '..', 'frontend', 'components'))) {
    assert.doesNotMatch(read(`components/${file}`), /\.sort\(|localeCompare/, file);
  }
  // the lists behind the screens are ordered by the TIMESTAMP/DATETIME column itself
  const routes = fs.readFileSync(path.join(__dirname, '..', 'backend', 'routes', 'abcfoldRoutes.js'), 'utf8');
  assert.match(routes, /ORDER BY created_at DESC/);
});
