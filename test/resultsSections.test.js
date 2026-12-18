// The large blocks of a job on the Results tab are sections: closed by default,
// opened with a click, and which are open is remembered per user.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const results = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'components', 'ResultsTab.js'), 'utf8');

test('every block of a job is a section, the report among them', () => {
  const list = /const SECTIONS = \[([\s\S]*?)\];/.exec(results)[1];
  assert.deepStrictEqual([...list.matchAll(/key: '(\w+)'/g)].map(m => m[1]),
    ['script', 'stdout', 'stderr', 'report', 'definition', 'msa', 'files']);
  assert.doesNotMatch(results, /tabBar|activeTab/);
});

test('all start closed, and the open ones are kept as page state', () => {
  assert.match(results, /const NONE_OPEN = \[\];/);
  assert.match(results, /coreApi\.usePageState\('abcfold\.results\.open', NONE_OPEN, Array\.isArray\)/);
  assert.match(results, /aria-expanded=\{open\} onClick=\{\(\) => toggleSection\(key\)\}/);
  assert.match(results, /\{open && <div className=\{styles\.sectionBody\}>/);
  // the report is not fetched while its section is closed
  assert.match(results, /if \(!reportOpen \|\| !selectedJobId\) return;/);
});

test('the script on the Run tab starts closed and stays as it was left', () => {
  const run = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'components', 'RunTab.js'), 'utf8');
  assert.match(run, /coreApi\.usePageState\('abcfold\.run\.scriptOpen', false,/);
  assert.match(run, /<details open=\{scriptOpen\}>[\s\S]*?setScriptOpen\(!scriptOpen\)[\s\S]*?className=\{styles\.scriptEditor\}[\s\S]*?<\/details>/);
});

test('the script preview on the Setup tab starts closed and stays as it was left', () => {
  const setup = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'components', 'SetupTab.js'), 'utf8');
  assert.match(setup, /coreApi\.usePageState\('abcfold\.setup\.scriptOpen', false,/);
  assert.match(setup, /<details open=\{scriptOpen\}>[\s\S]*?setScriptOpen\(!scriptOpen\)[\s\S]*?className=\{styles\.scriptEditor\}[\s\S]*?<\/details>/);
});

test('the Setup tab keeps an unsaved model parameters folder as a draft and saves it without asking', () => {
  const setup = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'components', 'SetupTab.js'), 'utf8');
  assert.match(setup, /coreApi\.usePageState\('abcfold\.setup\.modelParamsDraft', null,/);
  assert.match(setup, /api\.put\('\/abcfold\/site-settings', \{ modelParams: value \}\)/);
  assert.match(setup, /form\.modelParams\.canEdit \?/);
  // administrators see what is wrong with the folder, in the error colour
  assert.match(setup, /form\.modelParams\.problem && <p className=\{styles\.fieldError\}>/);
  assert.match(setup, /!form\.modelParams\.set && <p className=\{styles\.fieldError\}>/);
});

test('the Run tab calls the entry box a name, does not require it, and never sends it as a chain id', () => {
  const run = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'components', 'RunTab.js'), 'utf8');
  assert.match(run, /placeholder="name \(optional\)"/);
  assert.doesNotMatch(run, /Every entry needs an id/);
  assert.match(run, /function entryName\(/);
});

test('everyone in the project sees its jobs with the owner named; only the maker and staff may change them', () => {
  assert.match(results, /'No jobs in this project\.'/);
  assert.doesNotMatch(results, /No jobs of yours/);
  assert.match(results, /hasAnyRole\(\['administrator', 'developer'\]\)/);
  assert.match(results, /Owner: \{job\.owner_name\}/);
  assert.match(results, /Owner: \{selectedJob\.owner_name\}/);
  assert.match(results, /return staff \|\| job\.mine !== false;/);
  assert.match(results, /const mayDelete = changeable && canDelete;/);
  assert.match(results, /const offerDelete = mayChange\(job\) && canDelete/);
});
