// A PAE page can only start its viewer in the sandbox if its setup script is
// asked for with crossorigin (see backend/services/reportPages.js).
const test = require('node:test');
const assert = require('node:assert');
const { adaptReportPage } = require('../backend/services/reportPages');

const adapt = text => adaptReportPage(Buffer.from(text, 'utf8')).toString('utf8');

test('the PAE page asks for its setup script with crossorigin', () => {
  assert.strictEqual(
    adapt('<script defer src=".pae_viewer/standalone/js/setup.js"></script>'),
    '<script crossorigin="anonymous" defer src=".pae_viewer/standalone/js/setup.js"></script>'
  );
});

test('nothing else in a page changes, not even a byte of other text', () => {
  const rest = '<p>Ångström é</p><script type="text/javascript" src=".pae_viewer/standalone/libs/ngl.js"></script>'
    + '<script type="module" src=".pae_viewer/src/modules/pae-viewer.js"></script>'
    + '<script type="application/json" id="session-data">{"a": "standalone/js/setup.js"}</script>';
  const tag = '<script defer src=".pae_viewer/standalone/js/setup.js"></script>';
  assert.strictEqual(adapt(rest + tag), rest + tag.replace('<script', '<script crossorigin="anonymous"'));
  const untouched = Buffer.from(rest, 'utf8');
  assert.strictEqual(adaptReportPage(untouched), untouched);
});

test('a page that already asks that way is left alone', () => {
  const tag = '<script crossorigin="anonymous" defer src=".pae_viewer/standalone/js/setup.js"></script>';
  assert.strictEqual(adapt(tag), tag);
});
