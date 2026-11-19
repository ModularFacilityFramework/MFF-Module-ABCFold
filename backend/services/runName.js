// The name an ABCFold job is RUN under, as opposed to the name the user typed.
//
// Why this exists: AlphaFold 3 writes its output folder under a sanitised
// form of the input JSON's "name" (output/my_test for "my test"), while
// ABCFold then searches output/ with the RAW name (re.compile(f"^{name}.*",
// re.IGNORECASE) in abcfold.py, name = the JSON's "name", unescaped). With a
// name that contains a space (or anything else AF3 rewrites) that search
// finds nothing and ABCFold dies with an IndexError after AF3 has already
// run - the other models never start (a real production job, "my test").
// So the "name" written into the input JSON is already the sanitised form,
// and both tools then agree on one string. As a side effect the unescaped
// regex can no longer meet "(", "[", "+", "?" ... - none survive the rule.
//
// The rule is the one in the AlphaFold 3 this cluster's jobs actually run
// (/path/to/software/alphafold3/src/alphafold3/common/folding_input.py,
// v3.0.2, Input.sanitised_name - read by a production check, 2026-11):
//   name.replace(' ', '_'), then keep only [A-Za-z0-9_.-]
// CASE IS PRESERVED there ("Prot1" -> output/Prot1). An older AF3 3.0.1 copy
// in the conda env's site-packages lower-cases first; it is not the one that
// runs, and abcfold's IGNORECASE search would match either way. Any change
// to AF3's rule has to be mirrored here.
//
// The user's own name is never changed - it is what the app shows and what
// the job list carries; this is stored beside it as abcfold_jobs.run_name.
function sanitiseRunName(name) {
  return String(name === undefined || name === null ? '' : name)
    .replace(/ /g, '_')
    .replace(/[^A-Za-z0-9_\-.]/g, '');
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
