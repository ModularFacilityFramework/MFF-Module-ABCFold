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
  templates,
  customTemplatePath,
  ligandSmiles,
  ligandCcd,
  ligandChain,
  modelParamsPath,
  override,
  noVisuals
}) {
  if (!models || models.length === 0) {
    throw new Error('At least one model must be selected');
  }

  const parts = ['abcfold', inputJsonFilename, outputDir];
  models.forEach(model => {
    const flag = MODEL_FLAGS[model];
    if (!flag) throw new Error(`Unknown model: ${model}`);
    parts.push(flag);
  });
  if (mmseqs2) parts.push('--mmseqs2');
  if (templates) parts.push('--templates');
  if (customTemplatePath) parts.push('--custom_template', customTemplatePath);
  if (ligandSmiles) parts.push('--ligand_smiles', `"${ligandSmiles}"`);
  if (ligandCcd) parts.push('--ligand_ccd', ligandCcd);
  if (ligandChain) parts.push('--ligand_chain', ligandChain);
  if (modelParamsPath) parts.push('--model_params', modelParamsPath);
  if (override) parts.push('--override');
  if (noVisuals) parts.push('--no_visuals');
  // Always on, not user-configurable - a cluster job has no interactive
  // terminal to serve a UI to, and a known-working reference script for
  // this cluster always includes it.
  parts.push('--no_server');

  return parts.join(' ');
}

module.exports = { MODEL_FLAGS, buildAbcfoldCommand };
