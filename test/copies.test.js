// Homo-oligomer: N copies of the first protein, 1 to 50.
const test = require('node:test');
const assert = require('node:assert');
const { parseCopies, chainCopies, copiesSummary, assignChainIds, MAX_COPIES } = require('../backend/services/copies');
const { buildAf3Input } = require('../backend/services/af3InputBuilder');

const protein = (id, sequence = 'MKTAYIAKQR') => ({ type: 'protein', id, sequence });
const ligand = (id, smiles = 'CCO') => ({ type: 'ligand', id, smiles });
const build = (sequences, copies) => buildAf3Input({ name: 'j', sequences, modelSeeds: [1], copies });
const idsOf = entry => [].concat((entry.protein || entry.ligand).id);

test('the number of copies: 1 to 50, whole numbers only; anything else is refused, never rounded', () => {
  for (const good of [1, 2, 7, 49, 50, '1', '12', ' 50 ', undefined, null, '', '  ']) {
    const { copies, error } = parseCopies(good);
    assert.ok(!error, `${JSON.stringify(good)}: ${error}`);
    assert.ok(copies >= 1 && copies <= MAX_COPIES);
  }
  assert.strictEqual(parseCopies(undefined).copies, 1);
  assert.strictEqual(parseCopies('12').copies, 12);
  for (const bad of [0, 51, 100, -1, 2.5, NaN, Infinity, '0', '51', '-1', '2.5', '1e1', '0x5', 'two', '1,5', true, [], {}, [2]]) {
    assert.ok(parseCopies(bad).error, `${JSON.stringify(bad)} should be refused`);
  }
});

test('one copy is exactly what a job always was: a single chain with a plain id', () => {
  const input = build([protein('A'), ligand('B')], 1);
  assert.deepStrictEqual(input.sequences, [
    { protein: { id: 'A', sequence: 'MKTAYIAKQR' } },
    { ligand: { id: 'B', smiles: 'CCO' } }
  ]);
  assert.deepStrictEqual(build([protein('A'), ligand('B')]).sequences, input.sequences, 'no copies given = 1');
});

test('N copies are one protein entry whose id is a list of N chain ids, A, B, C ...', () => {
  const input = build([protein('A')], 4);
  assert.strictEqual(input.sequences.length, 1);
  assert.deepStrictEqual(input.sequences[0], { protein: { id: ['A', 'B', 'C', 'D'], sequence: 'MKTAYIAKQR' } });
});

test('the chain ids are never what the user typed: a name is only a label', () => {
  for (const typed of ['CdQ', 'x', 'my protein', 'a1', '', undefined, 'Z']) {
    const input = build([protein(typed), ligand(typed), protein(typed, 'GGGG')], 3);
    assert.deepStrictEqual(input.sequences.map(idsOf), [['A', 'B', 'C'], ['D'], ['E']], JSON.stringify(typed));
  }
  assert.deepStrictEqual(build([protein('CdQ')], 3).sequences[0].protein.id, ['A', 'B', 'C']);
});

test('ids go to the entries in order, ligands included, with no clash', () => {
  const input = build([protein('A'), ligand('B'), protein('C', 'GGGG'), ligand('d', 'CC')], 4);
  assert.deepStrictEqual(input.sequences.map(idsOf), [['A', 'B', 'C', 'D'], ['E'], ['F'], ['G']]);
  assert.deepStrictEqual(input.sequences[1], { ligand: { id: 'E', smiles: 'CCO' } });
  assert.deepStrictEqual(input.sequences[2], { protein: { id: 'F', sequence: 'GGGG' } }, 'only the FIRST protein is repeated');
  const all = input.sequences.flatMap(idsOf);
  assert.strictEqual(new Set(all).size, all.length, 'every chain id is unique');
  assert.ok(all.every(id => /^[A-Z]+$/.test(id)), 'upper-case letters only');
});

test('the first protein is the one repeated, even after a ligand', () => {
  const input = build([ligand('L'), protein('P')], 2);
  assert.deepStrictEqual(input.sequences[0], { ligand: { id: 'A', smiles: 'CCO' } });
  assert.deepStrictEqual(idsOf(input.sequences[1]), ['B', 'C']);
});

test('each protein may have its own number; no two chains share an id', () => {
  const sequences = [{ ...protein('A'), copies: 2 }, ligand('B'), { ...protein('C', 'GGGG'), copies: '3' }, protein('D', 'PPPP')];
  assert.deepStrictEqual(chainCopies(sequences).counts, [2, 1, 3, 1]);
  const input = build(sequences);
  assert.deepStrictEqual(input.sequences.map(idsOf), [['A', 'B'], ['C'], ['D', 'E', 'F'], ['G']]);
  assert.strictEqual(copiesSummary(sequences), 'A \u00d72, C \u00d73, D \u00d71');
  assert.strictEqual(copiesSummary([{ ...protein(''), copies: 2 }, { ...protein(' ', 'GG'), copies: 2 }]), 'A \u00d72, C \u00d72', 'no name: its first chain id');

  // the job's own number is the first protein's, beside the others' own
  const mixed = [protein('A'), { ...protein('B', 'GGGG'), copies: 2 }];
  assert.deepStrictEqual(build(mixed, 3).sequences.map(idsOf), [['A', 'B', 'C'], ['D', 'E']]);
  assert.strictEqual(copiesSummary(mixed, 3), 'A \u00d73, B \u00d72');
  assert.strictEqual(copiesSummary([protein('A'), protein('B', 'GGGG')], 4), null, 'only the first: nothing extra to say');
  assert.deepStrictEqual(chainCopies([{ ...protein('A'), copies: 3 }], 3).counts, [3], 'said twice, the same');
  assert.ok(chainCopies([{ ...protein('A'), copies: 2 }], 3).error);
  assert.ok(chainCopies([protein('A'), { ...ligand('B'), copies: 2 }]).error);
  assert.deepStrictEqual(chainCopies([protein('A'), { ...ligand('B'), copies: 1 }]).counts, [1, 1]);
  assert.ok(chainCopies([protein('A'), { ...protein('B'), copies: 0 }]).error);
});

test('50 copies: 50 distinct ids, past Z into AA, AB, ...', () => {
  const ids = assignChainIds([50])[0];
  assert.strictEqual(ids.length, 50);
  assert.strictEqual(new Set(ids).size, 50);
  assert.deepStrictEqual(ids.slice(0, 3), ['A', 'B', 'C']);
  assert.strictEqual(ids[25], 'Z');
  assert.deepStrictEqual(ids.slice(26, 29), ['AA', 'AB', 'AC']);
  assert.ok(ids.every(id => /^[A-Z]{1,2}$/.test(id)));
});

// What abcfold does with a protein entry for each engine, as read in its source
// (rigdenlab/ABCFold, abcfold/<engine>/af3_to_<engine>.py - read, NOT run: the
// tool and the engines are not on this machine). Each returns the chain ids the
// engine ends up with for that entry. The point: every engine must see the
// list as that many chains, so the id must be a list of unique strings and
// never a plain string (Protenix walks a plain string id letter by letter).
const ENGINES = {
  boltz: protein => ({ entities: 1, chains: [].concat(protein.id) }), // one entity, id: [A, B, ...]
  chai1: protein => ({ entities: 1, chains: [].concat(protein.id) }), // one FASTA record per id
  openfold3: protein => ({ entities: 1, chains: [].concat(protein.id) }), // chain_ids passed through
  protenix: protein => {
    assert.ok(Array.isArray(protein.id), 'Protenix would count the letters of a plain string id');
    return { entities: 1, count: protein.id.length, chains: protein.id };
  }
};

test('every engine is given the right number of chains, for 1 to 50 copies with a ligand and another protein', () => {
  for (const copies of [2, 3, 10, 26, 27, 50]) {
    const input = build([protein('A'), ligand('B'), protein('C', 'GGGG')], copies);
    const proteins = input.sequences.filter(e => e.protein).map(e => e.protein);
    for (const [engine, convert] of Object.entries(ENGINES)) {
      const first = convert(proteins[0]);
      assert.strictEqual(first.chains.length, copies, `${engine}: ${copies} copies`);
      assert.strictEqual(new Set(first.chains).size, copies, `${engine}: ids unique`);
      assert.strictEqual(first.entities, 1, `${engine}: one entity, not ${copies} separate ones`);
      if (first.count !== undefined) assert.strictEqual(first.count, copies);
      assert.strictEqual(typeof proteins[1].id, 'string', `${engine}: the other protein stays one chain with a plain id`);
    }
    const total = input.sequences.flatMap(idsOf);
    assert.strictEqual(total.length, copies + 2, 'all chains of the job');
    assert.strictEqual(new Set(total.map(id => id.toUpperCase())).size, total.length);
  }
});
