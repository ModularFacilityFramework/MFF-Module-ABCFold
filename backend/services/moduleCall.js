// A call to another module's routes, bound to ONE person:
// (method, path, options) -> callModule-style { ok, status, data, error }.
//  - asCaller: a person's own request - their own token, passed straight
//    through.
//  - asUser: the module's own timer, with no request and no browser:
//    coreApi.callModuleAsUser(), which core allows only for a module that
//    declares "actsAsUsers" and only towards a module it "requires". Against a
//    core without it, answers status 0 (nothing is ever sent) instead of
//    throwing.
function asCaller(coreApi, token, moduleId) {
  return (method, path, options) => coreApi.callModule(token, moduleId, method, path, options);
}

function asUser(coreApi, userId, moduleId) {
  return async (method, path, options) => {
    if (typeof coreApi.callModuleAsUser !== 'function') {
      return { ok: false, status: 0, error: 'This core cannot act for a user in the background yet.', refused: true, reason: 'unsupported' };
    }
    return coreApi.callModuleAsUser(userId, moduleId, method, path, options);
  };
}

module.exports = { asCaller, asUser };
