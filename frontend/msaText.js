// Words for where each chain's MSA came from (the report of a job that used
// the shared MSA library), for the screen and for a methods section. Dates are
// always day month year: `dateTime` formats a timestamp, and plain database
// dates ("2026-03-09") are turned round here.
const SEARCH = {
  mmseqs2: 'MMseqs2 (ColabFold server)',
  database: 'jackhmmer (a search of local sequence databases)'
};

// The MSA method of a job or a chain, by its name in the feature store.
export const METHOD_NAME = { jackhmmer: 'jackhmmer (local sequence databases)', mmseqs2: 'MMseqs2' };

// Where the exact set is recorded: its provenance file, by its checksum.
const provenanceText = chain => {
  if (!chain.provenance) return null;
  return chain.provenance.legacy
    ? 'no provenance file (an older set, read as jackhmmer)'
    : `provenance ${chain.provenance.sha256 ? chain.provenance.sha256.slice(0, 12) : 'recorded'}`;
};

export const dayMonthYear = value => {
  const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value || '');
  return parts ? `${parts[3]}/${parts[2]}/${parts[1]}` : null;
};

const chainName = chain => `Chain ${chain.ids.join(', ')}${chain.length ? ` (${chain.length} residues)` : ''}`;

const softwareText = software => [
  software.alphafold3 && `AlphaFold ${software.alphafold3}`,
  software.alphapulldown && `AlphaPulldown ${software.alphapulldown}`,
  software.abcfold && `ABCFold ${software.abcfold}`
].filter(Boolean).join(', ');

const databaseText = list => (list || []).filter(d => d.name).map(d => {
  const date = dayMonthYear(d.modified);
  return date ? `${d.name} (${date})` : d.name;
}).join(', ');

// One sentence about one chain.
export function chainText(chain, dateTime) {
  const parts = [];
  const when = chain.computedAt ? dateTime(chain.computedAt) : null;
  if (chain.source === 'library' || chain.source === 'library-fragment') {
    parts.push(chain.source === 'library'
      ? 'reused from the shared MSA library'
      : `reused from the shared MSA library: residues ${chain.range ? chain.range.join('–') : '?'} of a longer protein`);
    parts.push(`set ${chain.set}`);
    if (provenanceText(chain)) parts.push(provenanceText(chain));
    parts.push(`made with ${SEARCH[chain.computedWith] || 'an unrecorded search'}${when ? ` on ${when}` : ''}`);
    if (databaseText(chain.databases)) parts.push(`databases ${databaseText(chain.databases)}`);
    if (chain.software && softwareText(chain.software)) parts.push(softwareText(chain.software));
    const upTo = dayMonthYear(chain.maxTemplateDate);
    if (chain.templatesRedone) {
      parts.push(`templates searched again by this job${upTo ? `, up to ${upTo}` : ''}`);
      if (chain.writtenTo) parts.push(`added to the shared MSA library (set ${chain.writtenTo})`);
    } else if (upTo) {
      parts.push(`templates up to ${upTo}`);
    }
  } else if (chain.source === 'none') {
    parts.push('no MSA was searched for in this job');
  } else if (chain.source === 'provided') {
    parts.push(`taken from the file given with the job (${chain.file})`);
  } else {
    parts.push(`computed by this job with ${SEARCH[chain.computedWith] || 'its own search'}${when ? ` on ${when}` : ''}`);
    if (chain.writtenTo) parts.push(`added to the shared MSA library (set ${chain.writtenTo})`);
    if (chain.writtenTo && provenanceText(chain)) parts.push(provenanceText(chain));
  }
  return `${chainName(chain)}: ${parts.join('; ')}.`;
}

// The paragraph for a methods section. Unrecorded facts are left out, never
// guessed.
export function methodsText(report, dateTime) {
  if (!report || !report.chains.length) return '';
  const sentences = report.chains.map(chain => chainText(chain, dateTime));
  const computedHere = report.chains.some(chain => chain.source === 'computed' && chain.computedWith === 'database');
  const here = [
    computedHere && databaseText(report.databases) && `Local databases at the time of this job: ${databaseText(report.databases)}.`,
    softwareText(report.software) && `Job software: ${softwareText(report.software)}.`
  ].filter(Boolean);
  const method = report.method ? `MSA method: ${METHOD_NAME[report.method]}.` : null;
  return ['Multiple sequence alignments (MSAs) and templates.', method, ...sentences, ...here].filter(Boolean).join(' ');
}
