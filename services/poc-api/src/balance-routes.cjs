'use strict';

// Principal (cookie) routes: /api/balance, /api/balance/open (build contract §4.3).
// Mounted inside app.cjs's unifiedBackend block (AHA-V1:principal-routes), after the
// Origin, cookie and CSRF checks. Returns true when it handled the request.
// WS0 stub: matches nothing. WS1 owns this file.

async function balanceRoutes({ path, method, url, req, actor, key, store, send, jsonBody }) {
  return false;
}

module.exports = { balanceRoutes };
