// The two changes to a report page (see backend/services/reportPages.js): its
// links stay in the frame, and a PAE page asks for its setup script with
// crossorigin so that its viewer can start in the sandbox.
const test = require('node:test');
const assert = require('node:assert');
const { adaptReportPage, STAY_HERE } = require('../backend/services/reportPages');

const adaptAll = text => adaptReportPage(Buffer.from(text, 'utf8')).toString('utf8');
// the page without the added click script, to look at the other change alone
const adapt = text => adaptAll(text).replace(STAY_HERE, '');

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
  assert.strictEqual(adapt(rest), rest);
});

test('a page that already asks that way is left alone', () => {
  const tag = '<script crossorigin="anonymous" defer src=".pae_viewer/standalone/js/setup.js"></script>';
  assert.strictEqual(adapt(tag), tag);
});

test('every page gets the click script once, where it does not change how the page is drawn', () => {
  assert.strictEqual(adaptAll('<!DOCTYPE html><html><head lang="en"><title>x</title></head></html>'),
    `<!DOCTYPE html><html><head lang="en">${STAY_HERE}<title>x</title></head></html>`);
  assert.strictEqual(adaptAll('<!doctype html><header>é</header>'), `<!doctype html>${STAY_HERE}<header>é</header>`);
  assert.strictEqual(adaptAll('<p>bare</p>'), `${STAY_HERE}<p>bare</p>`);
});

test('the click script sends a link to its own frame', () => {
  let click;
  const document = { addEventListener: (type, handler, capture) => { assert.deepStrictEqual([type, capture], ['click', true]); click = handler; } };
  new Function('document', STAY_HERE.replace(/^<script>|<\/script>$/g, ''))(document); // eslint-disable-line no-new-func
  const set = [];
  const link = { setAttribute: (name, value) => set.push([name, value]) };
  click({ target: { closest: selector => (selector === 'a,area' ? link : null) } });
  click({ target: { closest: () => null } });
  click({ target: {} });
  assert.deepStrictEqual(set, [['target', '_self']]);
});
