// Builds the AlphaFold3/AlphaFold-Server-style input JSON that `abcfold`
// expects as its first CLI argument (ABCFold wraps AF3 and several other
// structure predictors, but all of them consume this one input format -
// see https://github.com/rigdenlab/ABCFold). This follows the public
// AlphaFold3/AlphaFold-Server input-JSON schema as documented there - it is
// NOT full JSON-Schema validation (no such dependency exists in this
// module), so spot-check the generated JSON against the actually-installed
// ABCFold version's expectations before first real use.

function buildAf3Input({ name, sequences, modelSeeds }) {
  return {
    name,
    sequences: sequences.map(entry => {
      if (entry.type === 'protein') {
        return { protein: { id: entry.id, sequence: entry.sequence } };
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
