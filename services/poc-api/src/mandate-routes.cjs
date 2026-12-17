'use strict';

// Principal (cookie) routes: /api/mandates*, /api/mandate-approvals*, /api/ai-activity, /api/tasks/:id/receipt, /api/tasks/:id/hire (build contract §4.3).
// Mounted inside app.cjs's unifiedBackend block (AHA-V1:principal-routes), after the
// Origin, cookie and CSRF checks. Returns true when it handled the request.
// WS0 stub: matches nothing. WS2 owns this file.

async function mandateRoutes({ path, method, url, req, actor, key, store, send, jsonBody }) {
  return false;
}

module.exports = { mandateRoutes };
