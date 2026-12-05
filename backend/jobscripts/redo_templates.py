"""Redoes only the template search of a feature file that already has its
MSAs, with the AlphaPulldown environment's own program (the recipe of the
AlphaPulldown module). AlphaFold 3 searches templates when both MSAs are set
and templates is null; AlphaPulldown 2.9.0's own --keep_msas does not work with
every AlphaFold 3, hence the replaced function. Run with the same arguments as
create_individual_features.py."""
from absl import app
from alphafold3.common import folding_input
from alphapulldown.scripts import create_individual_features as program


def without_templates(chain):
    if not isinstance(chain, folding_input.ProteinChain):
        return chain
    if chain.unpaired_msa is None or chain.paired_msa is None:
        return chain
    fields = {'id': chain.id, 'sequence': chain.sequence, 'ptms': chain.ptms,
              'paired_msa': chain.paired_msa, 'unpaired_msa': chain.unpaired_msa, 'templates': None}
    for name in ('residue_ids', 'description'):
        if hasattr(chain, name):
            fields[name] = getattr(chain, name)
    return folding_input.ProteinChain(**fields)


if not hasattr(program, '_af3_chain_without_templates'):
    raise SystemExit('This AlphaPulldown version cannot redo templates alone.')
program._af3_chain_without_templates = without_templates
app.run(program.main)
