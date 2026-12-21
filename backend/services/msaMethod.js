// The MSA method of a job: how the alignments of its proteins are made.
//   jackhmmer  a search of the local sequence databases (AlphaFold 3's own)
//   mmseqs2    MMseqs2, on the public ColabFold server today, on the facility's
//              own MMseqs2 service once that is installed
// The names are exactly these two (the same as AlphaPulldown's, in the shared
// feature store, where each method has a store of its own). The older Run tab
// field `mmseqs2` (true/false) still means the same and is read when no method
// is named.
const { JobFieldError } = require('./jobFields');

const METHODS = ['jackhmmer', 'mmseqs2'];
const SERVERS = ['public', 'local'];
const LOCAL_NOT_INSTALLED = 'The local MMseqs2 service is not installed yet.';

// { method, mmseqs2Server } for what a caller sent. `defaultMmseqs2`: the
// person's Setup default, used when the caller named nothing. Throws
// JobFieldError for a name that is not one of the above, or the local service
// while it does not exist.
function resolveMsaMethod({ msaMethod, mmseqs2, mmseqs2Server } = {}, defaultMmseqs2 = false) {
  let method;
  if (msaMethod !== undefined && msaMethod !== null) {
    if (!METHODS.includes(msaMethod)) throw new JobFieldError('The MSA method must be jackhmmer or mmseqs2.');
    method = msaMethod;
  } else if (mmseqs2 !== undefined && mmseqs2 !== null) {
    method = mmseqs2 ? 'mmseqs2' : 'jackhmmer';
  } else {
    method = defaultMmseqs2 ? 'mmseqs2' : 'jackhmmer';
  }
  if (method === 'jackhmmer') return { method, mmseqs2Server: null };
  if (mmseqs2Server !== undefined && mmseqs2Server !== null && !SERVERS.includes(mmseqs2Server)) {
    throw new JobFieldError('The MMseqs2 server must be public or local.');
  }
  if (mmseqs2Server === 'local') throw new JobFieldError(LOCAL_NOT_INSTALLED);
  return { method, mmseqs2Server: 'public' };
}

// The method a saved job asked for (its run_params), or null when it says none.
function methodOfParams(params) {
  if (!params || typeof params !== 'object') return null;
  if (METHODS.includes(params.msaMethod)) return params.msaMethod;
  if (typeof params.mmseqs2 === 'boolean') return params.mmseqs2 ? 'mmseqs2' : 'jackhmmer';
  return null;
}

module.exports = { METHODS, resolveMsaMethod, methodOfParams, LOCAL_NOT_INSTALLED };
