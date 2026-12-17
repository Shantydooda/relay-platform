'use strict';

// Principal (cookie) routes: /api/oauth/authorize-info, /api/oauth/consent, /api/oauth/deny, /api/agent-connections* (build contract §4.3).
// Mounted inside app.cjs's unifiedBackend block (AHA-V1:principal-routes), after the
// Origin, cookie and CSRF checks. Returns true when it handled the request.
//
// The consent page (/oauth/authorize, WS6) reads the request with authorize-info,
// then posts consent or deny and navigates to the returned redirectTo. The
// resource indicator is checked here against the configured origin, and the
// authorization response carries `iss` (RFC 9207).

const { fail } = require('../../../packages/contracts/src/input.cjs');

const AUTHORIZE_QUERY = ['client_id', 'redirect_uri', 'response_type', 'code_challenge', 'code_challenge_method', 'state', 'resource', 'scope'];

function checkResource(resource, origin) {
  if (resource !== undefined && resource !== null && resource !== '' && resource !== `${origin}/mcp`) fail(400, 'invalid_target', 'Relay issues tokens for its MCP resource only.');
}
function withIssuer(result, origin) {
  const target = new URL(result.redirectTo);
  target.searchParams.set('iss', origin);
  return { ...result, redirectTo: target.toString() };
}

async function connectionRoutes({ path, method, url, req, actor, key, store, send, jsonBody }) {
  if (!store.features?.agentBuyers) return false;
  const origin = url.origin;
  if (path === '/api/oauth/authorize-info' && method === 'GET') {
    const query = {};
    for (const name of url.searchParams.keys()) if (!AUTHORIZE_QUERY.includes(name)) fail(400, 'invalid_request', `Unsupported parameter: ${name}.`);
    for (const name of AUTHORIZE_QUERY) {
      const values = url.searchParams.getAll(name);
      if (values.length > 1) fail(400, 'invalid_request', `${name} was sent more than once.`);
      if (values.length) query[name] = values[0];
    }
    checkResource(query.resource, origin);
    send(200, await store.oauthAuthorizeInfo(actor, query));
    return true;
  }
  if ((path === '/api/oauth/consent' || path === '/api/oauth/deny') && method === 'POST') {
    const body = await jsonBody(req);
    checkResource(body?.resource, origin);
    const result = path.endsWith('consent') ? await store.approveAgentConnection(actor, body, key) : await store.denyAgentConnection(actor, body, key);
    send(200, withIssuer(result, origin));
    return true;
  }
  if (path === '/api/agent-connections' && method === 'GET') {
    send(200, { connections: await store.agentConnections(actor) });
    return true;
  }
  const revoke = path.match(/^\/api\/agent-connections\/([0-9a-f-]{36})\/revoke$/);
  if (revoke && method === 'POST') {
    send(200, await store.revokeAgentConnection(actor, revoke[1], await jsonBody(req), key));
    return true;
  }
  return false;
}

module.exports = { connectionRoutes };
