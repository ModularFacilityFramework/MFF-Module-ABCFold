// The one change made to a report page as it is sent. The file on disk is not
// touched.
//
// ABCFold's PAE pages end their setup with import('./pae-viewer-standalone.js'),
// called from a plain <script src=".../standalone/js/setup.js">. The report is
// sandboxed and so has no origin: to such a page that script came "from
// elsewhere", the browser gives its import() no base address
// ("Failed to resolve module specifier") and no plot is ever drawn. Asking for
// the script with crossorigin="anonymous" (the report's files allow that) makes
// it the page's own to the browser. The sandbox is as strict as before.

const SETUP_SCRIPT = /<script\b(?![^<>]*\scrossorigin)(?=[^<>]*\ssrc="[^"<>]*standalone\/js\/setup\.js")/g;

// PAE pages hold their data inline: a few MB each. Anything much bigger is not
// one, and is sent as it is.
const LARGEST_ADAPTED_PAGE = 64 * 1024 * 1024;

// `page` is a Buffer; latin1 keeps every byte as it was.
function adaptReportPage(page) {
  const text = page.toString('latin1');
  const adapted = text.replace(SETUP_SCRIPT, '<script crossorigin="anonymous"');
  return adapted === text ? page : Buffer.from(adapted, 'latin1');
}

module.exports = { adaptReportPage, LARGEST_ADAPTED_PAGE };
