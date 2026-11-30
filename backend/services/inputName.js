// The name of a job's input JSON. The Run tab sends back the name its script
// preview used (the script refers to it), so it comes from the browser - and
// it is joined into a path the backend writes to. It must be a plain file
// name, and not one of the other files of a job.
const OTHER_JOB_FILES = ['job.json'];
const BAD_INPUT_NAME = 'The input file name must be a plain file name ending in .json';

function isInputJsonName(name) {
  return typeof name === 'string' && name.length <= 255
    && /^[\w-][\w.-]*\.json$/.test(name) && !OTHER_JOB_FILES.includes(name);
}

// The name to save a job under: the browser's one when its script goes with it
// (an edited or previewed script), else the freshly made one. null: the
// browser's name is not acceptable.
function chooseInputJsonName(sent, fresh, scriptIsSent) {
  if (!scriptIsSent || typeof sent !== 'string' || !sent.trim()) return fresh;
  return isInputJsonName(sent) ? sent : null;
}

module.exports = { isInputJsonName, chooseInputJsonName, BAD_INPUT_NAME };
