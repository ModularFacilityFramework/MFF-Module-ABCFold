// A call to another module's routes, bound to ONE person:
// (method, path, options) -> callModule-style { ok, status, data, error }.
//  - asCaller: a person's own request - their own token, passed straight
//    through.
//  - asUser: the module's own timer, with no request and no browser:
//    coreApi.callModuleAsUser(), which core allows only for a module that
//    declares "actsAsUsers" and only towards a module it "requires".
function asCaller(coreApi, token, moduleId) {
  return (method, path, options) => coreApi.callModule(token, moduleId, method, path, options);
}

function asUser(coreApi, userId, moduleId) {
  return (method, path, options) => coreApi.callModuleAsUser(userId, moduleId, method, path, options);
}

module.exports = { asCaller, asUser };
