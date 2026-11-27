// Which project a job belongs to, and what its owner may do there.
//
// Science owns projects; this module never imports it. Membership is asked of
// core (coreApi.projects.access - docs/MFF-Core_module-core-api.md,
// "Projects"), which fails closed. The rules (docs/MFF-Module-Science_projects.md):
// reading a project is needed to see anything in it, write is needed to run a
// job in it, and neither an archived project nor the "Project template" takes
// new runs, even for someone who has write access to it.

// { state: 'ok', canRead, canWrite, archived, isTemplate, project } or
// { state: 'unavailable', error } when core cannot answer (no projects
// provider, an older core, a failure). Never throws.
async function projectAccess(coreApi, userOrId, projectId) {
  if (!coreApi.projects || typeof coreApi.projects.access !== 'function') {
    return { state: 'unavailable', error: 'This core does not provide projects.' };
  }
  try {
    const r = await coreApi.projects.access(userOrId, projectId);
    if (!r || !r.ok) return { state: 'unavailable', error: (r && r.error) || 'Projects are not available right now.' };
    return {
      state: 'ok',
      canRead: !!r.can_read,
      canWrite: !!r.can_write,
      archived: !!(r.project && r.project.archived),
      isTemplate: !!(r.project && r.project.is_template),
      project: r.project || null
    };
  } catch (err) {
    return { state: 'unavailable', error: err.message };
  }
}

// null when a job may be run in the project, else why not:
// { status, message, retryable } - retryable only when the answer may change by
// itself (core could not decide), never for a real refusal. A deleted or
// unreadable project is a real "no" (core answers ok with access 'none'), and
// so is a user core does not know. Core does not look at the account's status
// here: a disabled user's queued job is stopped by callModuleAsUser /
// getUserWorkspacePathForUserId refusing them.
function whyCannotRun(access) {
  if (access.state !== 'ok') {
    const permanent = /unknown user/i.test(String(access.error));
    return { status: permanent ? 403 : 503, message: `Projects are not available right now: ${access.error}`, retryable: !permanent };
  }
  if (!access.canRead) return { status: 403, message: 'You do not have access to this project.', retryable: false };
  // Administrators and developers have write on every project, the template
  // included, so write access alone does not keep new jobs out of it.
  if (access.isTemplate) return { status: 409, message: 'The Project template only holds older work: choose another project.', retryable: false };
  if (access.archived) return { status: 409, message: 'This project is archived: no new jobs can be run in it.', retryable: false };
  if (!access.canWrite) return { status: 403, message: 'You can only read this project: running a job needs write access.', retryable: false };
  return null;
}

// A project id from a request body or a stored row: a positive whole number
// (given as number or text), else null.
function parseProjectId(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (!/^[0-9]+$/.test(String(value).trim())) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

// For a list of jobs: which of their projects this user may read, asking once
// per distinct project. Returns { unavailable: error } or
// { projects: Map<id, project|null> } holding only the readable ones.
async function readableProjects(coreApi, user, projectIds) {
  const projects = new Map();
  for (const id of new Set(projectIds)) {
    const access = await projectAccess(coreApi, user, id);
    if (access.state !== 'ok') return { unavailable: access.error };
    if (access.canRead) projects.set(id, access.project);
  }
  return { projects };
}

module.exports = { projectAccess, whyCannotRun, parseProjectId, readableProjects };
