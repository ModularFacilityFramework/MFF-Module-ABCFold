// Whether core is stopping the backend (core >= v0.1.343; false on older ones).
function isShuttingDown(coreApi) {
  return typeof coreApi.isShuttingDown === 'function' && coreApi.isShuttingDown();
}

module.exports = { isShuttingDown };
