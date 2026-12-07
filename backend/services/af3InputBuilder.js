// Builds the AlphaFold3-dialect input JSON that `abcfold` expects as its
// first CLI argument (ABCFold wraps AF3 and several other structure
// predictors, but all of them consume this one input format - see
// https://github.com/rigdenlab/ABCFold).
//
// `dialect` + `version` are REQUIRED by AlphaFold3's own parser
// (folding_input.py's Input.from_json: dialect must be 'alphafold3',
// version one of 1-4) - abcfold passes top-level keys through untouched, so
// without them every job died in AF3 with "AlphaFold 3 input JSON must
// contain `dialect` and `version` fields" (a real failure, seen in a job's
// slurm.out). version 2 is known to work with this abcfold.

const { chainCopies, copyIds } = require('./copies');

// A protein asked for in several copies (checked by services/copies.js) becomes
// that many chains - one entry whose id is a list of chain ids. `copies` is the
// job's own number for its first protein; each entry may also carry its own.
function buildAf3Input({ name, sequences, modelSeeds, copies = 1 }) {
  const counts = chainCopies(sequences, copies).counts || [];
  // every id in use, so that no two proteins are given the same new one
  const used = sequences.map(entry => ({ id: entry.id }));
  const chainIds = (entry, n) => {
    const ids = copyIds(entry.id, n, used);
    if (n > 1) used.push(...ids.slice(1).map(id => ({ id })));
    return ids;
  };
  return {
    dialect: 'alphafold3',
    version: 2,
    name,
    sequences: sequences.map((entry, i) => {
      if (entry.type === 'protein') {
        return { protein: { id: chainIds(entry, counts[i] || 1), sequence: entry.sequence } };
      }
      if (entry.ccd) {
        return { ligand: { id: entry.id, ccdCodes: [entry.ccd] } };
      }
      return { ligand: { id: entry.id, smiles: entry.smiles } };
    }),
    modelSeeds
  };
}

function validateAf3Input(input) {
  const errors = [];
  if (!input.name) errors.push('name is required');
  if (!Array.isArray(input.sequences) || input.sequences.length === 0) {
    errors.push('at least one sequence entry is required');
  } else {
    input.sequences.forEach((entry, i) => {
      const inner = entry.protein || entry.ligand;
      if (!inner || !inner.id) errors.push(`sequence entry ${i + 1} is missing an id`);
    });
  }
  return errors;
}

module.exports = { buildAf3Input, validateAf3Input };
