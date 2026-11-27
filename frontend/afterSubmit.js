// What the Results tab should show when it is opened because a job has just
// been submitted from the Run tab. Its saved state (the project filter, an
// open job) must not hide that job: a filter on another project moves to the
// job's project, and another open job gives way to the list. A resubmitted
// job that was open stays open.
//
// submitted: { projectId, jobId } (jobId only for a resubmit), or null for an
// ordinary visit, which keeps the saved state as it is.
export function resultsStateAfterSubmit(filter, view, submitted) {
  if (!submitted) return { filter, view };
  const hidesIt = Boolean(filter) && Boolean(submitted.projectId) && String(filter) !== String(submitted.projectId);
  const sameJob = Boolean(view) && Boolean(submitted.jobId) && String(view.jobId) === String(submitted.jobId);
  return {
    filter: hidesIt ? Number(submitted.projectId) : filter,
    view: sameJob ? view : null
  };
}
