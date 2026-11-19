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

// The name of a job's download (the zip and its top folder): "J<number>-<the
// name the user gave, made safe for a file name>", e.g. J5-my_test. It is
// built from the user's own name - never from run_name, which is NULL on jobs
// created before it existed and is AlphaFold 3's cleaned-up form anyway.
// Made safe: accents are stripped (é -> e), spaces and every other character
// outside A-Z a-z 0-9 . _ - become "_", repeats collapse, and leading/trailing
// "_", "." and "-" go (no hidden or odd-looking names). Falls back to just
// "J<number>" when nothing usable is left, and never produces the text
// "null" or "undefined" from a missing value.
function archiveBaseName(job) {
  const number = job && job.job_number !== null && job.job_number !== undefined ? job.job_number : (job && job.id);
  const prefix = number !== null && number !== undefined ? `J${number}` : 'job';
  const rawName = job && typeof job.name === 'string' ? job.name : '';
  const safe = rawName
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/_{2,}/g, '_')
    .replace(/^[_.-]+|[_.-]+$/g, '');
  return safe ? `${prefix}-${safe}` : prefix;
}

module.exports = { sanitiseRunName, resolveRunName, archiveBaseName };
