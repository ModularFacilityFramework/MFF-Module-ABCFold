// The name of a job's input JSON, checked again before a saved name is used to
// write a file: a plain file name, and not one of the other files of a job.
const OTHER_JOB_FILES = ['job.json'];
const BAD_INPUT_NAME = 'The input file name must be a plain file name ending in .json';

function isInputJsonName(name) {
  return typeof name === 'string' && name.length <= 255
    && /^[\w-][\w.-]*\.json$/.test(name) && !OTHER_JOB_FILES.includes(name);
}

module.exports = { isInputJsonName, BAD_INPUT_NAME };
