'use strict';

// Principal (cookie) routes: /api/agents/:id/negotiation-rules (build contract §4.3).
// Mounted inside app.cjs's unifiedBackend block (AHA-V1:principal-routes), after the
// Origin, cookie and CSRF checks. Returns true when it handled the request.
// Only the agent's builder reads or changes these rules; buyers never see them.
// No screen in v1 (§13): reference sellers set their rules through this route.

const RULES = /^\/api\/agents\/([0-9a-f-]{36})\/negotiation-rules$/;

async function negotiationRoutes({ path, method, req, actor, key, store, send, jsonBody }) {
  const match = RULES.exec(path);
  if (!match || !store.features?.agentBuyers || !store.setNegotiationRules) return false;
  if (method === 'GET') { send(200, await store.sellerNegotiationRules(actor, match[1])); return true; }
  if (method === 'PUT') { send(200, await store.setNegotiationRules(actor, match[1], await jsonBody(req), key)); return true; }
  return false;
}

module.exports = { negotiationRoutes };
