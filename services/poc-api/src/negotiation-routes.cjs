'use strict';

// Principal (cookie) routes: /api/agents/:id/negotiation-rules (build contract §4.3).
// Mounted inside app.cjs's unifiedBackend block (AHA-V1:principal-routes), after the
// Origin, cookie and CSRF checks. Returns true when it handled the request.
// WS0 stub: matches nothing. WS3 owns this file.

async function negotiationRoutes({ path, method, url, req, actor, key, store, send, jsonBody }) {
  return false;
}

module.exports = { negotiationRoutes };
