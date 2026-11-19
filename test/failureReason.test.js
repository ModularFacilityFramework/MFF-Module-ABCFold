// A failed job's stored reason: last lines of slurm.err plus Slurm's exit code.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { readLogTail, describeFailure } = require('../backend/services/failureReason');

async function tempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'abcfold-failure-'));
}

test('quotes the last lines of slurm.err and the exit code', async () => {
  const dir = await tempDir();
  const err = ['Traceback (most recent call last):', '  File "abcfold.py", line 173', 'IndexError: list index out of range'].join('\n');
  await fs.writeFile(path.join(dir, 'slurm.err'), `${err}\n`);
  const r = await describeFailure(dir, { state: 'FAILED', exitCode: '1:0', reason: 'None' });
  assert.strictEqual(r.exitCode, '1:0');
  assert.ok(r.reason.endsWith('IndexError: list index out of range'));
  assert.ok(r.reason.includes('line 173'));
  await fs.rm(dir, { recursive: true });
});

test('only the last lines of a long log are kept, and blank lines are skipped', async () => {
  const dir = await tempDir();
  const lines = [];
  for (let i = 1; i <= 100; i++) lines.push(`line ${i}`, '');
  await fs.writeFile(path.join(dir, 'slurm.err'), lines.join('\n'));
  const tail = await readLogTail(path.join(dir, 'slurm.err'), 5);
  assert.deepStrictEqual(tail.split('\n'), ['line 96', 'line 97', 'line 98', 'line 99', 'line 100']);
  await fs.rm(dir, { recursive: true });
});

test('a huge log is read from its end only', async () => {
  const dir = await tempDir();
  const big = `${'x'.repeat(200 * 1024)}\nfirst real line\nlast real line\n`;
  await fs.writeFile(path.join(dir, 'slurm.err'), big);
  const tail = await readLogTail(path.join(dir, 'slurm.err'), 2);
  assert.strictEqual(tail, 'first real line\nlast real line');
  await fs.rm(dir, { recursive: true });
});

test('missing or empty slurm.err falls back to Slurm\'s own reason, never nothing', async () => {
  const dir = await tempDir();
  const missing = await describeFailure(dir, { state: 'OUT_OF_MEMORY', exitCode: '0:125', reason: 'OutOfMemory' });
  assert.match(missing.reason, /OUT_OF_MEMORY: OutOfMemory/);
  assert.strictEqual(missing.exitCode, '0:125');

  await fs.writeFile(path.join(dir, 'slurm.err'), '');
  const empty = await describeFailure(dir, { state: 'FAILED', reason: 'None' });
  assert.match(empty.reason, /FAILED/);
  assert.strictEqual(empty.exitCode, null);
  await fs.rm(dir, { recursive: true });
});
