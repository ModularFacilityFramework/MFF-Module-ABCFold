// The two changes made to a report page as it is sent. The file on disk is not
// touched.
//
// 1. Nothing opens in a new tab or window. The report's links to its PAE plots
// and models ask for one, so each is turned back to the frame it was clicked in
// as it is clicked (they are made by the report's own script, so the page's
// text does not hold them). The sandbox refuses any other popup.
//
// 2. ABCFold's PAE pages end their setup with import('./pae-viewer-standalone.js'),
// called from a plain <script src=".../standalone/js/setup.js">. The report is
// sandboxed and so has no origin: to such a page that script came "from
// elsewhere", the browser gives its import() no base address
// ("Failed to resolve module specifier") and no plot is ever drawn. Asking for
// the script with crossorigin="anonymous" (the report's files allow that) makes
// it the page's own to the browser. The sandbox is as strict as before.

const SETUP_SCRIPT = /<script\b(?![^<>]*\scrossorigin)(?=[^<>]*\ssrc="[^"<>]*standalone\/js\/setup\.js")/g;

const STAY_HERE = '<script>document.addEventListener("click",function(e){'
  + 'var a=e.target.closest&&e.target.closest("a,area");if(a)a.setAttribute("target","_self")},true)</script>';

// After <head>, else after the doctype (before it would change how the page is
// drawn), else first.
function withStayHere(text) {
  const after = /<head\b[^<>]*>/i.exec(text) || /<!doctype[^<>]*>/i.exec(text);
  const at = after ? after.index + after[0].length : 0;
  return text.slice(0, at) + STAY_HERE + text.slice(at);
}

// PAE pages hold their data inline: a few MB each. Anything much bigger is not
// one, and is sent as it is.
const LARGEST_ADAPTED_PAGE = 64 * 1024 * 1024;

// `page` is a Buffer; latin1 keeps every byte as it was.
function adaptReportPage(page) {
  const text = page.toString('latin1');
  return Buffer.from(withStayHere(text.replace(SETUP_SCRIPT, '<script crossorigin="anonymous"')), 'latin1');
}

module.exports = { adaptReportPage, STAY_HERE, LARGEST_ADAPTED_PAGE };
