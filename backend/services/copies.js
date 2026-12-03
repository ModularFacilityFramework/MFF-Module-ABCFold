// Homo-oligomer: N copies of the job's first protein ("protein A").
//
// ABCFold takes ONE AlphaFold 3 format input JSON and converts it for every
// engine. In that format a `protein` entry whose `id` is a LIST of chain ids is
// that protein repeated, one chain per id (a plain string id is a single
// chain). So N copies is one entry with N ids - the list is kept, never a
// string, and never N separate entries: the abcfold README says Boltz fails on
// separate identical entities, and each separate entry would get its own MSA.
// The converters (read in abcfold's source, not run here): Boltz keeps the
// list as one entity with several ids, Chai-1 writes one record per id,
// Protenix writes count = number of ids, OpenFold3 passes the list through.
const MIN_COPIES = 1;
const MAX_COPIES = 50;

const BAD_COPIES = `The number of copies must be a whole number from ${MIN_COPIES} to ${MAX_COPIES}.`;

// The number of copies asked for, as { copies } or { error }. Nothing (not
// sent, null, empty text) means 1. A whole number or its digits as text is
// fine; anything else - 0, 51, 2.5, "two", 1e1 - is refused, never rounded.
function parseCopies(value) {
  if (value === undefined || value === null) return { copies: 1 };
  let n = value;
  if (typeof value === 'string') {
    if (value.trim() === '') return { copies: 1 };
    if (!/^\s*\d{1,4}\s*$/.test(value)) return { error: BAD_COPIES };
    n = Number(value);
  }
  if (typeof n !== 'number' || !Number.isInteger(n) || n < MIN_COPIES || n > MAX_COPIES) return { error: BAD_COPIES };
  return { copies: n };
}

// The first protein entry of a job: the one that gets copies.
function firstProtein(sequences) {
  return (sequences || []).find(entry => entry && entry.type === 'protein') || null;
}

// A, B, ... Z, AA, AB, ... (like spreadsheet columns): the ids handed out to
// extra copies.
function* chainIdNames() {
  for (let n = 1; ; n++) {
    let rest = n;
    let name = '';
    while (rest > 0) {
      const digit = (rest - 1) % 26;
      name = String.fromCharCode(65 + digit) + name;
      rest = (rest - 1 - digit) / 26;
    }
    yield name;
  }
}

// The chain ids of a protein with `copies` chains: its own id first, then new
// ones that no entry of the job uses (letters compare without case). `entries`
// is every entry of the job, the protein itself included.
function copyIds(ownId, copies, entries) {
  if (copies === 1) return ownId;
  const taken = new Set((entries || []).map(entry => String(entry.id).trim().toUpperCase()));
  const ids = [ownId];
  taken.add(String(ownId).trim().toUpperCase());
  for (const name of chainIdNames()) {
    if (ids.length === copies) break;
    if (taken.has(name)) continue;
    taken.add(name);
    ids.push(name);
  }
  return ids;
}

module.exports = { MIN_COPIES, MAX_COPIES, BAD_COPIES, parseCopies, firstProtein, copyIds };
