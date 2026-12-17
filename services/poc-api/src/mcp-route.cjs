'use strict';

// POST /mcp: Relay's buyer MCP server over stateless Streamable HTTP, JSON
// responses only (build contract D12, §5). WS5 owns this file. Returns false
// unless the path is /mcp and store.features.agentBuyers is on.
//
// - Every method, initialize included, needs a Bearer rba_… token. A missing,
//   invalid, expired or revoked token or connection is 401 with WWW-Authenticate
//   pointing at the protected-resource metadata, so an MCP host starts OAuth.
// - A paused, revoked or expired mandate is never an HTTP error here: the tool
//   call answers isError with the code and a next step (buyerOperations decides).
// - Origin, when sent, must be Relay's own origin (DNS-rebinding defence); app.cjs
//   has already checked the Host exactly.
// - GET → 405 (no SSE stream), notifications → 202 with no body, Mcp-Session-Id is
//   ignored and never issued.

const { HttpError } = require('../../../packages/contracts/src/input.cjs');
const { createMcpHandler } = require('../../../packages/buyer-mcp/src/server.cjs');
const { SUPPORTED_PROTOCOL_VERSIONS, ERRORS, error: rpcError } = require('../../../packages/buyer-mcp/src/protocol.cjs');
const { buyerOperations, authBudget, authFailed } = require('./buyer-api.cjs');
const { clientAddress, resourceMetadataUrl } = require('./oauth-routes.cjs');

const handlers = new WeakMap();
function handlerFor(store) {
  if (!handlers.has(store)) handlers.set(store, createMcpHandler({ operations: buyerOperations(store) }));
  return handlers.get(store);
}

// MCP authorization (2025-06-18) and RFC 9728 §5.1: a 401 names the protected
// resource metadata, so a host such as claude.ai can discover Relay's OAuth server.
function challenge(expected, extra = '') {
  return `Bearer resource_metadata="${resourceMetadataUrl(expected.origin)}", scope="buy"${extra}`;
}
function bearer(req) {
  const match = /^Bearer (\S+)$/.exec(req.headers.authorization || '');
  return match ? match[1] : null;
}
function mediaType(req) {
  return (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
}

async function mcpRoute({ req, res, url, store, send, jsonBody, expected, trustProxy = false }) {
  if (url.pathname !== '/mcp' || !store.features?.agentBuyers) return false;
  const requestId = res.getHeader('X-Request-Id');
  const refuse = (status, code, message, rpcCode = ERRORS.INVALID_REQUEST) => {
    send(status, rpcError(null, rpcCode, message, { code, requestId }));
    return true;
  };

  // A browser page on another origin must never reach the server through a
  // rebound DNS name; a real MCP host sends no Origin or Relay's own.
  if (req.headers.origin !== undefined && req.headers.origin !== expected.origin) return refuse(403, 'ORIGIN_FORBIDDEN', 'This origin is not permitted.');
  // CORS: no Access-Control-Allow-Origin is ever granted. MCP hosts (claude.ai's
  // connector servers, Claude Desktop through them, Claude Code) call server to
  // server; a preflight from Relay's own pages needs nothing more than this.
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { Allow: 'POST, OPTIONS' });
    res.end();
    return true;
  }
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return refuse(405, 'METHOD_NOT_ALLOWED', 'Relay’s MCP server is stateless: POST JSON-RPC messages; there is no SSE stream.');
  }

  const token = bearer(req);
  const address = clientAddress(req, trustProxy);
  let principal;
  try {
    // AHA-SEC-3: an address with too many failed authentications is refused first.
    authBudget(store, address);
    if (!token) throw new HttpError(401, 'TOKEN_REQUIRED', 'Send the access token as a Bearer token.');
    principal = await store.buyerPrincipal(token);
  } catch (failure) {
    if (!(failure instanceof HttpError)) throw failure;
    if (failure.status === 401) {
      authFailed(store, address);
      res.setHeader('WWW-Authenticate', challenge(expected, token ? ', error="invalid_token"' : ''));
    }
    if (failure.status === 429 && failure.retryAfterSeconds) res.setHeader('Retry-After', String(failure.retryAfterSeconds));
    return refuse(failure.status, failure.code, failure.message);
  }

  const version = req.headers['mcp-protocol-version'];
  if (version !== undefined && !SUPPORTED_PROTOCOL_VERSIONS.includes(version)) {
    return refuse(400, 'UNSUPPORTED_PROTOCOL_VERSION', `Unsupported MCP-Protocol-Version. Supported: ${SUPPORTED_PROTOCOL_VERSIONS.join(', ')}.`);
  }
  if (mediaType(req) !== 'application/json') return refuse(415, 'UNSUPPORTED_MEDIA_TYPE', 'Send Content-Type: application/json.');

  let message;
  try { message = await jsonBody(req); }
  catch (failure) {
    if (!(failure instanceof HttpError)) throw failure;
    if (failure.status === 413) return refuse(413, 'BODY_TOO_LARGE', 'MCP messages are limited to 400 000 bytes.');
    return refuse(400, failure.code, 'Parse error: the body is not valid JSON.', ERRORS.PARSE_ERROR);
  }

  const response = await handlerFor(store).handle(principal, message);
  if (response === null) {
    res.writeHead(202);
    res.end();
    return true;
  }
  // A message that is not valid JSON-RPC is a bad HTTP request; every other
  // answer, JSON-RPC errors and tool errors included, is 200.
  const malformed = response.error && response.id === null && [ERRORS.PARSE_ERROR, ERRORS.INVALID_REQUEST].includes(response.error.code);
  send(malformed ? 400 : 200, response);
  return true;
}

module.exports = { mcpRoute };
