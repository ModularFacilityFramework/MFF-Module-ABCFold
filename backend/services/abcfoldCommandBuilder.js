// Builds the `abcfold` CLI invocation:
//   abcfold <input_json> <output_dir> [flags]
// Model selection is mandatory (at least one of -a/-b/-c/-o/-p). No -r/
// RoseTTAFold3 flag exists - confirmed directly against the real,
// installed `abcfold --help` on this cluster (v1.1.2, whose own package
// summary is "Tool to run & compare AlphaFold3, Boltz, Chai-1, OpenFold3
// and Protenix" - RoseTTAFold3 was never part of this tool at all, not a
// flag this version dropped). A job requesting -r fails immediately with
// "abcfold: error: unrecognized arguments: -r" - real evidence, not a
// guess; don't re-add rosettafold3 without re-confirming against a real
// `abcfold --help` first.
// --ligand_smiles/--ligand_ccd/--ligand_chain are Boltz-2 AFFINITY SCORING
// flags - a separate concern from the structure-prediction ligands that
// belong in the input JSON's own `sequences` array (see af3InputBuilder.js).
//
// --database vs --mmseqs2: two mutually exclusive ways to build the alignment.
// --mmseqs2 sends the sequences to the public ColabFold service; --database
// points at a local sequence database for AlphaFold 3's own offline search.
// An explicit mmseqs2 choice wins. The database and the model parameters are
// site settings (core's configuration), never a user's.

const fields = require('./jobFields');

const MODEL_FLAGS = {
  alphafold3: '-a',
  boltz: '-b',
  chai1: '-c',
  openfold3: '-o',
  protenix: '-p'
};

function buildAbcfoldCommand({
  inputJsonFilename,
  outputDir,
  models,
  mmseqs2,
  // The input already holds every chain's MSAs and templates (shared MSA
  // library): no search of any kind.
  prepared,
  databaseDir,
  templates,
  customTemplatePath,
  ligandSmiles,
  ligandCcd,
  ligandChain,
  modelParamsPath,
  override,
  noVisuals,
  noServer
}) {
  if (!models || models.length === 0) {
    throw new Error('At least one model must be selected');
  }

  const parts = ['abcfold', inputJsonFilename, outputDir];
  models.forEach(model => {
    if (!Object.prototype.hasOwnProperty.call(MODEL_FLAGS, model)) throw new fields.JobFieldError('Unknown model.');
    parts.push(MODEL_FLAGS[model]);
  });
  if (!prepared) {
    if (mmseqs2) {
      parts.push('--mmseqs2');
    } else {
      parts.push('--database', fields.sitePath(databaseDir, 'The local sequence database'));
    }
    if (templates) parts.push('--templates');
  }
  if (customTemplatePath) parts.push('--custom_template', fields.shellQuote(customTemplatePath));
  if (ligandSmiles) parts.push('--ligand_smiles', fields.smiles(ligandSmiles));
  if (ligandCcd) parts.push('--ligand_ccd', fields.ccdCode(ligandCcd));
  if (ligandChain) parts.push('--ligand_chain', fields.chainId(ligandChain));
  if (modelParamsPath) parts.push('--model_params', fields.sitePath(modelParamsPath, 'The model parameters folder'));
  if (override) parts.push('--override');
  if (noVisuals) parts.push('--no_visuals');
  // --no_server only skips starting the local web server; the output page
  // (index.html) is still written. --no_visuals, by contrast, skips the
  // page entirely. Both are plain checkboxes on the Run tab.
  if (noServer) parts.push('--no_server');

  return parts.join(' ');
}

module.exports = { MODEL_FLAGS, buildAbcfoldCommand };
