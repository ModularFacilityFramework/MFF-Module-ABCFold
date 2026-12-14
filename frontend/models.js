// The programs ABCFold can run, as they are called on screen. No RoseTTAFold3:
// the installed abcfold does not offer it (see abcfoldCommandBuilder.js).
export const MODEL_LABELS = {
  alphafold3: 'AlphaFold 3',
  boltz: 'Boltz',
  chai1: 'Chai-1',
  openfold3: 'OpenFold 3',
  protenix: 'Protenix'
};

// A job's stored list ("alphafold3,boltz") as words that can wrap.
export function modelNames(selected) {
  return String(selected || '').split(',').map(key => key.trim()).filter(Boolean)
    .map(key => MODEL_LABELS[key] || key).join(', ');
}
