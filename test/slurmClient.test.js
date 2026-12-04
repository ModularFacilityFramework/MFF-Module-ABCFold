// Run with `npm test`. Checks how a failed call to the Slurm module is
// described to this module's users, for a signed-in user who is NOT a
// developer: core answers 404 when that user's role has no grant on the Slurm
// module (moduleAccessGate), 403 when Slurm itself refuses them.
const test = require('node:test');
const assert = require('node:assert');
const slurmClient = require('../backend/services/slurmClient');

// A `call` bound to one person, as slurmClient.asCaller() builds it.
function fakeCoreApi(result) {
  return slurmClient.asCaller({ callModule: async () => result }, 'Bearer x');
}

test('slurm module not granted to the caller (404) is reported as a 403 with a plain reason', async () => {
  const core = fakeCoreApi({ ok: false, status: 404, data: { error: 'Not found' }, error: 'Not found' });
  const partitions = await slurmClient.listGpuPartitions(core);
  assert.strictEqual(partitions.reason, 'no_slurm_module_access');
  assert.strictEqual(partitions.status, 403);
  assert.deepStrictEqual(partitions.data, []);
  assert.match(partitions.error, /granted access to the Slurm module/);

  const submit = await slurmClient.submitJob(core, { workDir: '/w', jobName: 'j' });
  assert.deepStrictEqual([submit.success, submit.status], [false, 403]);
  assert.match(submit.error, /granted access to the Slurm module/);

  const status = await slurmClient.getJobStatus(core, 12);
  assert.deepStrictEqual([status.success, status.status], [false, 403]);
});

test("Slurm's own per-user refusal (403) keeps its message and its own reason", async () => {
  const core = fakeCoreApi({ ok: false, status: 403, data: {}, error: 'not a registered Slurm user' });
  const r = await slurmClient.listGpuPartitions(core);
  assert.strictEqual(r.reason, 'no_slurm_access');
  assert.strictEqual(r.status, 403);
  assert.strictEqual(r.error, 'not a registered Slurm user');
});

test('module not installed / network failure (status 0) is "unreachable" and unchanged', async () => {
  const core = fakeCoreApi({ ok: false, status: 0, data: null, error: "Module 'slurm' is not installed/active" });
  const r = await slurmClient.listGpuPartitions(core);
  assert.strictEqual(r.reason, 'unreachable');
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.error, "Module 'slurm' is not installed/active");
});

test('a successful call has no failure reason', async () => {
  const core = fakeCoreApi({ ok: true, status: 200, data: [{ name: 'gpu', gpusPerNode: 4 }] });
  const r = await slurmClient.listGpuPartitions(core);
  assert.strictEqual(r.reason, null);
  assert.strictEqual(r.data.length, 1);
});

test('asUser acts through callModuleAsUser for that person, and never throws on an older core', async () => {
  const calls = [];
  const core = { callModuleAsUser: async (...args) => { calls.push(args); return { ok: true, status: 200, data: { jobId: '7' } }; } };
  const r = await slurmClient.submitJob(slurmClient.asUser(core, 42), { workDir: '/w', jobName: 'j' });
  assert.deepStrictEqual(r, { success: true, jobId: '7' });
  assert.deepStrictEqual(calls[0].slice(0, 4), [42, 'slurm', 'POST', '/external/jobs']);

  const old = await slurmClient.getJobStatus(slurmClient.asUser({}, 42), 7);
  assert.deepStrictEqual([old.success, old.status], [false, 0]);
});

test('a submit that got no answer is marked as unknown, so it is not sent again by itself', async () => {
  const said = fakeCoreApi({ ok: false, status: 409, data: { reason: 'slurm_timeout' }, error: 'sbatch did not answer' });
  assert.strictEqual((await slurmClient.submitJob(said, { workDir: '/w' })).unknown, true);

  const slow = slurmClient.asCaller({
    callModule: () => new Promise(resolve => setTimeout(() => resolve({ ok: false, status: 0, data: null, error: 'timed out' }), 60))
  }, 'Bearer x');
  assert.strictEqual((await slurmClient.submitJob(slow, { workDir: '/w' }, { timeoutMs: 50 })).unknown, true);

  // refused at once: nothing was sent, trying again later is safe
  const down = fakeCoreApi({ ok: false, status: 0, data: null, error: 'not installed' });
  assert.strictEqual((await slurmClient.submitJob(down, { workDir: '/w' })).unknown, undefined);
});
