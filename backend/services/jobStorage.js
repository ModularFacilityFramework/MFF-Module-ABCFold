// Where a job is checked for storage and written. A job in a project lives in
// the project OWNER's folder, so a member with write access needs no storage of
// their own (the user's rule). Core answers whose folder that is
// (coreApi.getProjectWorkspace, v0.1.355); this module never works it out.
//
// The person's own folder is used only where core cannot name an owner: an
// older core, or a projects module that does not send owner_id yet.

const NOT_AVAILABLE = 'Workspace storage is not available for this user.';

const refused = (status, error, retryable = false) => ({ active: false, status, error, retryable });

// The person's own folder, as core's workspace calls answer it.
function ownStorage(workspace, userId) {
  if (workspace.active) return { active: true, path: workspace.path, ownerId: userId };
  // 'forbidden' from a background call = core refused to act for this person
  // right now: not the job's fault, so it waits.
  return { ...refused(503, NOT_AVAILABLE), reason: workspace.reason };
}

// { active: true, path, ownerId } or { active: false, status, error, retryable }.
// userOrId: req.user or a user id. own: () => that person's own workspace.
async function jobStorage(coreApi, userOrId, projectId, own) {
  const userId = typeof userOrId === 'object' ? userOrId.id : userOrId;
  if (!projectId || typeof coreApi.getProjectWorkspace !== 'function') return ownStorage(await own(), userId);

  const answer = await coreApi.getProjectWorkspace(userOrId, projectId);
  if (answer.active) return { active: true, path: answer.path, ownerId: answer.owner_id };
  switch (answer.reason) {
    case 'no_owner': return ownStorage(await own(), userId);
    case 'no_access': return refused(403, 'You can only run jobs in a project you can write in.');
    case 'forbidden':
      return refused(503, `The project owner${answer.owner_label ? ` (${answer.owner_label})` : ''} has no storage, so no job can be written for this project.`);
    case 'unavailable': return refused(503, 'Projects are not available right now.', true);
    default: return refused(503, 'Workspace storage is not available for this project.');
  }
}

// A job's folder. Job numbers are per person, so a job written into somebody
// else's folder carries the person's id as well, and the project it is for.
// Always one level below module-ABCFold (see jobFiles.js).
function jobFolder(storage, userId, jobNumber, projectId) {
  const name = storage.ownerId === userId ? `J${jobNumber}` : `project-${projectId}-U${userId}-J${jobNumber}`;
  return `${storage.path}/module-ABCFold/${name}`.replace(/\/+/g, '/');
}

module.exports = { jobStorage, jobFolder, NOT_AVAILABLE };
