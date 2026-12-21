#!/usr/bin/env python3
"""Runs one AlphaPulldown program with the search thread counts set.

  search_threads.py <threads per search> <script> <the script's own arguments>

AlphaPulldown (through AlphaFold 3) starts four searches at once for a protein
(bfd, uniref90, uniprot, mgnify) and fixes each one's thread count at 8, in two
constants and in the template search's own command. With the facility's 4 CPUs
for a protein that is far too many threads, so this sets them before the script
runs: the two constants, and every `--cpu N`, `-cpu N` or `--cpu=N` in the
command line of any program the script starts. The script itself, its
arguments and its exit code are left as they are. Standard library only.
"""
import os
import re
import runpy
import shutil
import subprocess
import sys

CPU_EQUALS = re.compile(r'^(--?cpu)=\d+$')


def with_threads(command, threads):
    """The command with its thread count replaced; anything else is returned as it is."""
    if not isinstance(command, (list, tuple)):
        return command
    changed = list(command)
    for position, argument in enumerate(changed):
        if not isinstance(argument, str):
            continue
        found = CPU_EQUALS.match(argument)
        if found:
            changed[position] = '%s=%d' % (found.group(1), threads)
        elif argument in ('--cpu', '-cpu') and position + 1 < len(changed) \
                and isinstance(changed[position + 1], str) and changed[position + 1].isdigit():
            changed[position + 1] = str(threads)
    return changed


def main(argv):
    if len(argv) < 3 or not argv[1].isdigit() or int(argv[1]) < 1:
        print('usage: search_threads.py <threads per search> <script> [arguments]', file=sys.stderr)
        return 2
    threads, script = int(argv[1]), argv[2]
    path = script if os.path.isfile(script) else shutil.which(script)
    if not path:
        print('search_threads.py: %s was not found' % script, file=sys.stderr)
        return 2
    try:
        from alphapulldown.features import af3_pipeline
        af3_pipeline.JACKHMMER_N_CPU = threads
        af3_pipeline.NHMMER_N_CPU = threads
    except Exception as err:   # another version, or not the AlphaFold 3 pipeline: only the command lines are changed
        print('search_threads.py: the pipeline constants were not set (%s)' % err, file=sys.stderr)

    started = subprocess.Popen

    class Popen(started):
        def __init__(self, args, *more, **named):
            super().__init__(with_threads(args, threads), *more, **named)

    subprocess.Popen = Popen
    sys.argv = [path] + argv[3:]
    sys.path.insert(0, os.path.dirname(os.path.abspath(path)))
    runpy.run_path(path, run_name='__main__')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
