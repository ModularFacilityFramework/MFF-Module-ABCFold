// The name an ABCFold job is RUN under, as opposed to the name the user typed.
//
// Why this exists: AlphaFold 3 writes its output folder under a sanitised
// form of the input JSON's "name" (output/my_test for "my test"), while
// ABCFold then searches output/ with the RAW name (`^{name}.*`). With a name
// that contains a space (or anything else AF3 rewrites) that search finds
// nothing and ABCFold dies with an IndexError after AF3 has already run -
// the other models never start (a real production job, "my test"). So the
// "name" written into the input JSON is already the sanitised form, and both
// tools then agree on one string.
//
// The rule is AlphaFold 3's own (alphafold3/common/folding_input.py,
// Input.sanitised_name): lower-case, spaces to "_", then keep only
// [a-z0-9_.-]. Any change to AF3's rule has to be mirrored here.
//
// The user's own name is never changed - it is what the app shows and what
// the job list carries; this is stored beside it as abcfold_jobs.run_name.
function sanitiseRunName(name) {
  return String(name === undefined || name === null ? '' : name)
    .toLowerCase()
    .replace(/ /g, '_')
    .replace(/[^a-z0-9_\-.]/g, '');
}

// Never returns an empty name. "Empty" includes a name made only of dots
// ("..", "."): as a folder name those mean the current/parent directory, not
// a job. jobNumber (the per-owner J<n> number the user sees) is what the
// fallback uses - it exists before the row is inserted, the row id does not.
function resolveRunName(name, jobNumber) {
  const sanitised = sanitiseRunName(name);
  if (sanitised && !/^\.+$/.test(sanitised)) return sanitised;
  return jobNumber ? `job${jobNumber}` : 'job';
}

module.exports = { sanitiseRunName, resolveRunName };
