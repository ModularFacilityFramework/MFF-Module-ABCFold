// A Slurm or AlphaPulldown time of unknown unit is made readable for core's
// date formatter (frontend/slurmTimes.js); core writes the dd/MM/yyyy text.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'slurmTimes.js'), 'utf8').replace(/^export /gm, '');
const sandbox = { module: { exports: {} } };
vm.runInNewContext(`${source}\nmodule.exports = { momentOf, sortableDate };`, sandbox);
const { momentOf, sortableDate } = sandbox.module.exports;

test('epoch seconds become milliseconds, milliseconds and text stay', () => {
  assert.strictEqual(momentOf(1793129625), 1793129625000);
  assert.strictEqual(momentOf('1793129625'), 1793129625000);
  assert.strictEqual(momentOf(1793129625000), 1793129625000);
  assert.strictEqual(momentOf('1793129625000'), 1793129625000);
  assert.strictEqual(momentOf('2026-11-30T14:05:00.000Z'), '2026-11-30T14:05:00.000Z');
});

test('nothing is shown for a missing or unusable time', () => {
  for (const value of [null, undefined, '', ' ', 0, '0', -1, NaN]) {
    assert.strictEqual(momentOf(value), null, String(value));
  }
});

test('a sort key is the moment, or null for text that is not a date', () => {
  assert.strictEqual(sortableDate(1793129625), 1793129625000);
  assert.strictEqual(sortableDate('2026-11-30T14:05:00.000Z'), '2026-11-30T14:05:00.000Z');
  assert.strictEqual(sortableDate('Unknown'), null);
  assert.strictEqual(sortableDate(null), null);
});
