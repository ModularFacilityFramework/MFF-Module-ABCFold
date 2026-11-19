// "Download all": one streamed zip of a job folder, folder structure kept.
// The archives are checked by independent readers - Info-ZIP `unzip` and
// Python's zipfile - not by this module's own code.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, spawnSync } = require('child_process');
const { zipStream, listZipEntries, crc32 } = require('../backend/services/zipStream');

const haveUnzip = spawnSync('unzip', ['-v']).status === 0;
const havePython = spawnSync('python3', ['--version']).status === 0;

async function makeTree() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'abcfold-zip-'));
  await fs.mkdir(path.join(root, 'output', 'seed-1', 'deep'), { recursive: true });
  await fs.mkdir(path.join(root, 'empty-dir'));
  await fs.writeFile(path.join(root, 'submit.sh'), '#!/bin/bash\necho hi\n');
  await fs.writeFile(path.join(root, 'slurm.err'), '');
  await fs.writeFile(path.join(root, 'job.json'), JSON.stringify({ name: 'my test' }));
  await fs.writeFile(path.join(root, 'output', 'index.html'), '<html>report</html>');
  await fs.writeFile(path.join(root, 'output', 'seed-1', 'model.cif'), 'data_x\n'.repeat(5000));
  await fs.writeFile(path.join(root, 'output', 'seed-1', 'deep', 'plot.png'), crypto.randomBytes(300000));
  await fs.writeFile(path.join(root, 'output', 'name with spaces é.txt'), 'unicode name');
  return root;
}

async function writeZip(entries, file, options) {
  const handle = await fs.open(file, 'w');
  let maxChunk = 0;
  let chunks = 0;
  for await (const chunk of zipStream(entries, options)) {
    maxChunk = Math.max(maxChunk, chunk.length);
    chunks += 1;
    await handle.write(chunk);
  }
  await handle.close();
  return { maxChunk, chunks };
}

// name -> sha256 of its content, read by Python's zipfile
function pythonDigests(zipFile) {
  const out = execFileSync('python3', ['-c', `
import sys, zipfile, hashlib, json
z = zipfile.ZipFile(sys.argv[1])
assert z.testzip() is None
print(json.dumps({i.filename: hashlib.sha256(z.read(i)).hexdigest() for i in z.infolist()}))
`, zipFile], { encoding: 'utf8' });
  return JSON.parse(out);
}

async function expectedDigests(root, prefix, entries) {
  const expected = {};
  for (const e of entries) {
    expected[e.name] = crypto.createHash('sha256').update(await fs.readFile(e.filePath)).digest('hex');
  }
  assert.ok(Object.keys(expected).every(n => n.startsWith(`${prefix}/`)));
  return expected;
}

test('crc32 matches the standard check value and is incremental', () => {
  assert.strictEqual(crc32(Buffer.from('123456789')), 0xcbf43926);
  assert.strictEqual(crc32(Buffer.from('6789'), crc32(Buffer.from('12345'))), 0xcbf43926);
});

test('lists regular files only, with folder structure, skipping symlinks', async () => {
  const root = await makeTree();
  await fs.symlink('/etc/hostname', path.join(root, 'link-to-file'));
  await fs.symlink('/etc', path.join(root, 'link-to-dir'));
  const entries = await listZipEntries(root, 'J5-my_test');
  const names = entries.map(e => e.name);
  assert.deepStrictEqual(names, [
    'J5-my_test/job.json',
    'J5-my_test/output/index.html',
    'J5-my_test/output/name with spaces é.txt',
    'J5-my_test/output/seed-1/deep/plot.png',
    'J5-my_test/output/seed-1/model.cif',
    'J5-my_test/slurm.err',
    'J5-my_test/submit.sh'
  ]);
  assert.ok(!names.some(n => n.includes('link-to') || n.includes('..')));
  await fs.rm(root, { recursive: true });
});

test('the archive is valid and every file comes back byte-identical (unzip -t, Python zipfile)', { skip: !haveUnzip || !havePython }, async () => {
  const root = await makeTree();
  const entries = await listZipEntries(root, 'J5-my_test');
  const file = path.join(root, '..', `abcfold-${Date.now()}.zip`);
  await writeZip(entries, file);

  const tested = spawnSync('unzip', ['-tq', file], { encoding: 'utf8' });
  assert.strictEqual(tested.status, 0, tested.stdout + tested.stderr);
  assert.deepStrictEqual(pythonDigests(file), await expectedDigests(root, 'J5-my_test', entries));

  // Extracted with the real tool, the folder structure is what was on disk.
  const out = await fs.mkdtemp(path.join(os.tmpdir(), 'abcfold-unzip-'));
  execFileSync('unzip', ['-q', file, '-d', out]);
  const extracted = await fs.readFile(path.join(out, 'J5-my_test', 'output', 'seed-1', 'model.cif'), 'utf8');
  assert.strictEqual(extracted, 'data_x\n'.repeat(5000));
  await fs.rm(out, { recursive: true });
  await fs.rm(file);
  await fs.rm(root, { recursive: true });
});

test('zip64 entries and end records are valid too (forced with a tiny threshold)', { skip: !haveUnzip || !havePython }, async () => {
  const root = await makeTree();
  const entries = await listZipEntries(root, 'J1-x');
  const file = path.join(root, '..', `abcfold-z64-${Date.now()}.zip`);
  await writeZip(entries, file, { zip64Threshold: 1000 });

  const tested = spawnSync('unzip', ['-tq', file], { encoding: 'utf8' });
  assert.strictEqual(tested.status, 0, tested.stdout + tested.stderr);
  assert.deepStrictEqual(pythonDigests(file), await expectedDigests(root, 'J1-x', entries));
  await fs.rm(file);
  await fs.rm(root, { recursive: true });
});

test('an empty folder gives a valid, empty archive', { skip: !havePython }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'abcfold-zip-empty-'));
  const file = path.join(root, '..', `abcfold-empty-${Date.now()}.zip`);
  await writeZip(await listZipEntries(root, 'J1-x'), file);
  assert.deepStrictEqual(pythonDigests(file), {});
  await fs.rm(file);
  await fs.rm(root, { recursive: true });
});

test('a large file is produced in bounded chunks, not held in memory', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'abcfold-zip-big-'));
  // 48 MB of incompressible data
  const handle = await fs.open(path.join(root, 'big.bin'), 'w');
  for (let i = 0; i < 48; i++) await handle.write(crypto.randomBytes(1024 * 1024));
  await handle.close();
  const file = path.join(root, '..', `abcfold-big-${Date.now()}.zip`);
  const { maxChunk, chunks } = await writeZip(await listZipEntries(root, 'J1-x'), file);
  assert.ok(chunks > 100, `only ${chunks} chunks`);
  assert.ok(maxChunk <= 256 * 1024, `a chunk of ${maxChunk} bytes`);
  if (havePython) {
    const digests = pythonDigests(file);
    const sha = crypto.createHash('sha256').update(await fs.readFile(path.join(root, 'big.bin'))).digest('hex');
    assert.strictEqual(digests['J1-x/big.bin'], sha);
  }
  await fs.rm(file);
  await fs.rm(root, { recursive: true });
});

test('a file that cannot be read aborts the stream with an error (never a valid-looking archive)', async () => {
  const entries = [{ name: 'J1-x/gone.txt', filePath: '/nonexistent/abcfold/gone.txt', size: 10, mtime: new Date() }];
  await assert.rejects(async () => {
    // eslint-disable-next-line no-unused-vars
    for await (const chunk of zipStream(entries)) { /* drain */ }
  }, /ENOENT/);
});
