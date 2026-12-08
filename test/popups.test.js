// No "are you sure" popups: an action happens on click. Only a permanent delete
// (a job and its files, the two-step button on Results) asks first.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const files = dir => fs.readdirSync(dir, { withFileTypes: true })
  .flatMap(entry => (entry.isDirectory() ? files(path.join(dir, entry.name)) : [path.join(dir, entry.name)]));

test('no browser popup anywhere in the frontend', () => {
  for (const file of files(path.join(__dirname, '..', 'frontend')).filter(name => name.endsWith('.js'))) {
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /\b(window\.)?(confirm|alert|prompt)\(/, file);
  }
});

// The only new tab a screen of this module offers is the report's, which people
// asked to keep. (The report's own links are ABCFold's.)
test('the report is the only thing a screen offers in a new tab', () => {
  const found = [];
  for (const file of files(path.join(__dirname, '..', 'frontend')).filter(name => name.endsWith('.js'))) {
    const text = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /window\.open\(/, file);
    for (const line of text.split('\n').filter(l => l.includes('_blank'))) found.push(`${path.basename(file)}: ${line.trim()}`);
  }
  assert.deepStrictEqual(found, ['ResultsTab.js: <a href={reportUrl} target="_blank" rel="noopener noreferrer">open in a new tab</a>']);
});
