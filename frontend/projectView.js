// What a project tab shows. `selection` is what core's ProjectTabs hands the
// page (docs/MFF-Core_module-core-api.md, "Projects"); it is null on a core
// without project tabs.

// Whether a job belongs under the selected tab. With no project to select
// (no projects provider, or none at all) every job is shown. A job that has no
// project yet is an old one on its way into the "Project template", so it is
// shown there.
export function jobBelongsToTab(job, selection) {
  if (!selection || !selection.available || !selection.projectId) return true;
  if (job.project_id === null || job.project_id === undefined) return Boolean(selection.isTemplate);
  return String(job.project_id) === String(selection.projectId);
}

// The open job to start from when a project's Results are shown because a job
// has just been submitted in that project: another open job gives way to the
// list, so the new job is seen; a resubmitted job that was open stays open.
// submitted: { projectId, jobId } (jobId only for a resubmit), or null for an
// ordinary visit, which keeps the saved view as it is.
export function viewAfterSubmit(view, submitted, projectId) {
  if (!submitted || String(submitted.projectId) !== String(projectId)) return view;
  const sameJob = Boolean(view) && Boolean(submitted.jobId) && String(view.jobId) === String(submitted.jobId);
  return sameJob ? view : null;
}
