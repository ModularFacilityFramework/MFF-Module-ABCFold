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

// MFF's own screens only: ABCFold's report keeps its own links, which open new
// tabs (the report frame's allow-popups is for them).
test('no screen of this module opens a new tab or window', () => {
  for (const file of files(path.join(__dirname, '..', 'frontend')).filter(name => name.endsWith('.js'))) {
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /window\.open\(|_blank/, file);
  }
});
