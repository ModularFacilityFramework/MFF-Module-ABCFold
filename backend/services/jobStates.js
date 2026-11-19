// Job states, in one place. The Slurm module owns the vocabulary for jobs that
// reached Slurm (passed through verbatim - see slurmClient.js); this module
// adds two states of its own for jobs that did not:
//   'queued' - waiting in this module's per-user queue, not sent to Slurm yet
//   'draft'  - could not be sent (see failure_reason); resubmit puts it back
//              in the queue
const TERMINAL_STATES = ['COMPLETED', 'FAILED', 'CANCELLED', 'TIMEOUT', 'NODE_FAIL', 'OUT_OF_MEMORY', 'PREEMPTED', 'DEADLINE', 'BOOT_FAIL'];
const QUEUED = 'queued';
const DRAFT = 'draft';

module.exports = { TERMINAL_STATES, QUEUED, DRAFT };
