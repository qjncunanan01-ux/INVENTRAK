// Wait until a server returned by listen()/listen(0) is actually bound.
//
// Node 24 changed nothing about the API, but listen(0) now hands back the
// server BEFORE the 'listening' event fires on some platforms, so
// `server.address()` is null in the same tick. Every suite that picked a free
// port this way crashed with
// `TypeError: Cannot read properties of null (reading 'port')` in its before()
// hook, which reported the whole suite as failed without a single test running.
//
// On older Node the server is already listening here, so this resolves
// immediately and stays a no-op.
function listenOn(server) {
  if (server.listening) return Promise.resolve(server);
  return new Promise((resolve, reject) => {
    server.once('listening', () => resolve(server));
    server.once('error', reject);
  });
}

module.exports = { listenOn };
