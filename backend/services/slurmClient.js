// Thin wrapper around coreApi.callModule() for the Slurm module's own
// /external/* routes. There is no coreApi.slurm.* and never will be - core
// stays generic on principle (see docs/MFF-Core_module-core-api.md's
// callModule section); naming and interpreting a specific module's API is
// this module's own job, built on top of that one generic primitive.
//
// Every function here takes the CALLING USER's own token
// (req.headers.authorization, passed straight through - never a service/
// admin identity) and coreApi itself. callModule never throws - "module
// not installed", network errors, and non-2xx responses all come back as
// { ok: false, status, error } uniformly - so none of these wrappers need
// try/catch either, they just check r.ok.

async function getResourceProfile(coreApi, token, gpuCount) {
  const r = await coreApi.callModule(token, 'slurm', 'GET', '/external/resource-profile', { params: { gpuCount } });
  return r.ok ? r.data : null;
}

async function listGpuPartitions(coreApi, token) {
  const r = await coreApi.callModule(token, 'slurm', 'GET', '/external/gpu-partitions');
  return r.ok ? r.data : [];
}

async function submitJob(coreApi, token, { userWorkspacePath, scriptContent, inputFiles, jobName }) {
  const r = await coreApi.callModule(token, 'slurm', 'POST', '/external/jobs', {
    body: { userWorkspacePath, scriptContent, inputFiles, jobName }
  });
  if (!r.ok) return { success: false, error: r.error, status: r.status };
  return { success: true, jobId: r.data.jobId };
}

async function getJobStatus(coreApi, token, jobId) {
  const r = await coreApi.callModule(token, 'slurm', 'GET', `/external/jobs/${jobId}`);
  if (!r.ok) return { success: false, error: r.error, status: r.status };
  return { success: true, ...r.data };
}

async function listJobFiles(coreApi, token, jobId) {
  const r = await coreApi.callModule(token, 'slurm', 'GET', `/external/jobs/${jobId}/files`);
  return r.ok ? r.data : [];
}

async function downloadJobFile(coreApi, token, jobId, filename) {
  const r = await coreApi.callModule(token, 'slurm', 'GET', `/external/jobs/${jobId}/files/${filename}`);
  if (!r.ok) return null;
  return r.data; // Buffer for binary files, string for text/JSON - callModule's own content-type handling
}

module.exports = { getResourceProfile, listGpuPartitions, submitJob, getJobStatus, listJobFiles, downloadJobFile };
