// Copies of the proteins of a job (homo- and mixed hetero-oligomers). A protein
// entry's own "copies" is for that entry; the job's "copies" is for its first
// protein.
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
const NOT_FOR_LIGANDS = 'Copies are for protein entries only.';
const TWO_COUNTS = 'The first protein has two different numbers of copies.';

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

// A, B, ... Z, AA, AB, ... (like spreadsheet columns).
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

const given = value => value !== undefined && value !== null && String(value).trim() !== '';

// How many chains each entry of the job is, as { counts } (same order as
// `sequences`) or { error }. `firstCopies` is the job's own "copies".
function chainCopies(sequences, firstCopies = 1) {
  const first = firstProtein(sequences);
  const counts = [];
  for (const entry of sequences || []) {
    const parsed = parseCopies(entry ? entry.copies : undefined);
    if (parsed.error) return parsed;
    let n = parsed.copies;
    if (n > 1 && entry.type !== 'protein') return { error: NOT_FOR_LIGANDS };
    if (entry === first && firstCopies > 1) {
      if (given(entry.copies) && n !== firstCopies) return { error: TWO_COUNTS };
      n = firstCopies;
    }
    counts.push(n);
  }
  return { counts };
}

// "A \u00d72, B \u00d73" for a job in which a protein other than the first is
// repeated; null otherwise (the first protein's own number is kept apart).
function copiesSummary(sequences, firstCopies = 1) {
  const { counts } = chainCopies(sequences, firstCopies);
  if (!counts) return null;
  const first = firstProtein(sequences);
  if (!sequences.some((entry, i) => entry !== first && counts[i] > 1)) return null;
  const ids = assignChainIds(counts);
  return sequences.map((entry, i) => {
    if (entry.type !== 'protein') return null;
    const label = String(entry.id === undefined || entry.id === null ? '' : entry.id).trim() || [].concat(ids[i])[0];
    return `${label} \u00d7${counts[i]}`;
  }).filter(Boolean).join(', ');
}

// The chain ids of a job, handed out in order to every entry (a protein once
// per copy, a ligand once): A, B, C ... Z, AA, AB ... Never what the user typed:
// AlphaFold 3 accepts upper-case letters only, and what the user types in the
// "name" box is just a label. Returns one item per entry, a plain id for a
// single chain and a list for a protein with several copies.
function assignChainIds(counts) {
  const names = chainIdNames();
  return counts.map(n => {
    const ids = Array.from({ length: n }, () => names.next().value);
    return ids.length === 1 ? ids[0] : ids;
  });
}

module.exports = {
  MIN_COPIES, MAX_COPIES, BAD_COPIES, NOT_FOR_LIGANDS, TWO_COUNTS,
  parseCopies, firstProtein, chainCopies, copiesSummary, assignChainIds, chainIdNames
};
