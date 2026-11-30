// Every date on screen is day month year (frontend/dates.js).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'dates.js'), 'utf8').replace(/^export /gm, '');
const sandbox = { module: { exports: {} } };
vm.runInNewContext(`${source}\nmodule.exports = { formatDateTime };`, sandbox);
const { formatDateTime } = sandbox.module.exports;
// an older core: no coreApi.dates
const older = value => formatDateTime({}, value);

// built from local parts, so the expected text holds in any time zone
const local = new Date(2026, 1, 3, 4, 5, 59);

test('a date and time is shown as dd/MM/yyyy HH:mm', () => {
  assert.strictEqual(older(local.toISOString()), '03/02/2026 04:05');
  assert.strictEqual(older(new Date(2026, 10, 30, 23, 59).toISOString()), '30/11/2026 23:59');
});

test('Slurm times are read as epoch seconds, epoch milliseconds or text', () => {
  const ms = local.getTime();
  for (const value of [ms, String(ms), Math.floor(ms / 1000), String(Math.floor(ms / 1000)), '2026-02-03T04:05:59']) {
    assert.strictEqual(older(value), '03/02/2026 04:05', String(value));
  }
});

test('nothing is shown for a missing or unusable time', () => {
  for (const value of [null, undefined, '', ' ', 0, '0', -1, 'Unknown', 'N/A', NaN]) {
    assert.strictEqual(older(value), null, String(value));
  }
});

test('core\'s shared formatter writes the text, and gets numbers as milliseconds', () => {
  const given = [];
  const core = { dates: { formatDateTime: v => { given.push(v); return v === 'Unknown' ? '' : 'from core'; } } };
  assert.strictEqual(formatDateTime(core, 1793129625), 'from core');
  assert.strictEqual(formatDateTime(core, '1793129625000'), 'from core');
  assert.strictEqual(formatDateTime(core, '2026-11-30T14:05:00.000Z'), 'from core');
  assert.deepStrictEqual(given, [1793129625000, 1793129625000, '2026-11-30T14:05:00.000Z']);
  // nothing to show: core's empty answer, or a value it is never asked about
  assert.strictEqual(formatDateTime(core, 'Unknown'), null);
  for (const value of [null, undefined, '', 0, '0', -1]) assert.strictEqual(formatDateTime(core, value), null, String(value));
  assert.strictEqual(given.length, 4);
});
