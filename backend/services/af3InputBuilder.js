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

const { chainCopies, assignChainIds } = require('./copies');

// A protein asked for in several copies (checked by services/copies.js) becomes
// that many chains - one entry whose id is a list of chain ids. `copies` is the
// job's own number for its first protein; each entry may also carry its own.
// The chain ids are made here (A, B, C ...), never taken from the entries: what
// a user types as an entry's name is only a label, and AlphaFold 3 refuses
// anything but upper-case letters as a chain id.
function buildAf3Input({ name, sequences, modelSeeds, copies = 1 }) {
  const counts = chainCopies(sequences, copies).counts || sequences.map(() => 1);
  const ids = assignChainIds(counts);
  return {
    dialect: 'alphafold3',
    version: 2,
    name,
    sequences: sequences.map((entry, i) => {
      if (entry.type === 'protein') {
        return { protein: { id: ids[i], sequence: entry.sequence } };
      }
      if (entry.ccd) {
        return { ligand: { id: ids[i], ccdCodes: [entry.ccd] } };
      }
      return { ligand: { id: ids[i], smiles: entry.smiles } };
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
