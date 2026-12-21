#!/usr/bin/env python3
"""The shared MSA library, as used by one ABCFold job. Standard library only.

ABCFold copies this file into the job folder, where the job runs it as the
user:

  msa_library.py prepare msa_config.json
      Looks every protein chain up in the library before anything is searched.
      Exit 0: a prepared input JSON holds the MSA of every chain, so abcfold
      is run on it without a search. For a local database search with
      AlphaFold 3, the chains the library does not have are computed here
      first, with AlphaPulldown's own feature program, and added to the
      library. Any other exit: abcfold searches as usual.
  msa_library.py harvest msa_config.json
      After the run: puts newly computed MSAs into the library.

Both keep msa_sources.json up to date: where each chain's MSA came from.

One store, shared with the AlphaPulldown module: both read and write it.
  <library>/features/msa-store.json                   which folder that is, and
                                                      for which databases
  <library>/features/msa_v1_<hash>/environment.json, index/, .locks/, files
Local database searches go there when its databases and AlphaFold 3 are this
site's. MMseqs2 results never do. Older and other sets are still read:
  <library>/features/<set>/set.json
  <library>/features/<set>/environment.json           when set.json has none yet
  <library>/features/<set>/<name>_af3_input.json.xz   one protein each
  <library>/features/<set>/index/<sha256 of the sequence>.json
  <library>/features/<set>/.locks/<name>.lock
  <library>/features/msa_v1_<hash>/.locks/seq_<16>.claim   "<slurm job id> <node> <unix seconds>"
Without a usable store, ABCFold's proteins go in sets named abcfold_*.

Two methods, kept apart (the names are exactly 'jackhmmer' and 'mmseqs2'): each
has its own store folder, found through <library>/features/msa-stores.json
({"schema": 2, "stores": {"jackhmmer": {"dir": ...}, "mmseqs2": {"dir": ...}}};
the older msa-store.json means jackhmmer). A job names its method and reads only
that method's sets: there is no fallback to the other. Beside each protein a
store holds provenance/<sha256 of the sequence>.json: who made the set, with
what, and when. It is written whole before the index record. Older sets have
none and count as made by jackhmmer.

Other users' jobs write into the library, so everything read from it is data
of unknown quality: size limits, no links, parsed and checked, never run.
A file is only ever added, complete, and never replaced.
"""
import contextlib
import datetime
import fcntl
import fnmatch
import glob
import hashlib
import json
import lzma
import os
import re
import secrets
import signal
import socket
import stat
import subprocess
import sys
import time

SUFFIX = '_af3_input.json.xz'
PLAIN_SUFFIX = '_af3_input.json'     # AlphaPulldown may store one uncompressed
MIN_FRAGMENT = 30                      # shorter pieces match by chance
MAX_SET_JSON = 1 << 20
MAX_INDEX_ENTRY = 4 << 20
MAX_COMPRESSED = 200 << 20
MAX_TEXT = 600 << 20
# the databases an MSA depends on; the version fingerprint holds these only
SEQUENCE_PATTERNS = (
    'uniref90_*.fa', 'mgy_clusters_*.fa', 'uniprot_all_*.fa',
    'bfd-first_non_consensus_sequences.fasta',
)
# recorded besides, though only templates depend on them
DATABASE_PATTERNS = SEQUENCE_PATTERNS + ('pdb_*_mmcif_files.tar',)
SEQRES_PATTERNS = ('pdb_seqres*.txt', 'pdb_seqres*.fasta')  # also looked for in pdb_seqres/
DEFAULT_TEMPLATE_DATE = '2021-09-30'   # AlphaFold 3's own default
STORE_POINTER = 'msa-store.json'      # the older pointer: the jackhmmer store
STORES_POINTER = 'msa-stores.json'    # one store per method
STORE_FOLDERS = {'jackhmmer': r'msa_[0-9A-Za-z]{1,16}_[0-9A-Za-z_-]{1,80}',
                 'mmseqs2': r'mmseqs2_[0-9A-Za-z]{1,16}_[0-9A-Za-z_-]{1,80}'}
METHODS = ('jackhmmer', 'mmseqs2')
METHOD_OF = {'database': 'jackhmmer', 'mmseqs2': 'mmseqs2'}   # a job's `search` -> its method
MAX_PROVENANCE = 1 << 20
SEARCH_CPUS = 4                        # CPUs for the searches of one protein
PARALLEL_SEARCHES = 4                  # bfd, uniref90, uniprot, mgnify
LOWERCASE = str.maketrans('', '', 'abcdefghijklmnopqrstuvwxyz')
TOKEN = re.compile(r'[a-z]*[^a-z]')


def say(text):
    print('MSA library: ' + text, flush=True)


def now():
    return datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


def sha256(text):
    return hashlib.sha256(text.encode('utf-8')).hexdigest()


# ---------------------------------------------------------------- safe reading

def read_bytes(path, limit):
    """An ordinary file of at most `limit` bytes; never through a link."""
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
            raise ValueError('not an ordinary file of a sensible size')
        with os.fdopen(os.dup(fd), 'rb') as handle:
            data = handle.read(limit + 1)
    finally:
        os.close(fd)
    if len(data) > limit:
        raise ValueError('too large')
    return data


def read_json(path, limit):
    return json.loads(read_bytes(path, limit).decode('utf-8'))


def read_xz_json(path):
    unpacker = lzma.LZMADecompressor()
    text = unpacker.decompress(read_bytes(path, MAX_COMPRESSED), max_length=MAX_TEXT)
    if not unpacker.eof:
        raise ValueError('compressed file is incomplete or too large')
    return json.loads(text.decode('utf-8'))


def is_real_dir(path):
    try:
        return stat.S_ISDIR(os.lstat(path).st_mode)
    except OSError:
        return False


# ------------------------------------------------------------------ MSA checks

def a3m_records(text):
    records = []
    header, parts = None, []
    for line in text.split('\n'):
        line = line.strip()
        if line.startswith('>'):
            if header is not None:
                records.append((header, ''.join(parts)))
            header, parts = line, []
        elif line and not line.startswith('#'):
            if header is None:
                raise ValueError('A3M text does not start with a header')
            parts.append(line)
    if header is not None:
        records.append((header, ''.join(parts)))
    return records


def a3m_text(records):
    return ''.join('%s\n%s\n' % record for record in records)


def check_a3m(text, sequence):
    """'' means no MSA. Otherwise the first row is the query and every row has
    the query's length once insertions (lower case) are taken out."""
    if not isinstance(text, str):
        raise ValueError('MSA is not text')
    if not text.strip():
        return ''
    records = a3m_records(text)
    if not records or records[0][1].translate(LOWERCASE).upper() != sequence:
        raise ValueError('the MSA is not for this sequence')
    for _, row in records:
        if len(row.translate(LOWERCASE)) != len(sequence):
            raise ValueError('MSA rows of different lengths')
    return text


def check_templates(templates, length):
    """Only inline structures with whole-number indices; never a file path."""
    if templates is None:
        return []
    if not isinstance(templates, list) or len(templates) > 100:
        raise ValueError('templates are not a list')
    good = []
    for template in templates:
        if not isinstance(template, dict) or not isinstance(template.get('mmcif'), str):
            continue
        query, subject = template.get('queryIndices'), template.get('templateIndices')
        if not isinstance(query, list) or not isinstance(subject, list) or len(query) != len(subject):
            continue
        if not all(type(i) is int and 0 <= i < length for i in query):
            continue
        if not all(type(i) is int and i >= 0 for i in subject):
            continue
        good.append({'mmcif': template['mmcif'], 'queryIndices': query, 'templateIndices': subject})
    return good


def slice_a3m(text, start, end):
    """The part of an MSA that covers query columns start..end-1. Insertions
    between two kept columns stay; rows that are only gaps are dropped."""
    if not text:
        return ''
    kept = []
    for number, (header, row) in enumerate(a3m_records(text)):
        columns = TOKEN.findall(row)[start:end]
        if not columns:
            continue
        columns[0] = columns[0][-1]
        piece = ''.join(columns)
        if number and not piece.translate(LOWERCASE).strip('-'):
            continue
        kept.append((header, piece))
    return a3m_text(kept)


def slice_templates(templates, start, end):
    kept = []
    for template in templates:
        pairs = [(q - start, t) for q, t in zip(template['queryIndices'], template['templateIndices']) if start <= q < end]
        if pairs:
            kept.append({'mmcif': template['mmcif'], 'queryIndices': [q for q, _ in pairs],
                         'templateIndices': [t for _, t in pairs]})
    return kept


def protein_of(data):
    for entry in data.get('sequences', []):
        if isinstance(entry, dict) and isinstance(entry.get('protein'), dict):
            return entry['protein']
    raise ValueError('no protein in the file')


def msas_of(protein, sequence):
    """The checked MSAs and templates of a protein entry made for `sequence`."""
    if str(protein.get('sequence', '')).upper() != sequence:
        raise ValueError('made for another sequence')
    if protein.get('modifications'):
        raise ValueError('made for a modified protein')
    unpaired, paired = protein.get('unpairedMsa'), protein.get('pairedMsa')
    if unpaired is None and paired is None:
        raise ValueError('no MSA in the file')
    return {
        'unpairedMsa': check_a3m(unpaired or '', sequence),
        'pairedMsa': check_a3m(paired or '', sequence),
        'templates': check_templates(protein.get('templates'), len(sequence)),
    }


# ----------------------------------------------------- databases and versions

def database_files(folder):
    """Name, size and date of the database files the search reads: the same
    list as the AlphaPulldown module's."""
    found = []
    if not folder:
        return found
    for sub, patterns in (('', DATABASE_PATTERNS + SEQRES_PATTERNS), ('pdb_seqres', SEQRES_PATTERNS)):
        try:
            names = os.listdir(os.path.join(folder, sub))
        except OSError:
            continue
        for name in names:
            if not any(fnmatch.fnmatchcase(name, pattern) for pattern in patterns):
                continue
            try:
                info = os.stat(os.path.join(folder, sub, name))
            except OSError:
                continue
            if stat.S_ISREG(info.st_mode):
                date = datetime.date.fromtimestamp(info.st_mtime).isoformat()
                found.append({'name': name, 'bytes': info.st_size, 'modified': date})
    return sorted(found, key=lambda d: (d['name'], d['bytes']))


def is_sequence_database(name):
    return any(fnmatch.fnmatchcase(name, pattern) for pattern in SEQUENCE_PATTERNS)


def templates_since(folder):
    """When the PDB files here last changed; templates older than this are
    old. None when there are none to judge by."""
    times = []
    for parts, field in ((('pdb_seqres', 'pdb_seqres.txt'), 'st_ctime'), (('pdb_mmcif', 'mmcif_files'), 'st_mtime')):
        try:
            times.append(getattr(os.stat(os.path.join(folder, *parts)), field))
        except (OSError, TypeError):
            pass
    return max(times) if times else None


def is_seqres(name):
    return any(fnmatch.fnmatchcase(name, pattern) for pattern in SEQRES_PATTERNS)


def pdb_unchanged(recorded, folder):
    """Do the PDB sequence files here now (name and size) match the ones the
    set was made with? Then its templates are current, whatever the files'
    dates say: moving the folder or deleting the mmCIF archive (the .tar,
    never read by a search) must not make every template old. False when the
    set did not record them."""
    before = sorted((d['name'], d['bytes']) for d in recorded if is_seqres(d['name']))
    now_here = sorted((d['name'], d['bytes']) for d in database_files(folder) if is_seqres(d['name']))
    return bool(before) and before == now_here


def has_database(folder, name, size):
    """Is there a database file of this name and size here now?"""
    for sub in ('', 'pdb_seqres'):
        try:
            info = os.stat(os.path.join(folder, sub, os.path.basename(name)))
        except OSError:
            continue
        if stat.S_ISREG(info.st_mode) and info.st_size == size:
            return True
    return False


def msa_fingerprint(search, databases, versions):
    """The version fingerprint shared with the AlphaPulldown module (rule 2:
    sequence databases and software only)."""
    value = {'search': search, 'alphafold3': versions.get('alphafold3'),
             'databases': [[d['name'], d['bytes']] for d in databases if is_sequence_database(d['name'])]
             if search == 'database' else []}
    return sha256(json.dumps(value, separators=(',', ':'), ensure_ascii=False))


def alphafold3_version(environment):
    """The version in the environment that runs AlphaFold 3, when that is not
    this one. None when it cannot be told."""
    runner = os.environ.get('MAMBA_EXE') or os.environ.get('CONDA_EXE')
    if not (runner and environment):
        return None
    try:
        found = subprocess.run(
            [runner, 'run', '-n', environment, 'python', '-c',
             'from importlib import metadata; print(metadata.version("alphafold3"))'],
            capture_output=True, text=True, check=True, timeout=300).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return None
    return found if re.fullmatch(r'[0-9][0-9A-Za-z.+-]{0,39}', found) else None


def software_versions(environment=None):
    versions = {'python': '%d.%d.%d' % sys.version_info[:3]}
    try:
        from importlib import metadata
    except ImportError:
        return versions
    for package in ('abcfold', 'alphafold3'):
        try:
            versions[package] = metadata.version(package)
        except Exception:
            pass
    # AlphaPulldown only reuses a set that says which AlphaFold 3 made it
    if 'alphafold3' not in versions:
        found = alphafold3_version(environment)
        if found:
            versions['alphafold3'] = found
    return versions


# ---------------------------------------------------------------- the library

class FeatureSet:
    def __init__(self, path, info):
        self.path = path
        self.key = os.path.basename(path)
        self.indexed = None
        self.templates_since = None
        config = info.get('config') if isinstance(info.get('config'), dict) else {}
        environment = info.get('environment')
        if not isinstance(environment, dict):
            # AlphaPulldown's first job writes it here; set.json gets it later
            try:
                environment = read_json(os.path.join(path, 'environment.json'), MAX_SET_JSON)
            except (OSError, ValueError):
                environment = None
        if not isinstance(environment, dict):
            environment = {}
        # AlphaPulldown's sets were searched in local databases
        self.search = 'mmseqs2' if config.get('search') == 'mmseqs2' or self.key.startswith('mmseqs2_') else 'database'
        self.templates_searched = config.get('templates') is not False
        self.max_template_date = config.get('maxTemplateDate')
        self.software = environment.get('software') if isinstance(environment.get('software'), dict) else {}
        databases = environment.get('databases') if isinstance(environment.get('databases'), list) else []
        self.databases = [d for d in databases
                          if isinstance(d, dict) and isinstance(d.get('name'), str) and type(d.get('bytes')) is int]

    def usable(self, search, folder, versions):
        """Same sequence databases (name and size) as this site's now, and the
        same AlphaFold 3 where both say which. MMseqs2 sets only for a job
        that asked for MMseqs2, and the others only for one that did not. The
        PDB files never count here."""
        # a job reads the sets of its own method only
        if (self.search == 'mmseqs2') != (search == 'mmseqs2'):
            return False
        if self.search == 'mmseqs2':
            return True
        if not folder:
            return False
        sequences = [d for d in self.databases if is_sequence_database(d['name'])]
        if not sequences or not all(has_database(folder, d['name'], d['bytes']) for d in sequences):
            return False
        # local template searches go out of date when the PDB files change
        self.templates_since = None if pdb_unchanged(self.databases, folder) else templates_since(folder)
        theirs, mine = self.software.get('alphafold3'), versions.get('alphafold3')
        return not (theirs and mine and theirs != mine)

    def locked(self, name):
        """True while a build is writing this protein."""
        try:
            fd = os.open(os.path.join(self.path, '.locks', name + '.lock'), os.O_RDONLY | os.O_NOFOLLOW)
        except OSError:
            return False
        try:
            fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
            fcntl.flock(fd, fcntl.LOCK_UN)
            return False
        except OSError:
            return True
        finally:
            os.close(fd)

    def entry(self, digest):
        """The index entry for a sequence, if it is sound."""
        try:
            entry = read_json(os.path.join(self.path, 'index', digest + '.json'), MAX_INDEX_ENTRY)
            sequence, name = entry['sequence'], entry['file']
            # hidden names are files still being written
            if sha256(sequence) != digest or name != os.path.basename(name) or name.startswith('.') \
                    or not name.endswith((SUFFIX, PLAIN_SUFFIX)):
                return None
            return entry
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            return None

    def entries(self):
        if self.indexed is None:
            self.indexed = list(self.read_entries())
        return self.indexed

    def read_entries(self):
        try:
            names = os.listdir(os.path.join(self.path, 'index'))
        except OSError:
            return
        for name in sorted(names):
            if re.fullmatch(r'[0-9a-f]{64}\.json', name):
                entry = self.entry(name[:-5])
                if entry:
                    yield entry

    def load(self, entry, held=False):
        """The MSAs of an indexed file, or None (missing, busy or unsound).
        held: this job holds the protein's lock itself."""
        name = entry['file']
        packed = name.endswith(SUFFIX)
        if not held and self.locked(name[:-len(SUFFIX if packed else PLAIN_SUFFIX)]):
            return None
        try:
            path = os.path.join(self.path, name)
            content = read_xz_json(path) if packed else read_json(path, MAX_TEXT)
            return msas_of(protein_of(content), entry['sequence'])
        except (OSError, ValueError, lzma.LZMAError, TypeError, AttributeError, EOFError) as err:
            say('%s/%s is not used: %s' % (self.key, name, err))
            return None

def sequence_files(listed):
    return sorted((d['name'], d['bytes']) for d in listed
                  if isinstance(d, dict) and isinstance(d.get('name'), str) and type(d.get('bytes')) is int
                  and is_sequence_database(d['name']))


def store_dirs(library):
    """{method: store folder name} from features/msa-stores.json; the older
    msa-store.json stands for jackhmmer. Only well-formed names are kept."""
    features = os.path.join(library, 'features')
    found = {}
    try:
        stores = read_json(os.path.join(features, STORES_POINTER), MAX_SET_JSON)['stores']
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        stores = {}
    for method in METHODS:
        # a method without a store has no key
        try:
            folder = stores[method]['dir']
        except (KeyError, TypeError):
            continue
        if isinstance(folder, str) and re.fullmatch(STORE_FOLDERS[method], folder):
            found[method] = folder
    if 'jackhmmer' not in found:
        try:
            folder = read_json(os.path.join(features, STORE_POINTER), MAX_SET_JSON)['dir']
            if isinstance(folder, str) and re.fullmatch(STORE_FOLDERS['jackhmmer'], folder):
                found['jackhmmer'] = folder
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            pass
    return found


def shared_store(library, databases, versions):
    """The jackhmmer store, when it was made with this site's sequence
    databases and AlphaFold 3; else None. Its MSAs are used whatever the date
    of their templates."""
    features = os.path.join(library, 'features')
    folder = store_dirs(library).get('jackhmmer')
    if not folder:
        return None
    try:
        path = os.path.join(features, folder)
        environment = read_json(os.path.join(path, 'environment.json'), MAX_SET_JSON)
        theirs = environment['software']['alphafold3']
        # the older pointer lists [name, bytes] pairs; else the store's own record
        try:
            listed = read_json(os.path.join(features, STORE_POINTER), MAX_SET_JSON)['databases']
            pointed = sorted((pair[0], pair[1]) for pair in listed
                             if isinstance(pair, list) and len(pair) == 2 and isinstance(pair[0], str)
                             and type(pair[1]) is int and is_sequence_database(pair[0]))
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            pointed = sequence_files(environment['databases'])
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return None
    mine = sequence_files(database_files(databases))
    if not is_real_dir(path) or not mine or pointed != mine:
        return None
    if not theirs or theirs != versions.get('alphafold3'):
        return None
    store = FeatureSet(path, {'environment': environment})
    store.databases = [{'name': name, 'bytes': size} for name, size in pointed]
    return store


def mmseqs2_store(library):
    """The MMseqs2 store, when there is one. It is only made once the local
    MMseqs2 service exists; until then MMseqs2 results go to ABCFold's own set."""
    folder = store_dirs(library).get('mmseqs2')
    if not folder:
        return None
    path = os.path.join(library, 'features', folder)
    if not is_real_dir(path):
        return None
    try:
        info = read_json(os.path.join(path, 'set.json'), MAX_SET_JSON)
    except (OSError, ValueError):
        info = {}
    found = FeatureSet(path, info if isinstance(info, dict) else {})
    found.search = 'mmseqs2'
    return found


# The claim: one file per protein in the store, the same file and the same rules
# as AlphaPulldown's jobs, so a protein searched by either module is searched
# once. Whoever makes it searches; the others wait for the features.
CLAIM_LIVE = ('PENDING', 'RUNNING', 'COMPLETING', 'CONFIGURING', 'SUSPENDED', 'REQUEUED', 'RESIZING',
              'STOPPED', 'SIGNALING')
CLAIM_NO_LIMIT = 90000                 # seconds: a claim older than this is stale when Slurm cannot be asked


def claim_id(path):
    """The Slurm job id in a claim file; '' when there is none or it is not digits."""
    try:
        words = read_bytes(path, 1000).decode('utf-8', 'replace').split('\n', 1)[0].split()
    except (OSError, ValueError):
        return ''
    return words[0] if words and re.fullmatch(r'[0-9]+', words[0]) else ''


def claim_live(path, job):
    """Is the job that holds the claim still in Slurm's queue?"""
    other = claim_id(path)
    if not other or other == job:
        return False
    try:
        answer = subprocess.run(['squeue', '-h', '-j', other, '-o', '%T'], capture_output=True, text=True, timeout=60)
    except (OSError, subprocess.SubprocessError):
        answer = None
    if answer is not None:
        if answer.returncode == 0:
            return any(state in CLAIM_LIVE for state in answer.stdout.split())
        if 'invalid' in answer.stderr.lower():
            return False
    try:
        return time.time() - os.lstat(path).st_mtime < CLAIM_NO_LIMIT
    except OSError:
        return False


def make_claim(folder, claim, job, node):
    """Made whole under another name, then hard-linked into place: it fails when
    the claim exists, so exactly one job makes it."""
    part = os.path.join(folder, '.claim.%s.%s' % (job, secrets.token_hex(4)))
    fd = os.open(part, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o664)
    try:
        try:
            os.fchmod(fd, 0o664)
            os.write(fd, ('%s %s %d\n' % (job, node, int(time.time()))).encode('utf-8'))
        finally:
            os.close(fd)
        try:
            os.link(part, claim, follow_symlinks=False)
            return True
        except FileExistsError:
            return False
    finally:
        try:
            os.unlink(part)
        except OSError:
            pass


def take_over(folder, claim, job, node):
    """One job at a time (a gate folder) removes the stale claim and makes its own."""
    gate = claim + '.takeover'
    stale = claim_id(claim)
    try:
        if time.time() - os.lstat(gate).st_mtime > 120:
            os.rmdir(gate)
    except OSError:
        pass
    try:
        os.mkdir(gate)
    except OSError:
        return False
    try:
        if claim_id(claim) == stale:
            try:
                os.unlink(claim)
            except FileNotFoundError:
                pass
            except OSError as err:
                say('the old claim could not be removed: %s' % err)
                return False
        return make_claim(folder, claim, job, node)
    finally:
        try:
            os.rmdir(gate)
        except OSError:
            pass


def release_claim(claim, job):
    """Removes the claim, but only when it is this job's."""
    if claim_id(claim) == job:
        try:
            os.unlink(claim)
        except OSError:
            pass


def claim_protein(store, sequence, folder):
    """Waits until this job holds the protein's claim; (claim, job) then, or
    (None, None) when it need not (not in a Slurm job) or the features appeared
    meanwhile. Waits as long as the job that holds it is alive."""
    job = os.environ.get('SLURM_JOB_ID', '')
    if not re.fullmatch(r'[0-9]+', job):
        return None, None
    digest = sha256(sequence)
    claim = os.path.join(folder, 'seq_%s.claim' % digest[:16])
    node = os.environ.get('SLURMD_NODENAME') or socket.gethostname()
    pause = int(os.environ.get('AP_CLAIM_WAIT') or 20)
    told = False
    while not make_claim(folder, claim, job, node):
        if store.entry(digest):
            return None, None
        if not claim_live(claim, job):
            if take_over(folder, claim, job, node):
                break
            continue
        if not told:
            say('another job (%s) is searching this protein: waiting for its features' % claim_id(claim))
            told = True
        time.sleep(pause)
    return claim, job


@contextlib.contextmanager
def building(store, sequence):
    """Holds the protein's claim and its lock in the store while it is searched,
    so two jobs, of ABCFold or AlphaPulldown, do not compute it at once. Waits
    for whoever has it."""
    fd = None
    claim = job = None
    saved = {}
    try:
        folder = os.path.join(store.path, '.locks')
        # group-writable, not sticky: another user's job must be able to remove a stale claim
        make_dir(folder, 0o2775)
        claim, job = claim_protein(store, sequence, folder)
        if claim:
            def leave(number, frame):
                release_claim(claim, job)
                sys.exit(128 + number)
            for number in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
                saved[number] = signal.signal(number, leave)
        path = os.path.join(folder, 'seq_%s.lock' % sha256(sequence)[:16])
        try:
            fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o664)
        except PermissionError:
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
        fcntl.flock(fd, fcntl.LOCK_EX)
    except OSError as err:
        say('no lock for this protein: %s' % err)
    try:
        yield
    finally:
        if fd is not None:
            os.close(fd)
        if claim:
            release_claim(claim, job)
        for number, handler in saved.items():
            signal.signal(number, handler)


def feature_sets(library, search, databases, versions):
    """The usable sets of this search's method: its store first, then the other
    sets of that method, AlphaPulldown's before ABCFold's own."""
    root = os.path.join(library, 'features')
    try:
        names = sorted(os.listdir(root))
    except OSError:
        return []
    usable = []
    for name in names:
        path = os.path.join(root, name)
        if not is_real_dir(path):
            continue
        try:
            found = FeatureSet(path, read_json(os.path.join(path, 'set.json'), MAX_SET_JSON))
        except (OSError, ValueError, AttributeError):
            continue
        if found.usable(search, databases, versions):
            usable.append(found)
    store = mmseqs2_store(library) if search == 'mmseqs2' else shared_store(library, databases, versions)
    # the method's store is also among the folders listed above; read it once
    usable = [found for found in usable if not (store and found.key == store.key)]
    return ([store] if store else []) + sorted(usable, key=lambda s: (s.key.startswith('abcfold_'), s.key))


def look_up(sets, sequence, need_templates):
    """An exact hit, else a longer library protein that holds the sequence."""
    digest = sha256(sequence)
    for found in sets:
        entry = found.entry(digest)
        if not entry or (need_templates and not has_templates(found, entry)):
            continue
        msas = found.load(entry)
        if msas:
            return {'source': 'library', 'set': found, 'entry': entry, 'msas': msas}
    if len(sequence) < MIN_FRAGMENT:
        return None
    longer = []
    for order, found in enumerate(sets):
        for entry in found.entries():
            if len(entry['sequence']) > len(sequence) and sequence in entry['sequence']:
                if not need_templates or has_templates(found, entry):
                    longer.append((order, len(entry['sequence']), entry['file'], found, entry))
    for _, _, _, found, entry in sorted(longer, key=lambda item: item[:3]):
        msas = found.load(entry)
        if not msas:
            continue
        start = entry['sequence'].find(sequence)
        end = start + len(sequence)
        return {'source': 'library-fragment', 'set': found, 'entry': entry, 'range': [start + 1, end], 'msas': {
            'unpairedMsa': slice_a3m(msas['unpairedMsa'], start, end),
            'pairedMsa': slice_a3m(msas['pairedMsa'], start, end),
            'templates': slice_templates(msas['templates'], start, end),
        }}
    return None


def has_templates(found, entry):
    """Were templates looked for when this entry was made, and are they still
    from the PDB files that are here now?"""
    if entry.get('templates', found.templates_searched) is False:
        return False
    if found.templates_since is None:
        return True
    try:
        return os.lstat(os.path.join(found.path, entry['file'])).st_mtime >= found.templates_since
    except OSError:
        return False


# --------------------------------------------------------------- writing back

def make_dir(path, mode=0o3775):
    try:
        os.mkdir(path)
        # sticky by default: others add files here but cannot remove or rename
        # them. The claims folder is not sticky (see claim_protein).
        os.chmod(path, mode)
    except FileExistsError:
        pass
    if not is_real_dir(path):
        raise OSError('%s is not a folder' % path)


def write_new(folder, name, data):
    """A new file, visible only once it is complete (a hidden file, then a
    hard link). An existing one is never replaced."""
    fd_dir = os.open(folder, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    temporary = '.new.' + secrets.token_hex(12)
    try:
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644, dir_fd=fd_dir)
        try:
            os.fchmod(fd, 0o644)
            with os.fdopen(os.dup(fd), 'wb') as handle:
                handle.write(data)
        finally:
            os.close(fd)
        try:
            os.link(temporary, name, src_dir_fd=fd_dir, dst_dir_fd=fd_dir, follow_symlinks=False)
        except FileExistsError:
            pass
    finally:
        try:
            os.unlink(temporary, dir_fd=fd_dir)
        except OSError:
            pass
        os.close(fd_dir)


def write_index(set_path, sequence, extra):
    folder = os.path.join(set_path, 'index')
    make_dir(folder)
    entry = dict({'sha256': sha256(sequence), 'length': len(sequence), 'sequence': sequence}, **extra)
    write_new(folder, entry['sha256'] + '.json', json.dumps(entry).encode('utf-8'))


def protein_file(sequence, msas):
    """(name, compressed AlphaFold 3 input) of one computed protein."""
    name = 'seq_' + sha256(sequence)[:16]
    protein = {'id': 'A', 'sequence': sequence, 'modifications': [], 'unpairedMsa': msas['unpairedMsa'],
               'pairedMsa': msas['pairedMsa'], 'templates': msas['templates']}
    content = {'dialect': 'alphafold3', 'version': 2, 'name': name, 'sequences': [{'protein': protein}],
               'modelSeeds': [42]}
    return name, lzma.compress(json.dumps(content).encode('utf-8'), preset=3)


def write_provenance(path, sequence, search, file_name, ours, versions, templates_searched, user_id=None, service=None):
    """The provenance of one protein in a store: who made it, with what, when.
    Whole, and before the index record, which is what says the protein is held.
    Never replaced."""
    method = METHOD_OF[search]
    digest = sha256(sequence)
    slurm = os.environ.get('SLURM_JOB_ID', '')
    document = {
        'schema': 1, 'method': method, 'sha256': digest, 'length': len(sequence), 'file': file_name,
        'store': os.path.basename(path), 'madeAt': now(),
        'madeBy': {'module': 'abcfold', 'userId': user_id if type(user_id) is int else None,
                   'slurmJobId': int(slurm) if slurm.isdigit() else None,
                   'run': {'kind': 'abcfold-job', 'id': None}},
        'tool': {'name': 'jackhmmer' if method == 'jackhmmer' else 'mmseqs2', 'version': None,
                 'service': service if method == 'mmseqs2' else None,
                 'software': {name: versions[name] for name in ('abcfold', 'alphafold3', 'alphapulldown') if name in versions}},
        'databases': ours if method == 'jackhmmer' else [],
        'templates': bool(templates_searched),
        'fingerprint': msa_fingerprint(search, ours if method == 'jackhmmer' else [], versions),
    }
    folder = os.path.join(path, 'provenance')
    make_dir(folder)
    write_new(folder, digest + '.json', json.dumps(document, indent=1).encode('utf-8'))


def provenance_ref(set_path, sequence):
    """What a job's report says about a stored protein's provenance: the
    sha256 of the provenance file, or legacy when the set has none."""
    try:
        data = read_bytes(os.path.join(set_path, 'provenance', sha256(sequence) + '.json'), MAX_PROVENANCE)
    except (OSError, ValueError):
        return {'legacy': True, 'sha256': None}
    return {'legacy': False, 'sha256': hashlib.sha256(data).hexdigest()}


def keep_computed(library, databases, sequence, msas, templates_searched, ours, versions, user_id=None):
    """Puts what a local database search computed into the shared store, or
    into ABCFold's own set when there is no usable store. Returns where."""
    store = shared_store(library, databases, versions)
    if not store:
        return write_back(library, 'database', sequence, msas, templates_searched, ours, versions,
                          templates_since(databases), user_id)
    name, data = protein_file(sequence, msas)
    # the file first, then its provenance: the index record is what makes it findable
    write_new(store.path, name + SUFFIX, data)
    write_provenance(store.path, sequence, 'database', name + SUFFIX, ours, versions, templates_searched, user_id)
    write_index(store.path, sequence, {'file': name + SUFFIX, 'search': 'database', 'computedAt': now(),
                                       'templates': bool(templates_searched)})
    return store.key


def write_back(library, search, sequence, msas, templates_searched, ours, versions, pdb_changed=None, user_id=None,
               service=None):
    """Adds one protein to ABCFold's own set for this kind of search and these
    databases. Nothing about the user or the job is stored. Returns the key."""
    databases = ours if search == 'database' else []
    if search == 'database' and not databases:
        raise OSError('the database folder holds no recognised database files')
    # with and without a template search apart: an entry is never replaced
    identity = json.dumps([search, [(d['name'], d['bytes']) for d in databases], versions.get('alphafold3'),
                           bool(templates_searched),
                           # templates from newer PDB files get a set of their own
                           int(pdb_changed) if templates_searched and search == 'database' and pdb_changed else None])
    key = 'abcfold_%s_%s' % ('af3db' if search == 'database' else 'mmseqs2', sha256(identity)[:8])
    make_dir(os.path.join(library, 'features'))
    path = os.path.join(library, 'features', key)
    make_dir(path)
    write_new(path, 'set.json', json.dumps({
        'schema': 1, 'key': key, 'proteome': None,
        'config': {'tag': 'abcfold', 'format': 'af3_json', 'search': search, 'maxTemplateDate': None},
        'createdAt': now(),
        'environment': {'schema': 1, 'capturedAt': now(), 'software': versions, 'databases': databases,
                        'msaFingerprint': msa_fingerprint(search, databases, versions), 'msaFingerprintRule': 2},
    }, indent=2).encode('utf-8'))
    name, data = protein_file(sequence, msas)
    write_new(path, name + SUFFIX, data)
    write_provenance(path, sequence, search, name + SUFFIX, databases, versions, templates_searched, user_id, service)
    write_index(path, sequence, {'file': name + SUFFIX, 'search': search, 'computedAt': now(),
                                 'templates': bool(templates_searched)})
    return key


def keep_mmseqs2(library, sequence, msas, templates_searched, ours, versions, user_id=None, service=None):
    """Puts an MMseqs2 result into the MMseqs2 store when there is one, else
    into ABCFold's own MMseqs2 set. Returns where."""
    store = mmseqs2_store(library)
    if not store:
        return write_back(library, 'mmseqs2', sequence, msas, templates_searched, ours, versions, None, user_id, service)
    name, data = protein_file(sequence, msas)
    write_new(store.path, name + SUFFIX, data)
    write_provenance(store.path, sequence, 'mmseqs2', name + SUFFIX, [], versions, templates_searched, user_id, service)
    write_index(store.path, sequence, {'file': name + SUFFIX, 'search': 'mmseqs2', 'computedAt': now(),
                                       'templates': bool(templates_searched)})
    return store.key


# -------------------------------------------------------------------- the job

def load_job(config_path):
    with open(config_path, encoding='utf-8') as handle:
        config = json.load(handle)
    with open(config['input'], encoding='utf-8') as handle:
        data = json.load(handle)
    chains = []
    for entry in data['sequences']:
        protein = entry.get('protein')
        if protein:
            ids = protein['id'] if isinstance(protein['id'], list) else [protein['id']]
            chains.append({'protein': protein, 'sequence': protein['sequence'].strip().upper(), 'ids': ids})
    return config, data, chains


def save_report(config, report):
    temporary = config['report'] + '.tmp'
    with open(temporary, 'w', encoding='utf-8') as handle:
        json.dump(report, handle, indent=1)
    os.replace(temporary, config['report'])


def chain_record(chain, source, **extra):
    return dict({'ids': chain['ids'], 'length': len(chain['sequence']), 'sha256': sha256(chain['sequence']),
                 'source': source}, **extra)


def hit_record(chain, hit):
    found = hit['set']
    extra = {'set': found.key, 'file': hit['entry']['file'], 'computedWith': found.search,
             'method': METHOD_OF[found.search], 'store': found.key,
             'provenance': provenance_ref(found.path, chain['sequence']),
             'databases': found.databases, 'software': found.software,
             'computedAt': hit['entry'].get('computedAt'), 'maxTemplateDate': found.max_template_date}
    if 'range' in hit:
        extra['range'] = hit['range']
    return chain_record(chain, hit['source'], **extra)


def provided_msas(given, sequence):
    """An MSA named by the caller (checked by ABCFold to be the user's own or
    in the library): a feature file, or a plain A3M."""
    if given.get('featuresPath'):
        return msas_of(protein_of(read_xz_json(os.path.realpath(given['featuresPath']))), sequence)
    text = read_bytes(os.path.realpath(given['unpairedMsaPath']), MAX_TEXT).decode('utf-8')
    unpaired = check_a3m(text, sequence)
    if not unpaired:
        raise ValueError('the file holds no MSA')
    return {'unpairedMsa': unpaired, 'pairedMsa': '', 'templates': []}


def feature_program(config, program, folder, name, sequence, max_date, more=()):
    """Runs AlphaPulldown's feature program (or ABCFold's variant of it) for one
    protein, in the environment that holds AlphaPulldown."""
    runner = os.environ.get('MAMBA_EXE') or os.environ.get('CONDA_EXE')
    environment, databases = config.get('templateEnv'), config.get('databases')
    if not (runner and environment and databases):
        raise OSError('no way to run the feature program here')
    fasta = os.path.join(folder, name + '.fasta')
    with open(fasta, 'w', encoding='utf-8') as handle:
        handle.write('>%s\n%s\n' % (name, sequence))
    # four searches run at once for a protein: the CPUs asked for are shared out
    # between them, by search_threads.py, which sets each one's thread count
    threads = max(1, int(config.get('searchCpus') or SEARCH_CPUS) // PARALLEL_SEARCHES)
    wrapped = ['python', 'search_threads.py', str(threads)] + (program[1:] if program[0] == 'python' else program)
    subprocess.run([runner, 'run', '-n', environment] + wrapped + [
        '--data_pipeline=alphafold3', '--fasta_paths=' + fasta, '--output_dir=' + folder,
        '--data_dir=' + databases, '--max_template_date=' + max_date, '--compress_features=True', '--seq_index=1',
        '--pdb_seqres_database_path=' + os.path.join(databases, 'pdb_seqres', 'pdb_seqres.txt')] + list(more),
        check=True)


def redo_templates(config, number, sequence, msas, max_date):
    """The template search alone, for a stored MSA: no MSA is searched. The
    job's own copy of the file is used; nothing in the library is changed here."""
    folder = os.path.abspath('templates_redo')
    os.makedirs(folder, exist_ok=True)
    name = 'redo_%d' % number
    path = os.path.join(folder, name + SUFFIX)
    protein = {'id': 'A', 'sequence': sequence, 'modifications': [], 'unpairedMsa': msas['unpairedMsa'],
               'pairedMsa': msas['pairedMsa'], 'templates': []}
    before = lzma.compress(json.dumps({'dialect': 'alphafold3', 'version': 2, 'name': name,
                                       'sequences': [{'protein': protein}], 'modelSeeds': [42]}).encode('utf-8'),
                           preset=3)
    # the program searches everything from scratch when the file is not there
    with open(path, 'wb') as handle:
        handle.write(before)
    feature_program(config, ['python', 'redo_templates.py'], folder, name, sequence, max_date,
                    ['--skip_existing=True', '--keep_msas=True'])
    if read_bytes(path, MAX_COMPRESSED) == before:
        raise ValueError('the template search left the file unchanged')
    return msas_of(protein_of(read_xz_json(path)), sequence)['templates']


def compute_features(config, number, sequence):
    """The MSAs and templates of one protein from the local databases, as
    AlphaPulldown computes them."""
    folder = os.path.abspath('msa_computed')
    os.makedirs(folder, exist_ok=True)
    name = 'chain_%d' % number
    path = os.path.join(folder, name + SUFFIX)
    # a file from an earlier attempt must not pass for this one's result
    if os.path.lexists(path):
        os.remove(path)
    feature_program(config, ['create_individual_features.py'], folder, name, sequence, DEFAULT_TEMPLATE_DATE)
    msas = msas_of(protein_of(read_xz_json(path)), sequence)
    if not msas['unpairedMsa']:
        raise ValueError('the search gave no MSA')
    return msas


def mmseqs_search(config, chains):
    """MMseqs2 MSAs for the chains the library did not have, with ABCFold's
    own tool, without predicting anything."""
    wanted = {'dialect': 'alphafold3', 'version': 2, 'name': 'msa_search', 'modelSeeds': [1],
              'sequences': [{'protein': {'id': 'Q%d' % number, 'sequence': chain['sequence']}}
                            for number, chain in enumerate(chains)]}
    with open('msa_missing.json', 'w', encoding='utf-8') as handle:
        json.dump(wanted, handle)
    command = [os.environ.get('ABCFOLD_MMSEQS2MSA', 'mmseqs2msa'),
               '--input_json', 'msa_missing.json', '--output_json', 'msa_searched.json']
    if config.get('templates'):
        command.append('--templates')
    subprocess.run(command, check=True)
    with open('msa_searched.json', encoding='utf-8') as handle:
        searched = json.load(handle)
    by_sequence = {}
    for entry in searched['sequences']:
        protein = entry['protein']
        sequence = protein['sequence'].upper()
        by_sequence[sequence] = msas_of(protein, sequence)
    return [by_sequence[chain['sequence']] for chain in chains]


def computed_or_waited_for(config, store, position, chain, ours, versions):
    """(msas, record) of a chain the library did not have: searched here, unless
    another job stored it while this one waited for the protein's lock."""
    sequence, library = chain['sequence'], config.get('library')
    with building(store, sequence) if store else contextlib.nullcontext():
        if store:
            entry = store.entry(sha256(sequence))
            if entry and (not config.get('templates') or has_templates(store, entry)):
                msas = store.load(entry, held=True)
                if msas:
                    return msas, hit_record(chain, {'source': 'library', 'set': store, 'entry': entry})
        record = chain_record(chain, 'computed', computedWith='database', method='jackhmmer', computedAt=now())
        say('chain %s: not in the library, searching the local databases (jackhmmer)' % chain['ids'][0])
        msas = compute_features(config, position, sequence)
        if library:
            try:
                record['writtenTo'] = keep_computed(library, config.get('databases'), sequence, msas, True, ours, versions,
                                                    config.get('userId'))
                record['store'] = record['writtenTo']
                record['provenance'] = provenance_ref(os.path.join(library, 'features', record['writtenTo']), sequence)
            except OSError as err:
                say('chain %s was not written to the library: %s' % (chain['ids'][0], err))
        return msas, record


def prepare(config_path):
    config, data, chains = load_job(config_path)
    search, templates = config['search'], bool(config.get('templates'))
    versions = software_versions(config.get('templateEnv'))
    ours = database_files(config.get('databases'))
    user_id, service = config.get('userId'), config.get('mmseqs2Server')
    report = {'schema': 1, 'search': search, 'method': METHOD_OF[search], 'mmseqs2Server': service,
              'templates': templates, 'used': False, 'note': None,
              'checkedAt': now(), 'software': versions, 'databases': ours, 'chains': []}

    def search_as_usual(note):
        report['note'] = note
        # without AlphaFold 3 or MMseqs2, abcfold searches for nothing at all
        searches = search == 'mmseqs2' or 'alphafold3' in (config.get('models') or [])
        if searches:
            report['chains'] = [chain_record(chain, 'computed', computedWith=search, method=METHOD_OF[search])
                                for chain in chains]
        else:
            report['chains'] = [chain_record(chain, 'none') for chain in chains]
        save_report(config, report)
        say(note)
        return 1

    if not chains:
        return search_as_usual('No protein chain to look up.')
    provided = config.get('provided') or {}
    # A local database search with AlphaFold 3: the other engines are given
    # what AlphaFold 3 was given, so MSAs and templates can all be supplied.
    computes = search == 'database' and 'alphafold3' in (config.get('models') or [])
    # Otherwise only AlphaFold 3 takes templates from the input file.
    if templates and not computes and set(config.get('models') or []) != {'alphafold3'}:
        return search_as_usual('With templates, the library is only used for AlphaFold 3 alone.')

    sets = []
    library = config.get('library')
    if library:
        sets = feature_sets(library, search, config.get('databases'), versions)

    results, missing = {}, []
    for position, chain in enumerate(chains):
        given = provided.get(sha256(chain['sequence']))
        if given:
            try:
                msas = provided_msas(given, chain['sequence'])
                extra = {}
                # a file from one of the library's stores: its method and provenance
                if given.get('store') and library:
                    extra = {'method': METHOD_OF[search], 'store': given['store'],
                             'provenance': provenance_ref(os.path.join(library, 'features', given['store']),
                                                          chain['sequence'])}
                results[position] = (msas, chain_record(
                    chain, 'provided', file=os.path.basename(given.get('featuresPath') or given['unpairedMsaPath']),
                    **extra))
                continue
            except (OSError, ValueError, KeyError, lzma.LZMAError, TypeError, AttributeError, EOFError) as err:
                say('the MSA given for chain %s is not used: %s' % (chain['ids'][0], err))
        hit = look_up(sets, chain['sequence'], templates) if sets else None
        if hit:
            results[position] = (hit['msas'], hit_record(chain, hit))
            continue
        # a stored MSA without current templates: search for those alone
        hit = look_up(sets, chain['sequence'], False) if sets and templates and search == 'database' else None
        if hit:
            max_date = str(hit['set'].max_template_date or '')
            if not re.fullmatch(r'\d{4}-\d{2}-\d{2}', max_date):
                max_date = DEFAULT_TEMPLATE_DATE
            try:
                msas = dict(hit['msas'], templates=redo_templates(
                    config, position, chain['sequence'], hit['msas'], max_date))
            except (OSError, ValueError, KeyError, TypeError, AttributeError, EOFError, lzma.LZMAError,
                    subprocess.SubprocessError) as err:
                say('templates for chain %s could not be redone: %s' % (chain['ids'][0], err))
            else:
                record = dict(hit_record(chain, hit), templatesRedone=True, maxTemplateDate=max_date)
                if hit['source'] == 'library':
                    try:
                        record['writtenTo'] = write_back(library, 'database', chain['sequence'], msas, True, ours,
                                                         versions, templates_since(config.get('databases')), user_id)
                        record['store'] = record['writtenTo']
                        record['provenance'] = provenance_ref(
                            os.path.join(library, 'features', record['writtenTo']), chain['sequence'])
                    except OSError as err:
                        say('chain %s was not written to the library: %s' % (chain['ids'][0], err))
                results[position] = (msas, record)
                continue
        missing.append(position)

    if missing and computes:
        # the same protein twice in one job is computed once
        done = {}
        store = shared_store(library, config.get('databases'), versions) if library else None
        for position in missing:
            chain = chains[position]
            sequence = chain['sequence']
            try:
                if sequence not in done:
                    done[sequence] = computed_or_waited_for(config, store, position, chain, ours, versions)
            except (OSError, ValueError, KeyError, TypeError, AttributeError, EOFError, lzma.LZMAError,
                    subprocess.SubprocessError) as err:
                return search_as_usual('The separate database search failed (%s); searching as usual.' % err)
            msas, record = done[sequence]
            results[position] = (msas, dict(record, ids=chain['ids']))
    elif missing and search != 'mmseqs2':
        return search_as_usual('Searching the local databases.')
    elif missing:
        try:
            searched = mmseqs_search(config, [chains[p] for p in missing])
        except (OSError, ValueError, KeyError, TypeError, AttributeError, subprocess.CalledProcessError) as err:
            return search_as_usual('The separate MMseqs2 step failed (%s); searching as usual.' % err)
        for position, msas in zip(missing, searched):
            chain = chains[position]
            record = chain_record(chain, 'computed', computedWith='mmseqs2', method='mmseqs2', computedAt=now())
            if library:
                try:
                    record['writtenTo'] = keep_mmseqs2(library, chain['sequence'], msas, templates, ours, versions,
                                                       user_id, service)
                    record['store'] = record['writtenTo']
                    record['provenance'] = provenance_ref(
                        os.path.join(library, 'features', record['writtenTo']), chain['sequence'])
                except OSError as err:
                    say('chain %s was not written to the library: %s' % (chain['ids'][0], err))
            results[position] = (msas, record)

    for position, chain in enumerate(chains):
        msas, record = results[position]
        chain['protein'].update({
            # the MSA's first row has to be the sequence exactly
            'sequence': chain['sequence'],
            'unpairedMsa': msas['unpairedMsa'],
            'pairedMsa': msas['pairedMsa'],
            'templates': msas['templates'] if templates else [],
        })
        report['chains'].append(record)
        say('chain %s: %s' % (chain['ids'][0], record['source']))
    with open(config['prepared'], 'w', encoding='utf-8') as handle:
        json.dump(data, handle)
    report['used'] = True
    save_report(config, report)
    return 0


def harvest(config_path):
    """After a run that searched by itself: AlphaFold 3's data file holds the
    MSAs it computed."""
    config, _, chains = load_job(config_path)
    library = config.get('library')
    try:
        with open(config['report'], encoding='utf-8') as handle:
            report = json.load(handle)
    except (OSError, ValueError):
        return 0
    if not library or report.get('used'):
        return 0
    wanted = {}
    for record, chain in zip(report['chains'], chains):
        if record['source'] == 'computed' and not record.get('writtenTo'):
            wanted[chain['sequence']] = record
    versions = software_versions(config.get('templateEnv'))
    ours = database_files(config.get('databases'))
    pattern = os.path.join(glob.escape(config['outputDir']), 'alphafold3_*', '*_data.json')
    for path in sorted(glob.glob(pattern)):
        try:
            produced = read_json(path, MAX_TEXT)['sequences']
        except (OSError, ValueError, KeyError, TypeError):
            continue
        for entry in produced:
            protein = entry.get('protein') if isinstance(entry, dict) else None
            if not protein:
                continue
            sequence = str(protein.get('sequence', '')).upper()
            record = wanted.get(sequence)
            if not record:
                continue
            try:
                msas = msas_of(protein, sequence)
                if not msas['unpairedMsa']:
                    continue
                searched_templates = report.get('templates') or bool(msas['templates'])
                if config['search'] == 'database':
                    record['writtenTo'] = keep_computed(library, config.get('databases'), sequence, msas,
                                                        searched_templates, ours, versions, config.get('userId'))
                else:
                    record['writtenTo'] = keep_mmseqs2(library, sequence, msas, searched_templates, ours, versions,
                                                       config.get('userId'), config.get('mmseqs2Server'))
                record['store'] = record['writtenTo']
                record['provenance'] = provenance_ref(os.path.join(library, 'features', record['writtenTo']), sequence)
                record['computedAt'] = now()
                del wanted[sequence]
            except (OSError, ValueError, TypeError) as err:
                say('a computed MSA was not written to the library: %s' % err)
    save_report(config, report)
    return 0


def main(argv):
    if len(argv) != 3 or argv[1] not in ('prepare', 'harvest'):
        print('usage: msa_library.py prepare|harvest msa_config.json', file=sys.stderr)
        return 2
    os.umask(0o002)
    return prepare(argv[2]) if argv[1] == 'prepare' else harvest(argv[2])


if __name__ == '__main__':
    sys.exit(main(sys.argv))
