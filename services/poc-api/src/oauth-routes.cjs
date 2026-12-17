'use strict';

// OAuth 2.1 for AI connections: discovery metadata, dynamic client registration,
// the authorize page entry and the token endpoint (build contract §4.2).
// WS0 stub: matches nothing. WS4 owns this file.
// Returns true when it handled the request, false otherwise. Handles nothing
// unless the path is its own and store.features.agentBuyers is on.

async function oauthRoutes({ req, res, url, store, send, expected, trustProxy }) {
  return false;
}

module.exports = { oauthRoutes };
