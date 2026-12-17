'use strict';

// OAuth 2.1 for AI connections: discovery metadata, dynamic client registration
// and the token endpoint (build contract §4.2). GET /oauth/authorize is the SPA
// consent page, served by app.cjs; its API is in connection-routes.cjs.
// Returns true when it handled the request, false otherwise. Handles nothing
// unless the path is its own and store.features.agentBuyers is on.
//
// - Metadata is built from the configured origin, never from request headers.
// - Registration and token requests are server-to-server: any Origin is refused.
// - Errors use RFC 6749 / RFC 7591 bodies: { error, error_description }.

const { HttpError, fail } = require('../../../packages/contracts/src/input.cjs');

const REGISTER_LIMIT = 16384;
const FORM_LIMIT = 8192;
const METADATA_PATHS = new Set(['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-authorization-server']);
const PATHS = new Set([...METADATA_PATHS, '/oauth/register', '/oauth/token']);
const isMetadataPath = path => METADATA_PATHS.has(path);
// RFC 9728 §3.1: the metadata for resource <origin>/mcp lives at this path-inserted address.
const resourceMetadataUrl = origin => `${origin}/.well-known/oauth-protected-resource/mcp`;

function clientAddress(req, trustProxy = false) {
  const socket = req.socket?.remoteAddress || 'unknown';
  if (!trustProxy) return socket;
  const header = req.headers['x-forwarded-for'];
  const last = String(Array.isArray(header) ? header.at(-1) : header || '').split(',').at(-1).trim();
  return /^[0-9a-fA-F:.]{2,45}$/.test(last) ? last : socket;
}
async function boundedBody(req, limit) {
  if (Number(req.headers['content-length']) > limit) fail(413, 'invalid_request', 'The request is too large.');
  return new Promise((resolve, reject) => {
    let size = 0, exceeded = false;
    const chunks = [];
    req.on('data', chunk => {
      if (exceeded) return;
      size += chunk.length;
      if (size > limit) { exceeded = true; reject(new HttpError(413, 'invalid_request', 'The request is too large.')); }
      else chunks.push(chunk);
    });
    req.on('end', () => { if (!exceeded) resolve(Buffer.concat(chunks).toString('utf8')); });
    req.on('aborted', () => reject(new HttpError(400, 'invalid_request', 'The request was interrupted.')));
    req.on('error', reject);
  });
}
// application/x-www-form-urlencoded only, bounded, no repeated parameters (RFC 6749 §3.2).
async function formBody(req, limit = FORM_LIMIT) {
  if ((req.headers['content-type'] || '').split(';')[0].trim().toLowerCase() !== 'application/x-www-form-urlencoded') fail(400, 'invalid_request', 'Send application/x-www-form-urlencoded.');
  const params = new URLSearchParams(await boundedBody(req, limit));
  const form = {};
  for (const [name, value] of params) {
    if (Object.hasOwn(form, name)) fail(400, 'invalid_request', `${name} was sent more than once.`);
    form[name] = value;
  }
  return form;
}
async function registrationBody(req) {
  if ((req.headers['content-type'] || '').split(';')[0].trim().toLowerCase() !== 'application/json') fail(400, 'invalid_client_metadata', 'Send application/json.');
  try { return JSON.parse(await boundedBody(req, REGISTER_LIMIT)); }
  catch (error) { if (error instanceof HttpError) throw error; return fail(400, 'invalid_client_metadata', 'The registration must be valid JSON.'); }
}

function protectedResource(origin) {
  return { resource: `${origin}/mcp`, authorization_servers: [origin], scopes_supported: ['buy'], bearer_methods_supported: ['header'], resource_name: 'Relay buyer MCP' };
}
function authorizationServer(origin) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: ['buy'],
    authorization_response_iss_parameter_supported: true,
  };
}
function oauthStatus(error) {
  if (error.code === 'RATE_LIMITED') return 429;
  return error.status;
}
function oauthCode(error) {
  if (error.code === 'RATE_LIMITED') return 'rate_limited';
  // Application codes that are not OAuth codes become invalid_request.
  return /^[a-z_]+$/.test(error.code) ? error.code : 'invalid_request';
}

async function oauthRoutes({ req, res, url, store, send, expected, trustProxy }) {
  const path = url.pathname;
  if (!PATHS.has(path) || !store.features?.agentBuyers) return false;
  const origin = expected.origin;
  try {
    if (METADATA_PATHS.has(path)) {
      // Public, credential-free discovery documents: any origin may read them (no
      // cookies are ever sent or honoured here). Everything else stays same-origin.
      res.setHeader('Access-Control-Allow-Origin', '*');
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET', 'Access-Control-Allow-Headers': 'MCP-Protocol-Version', 'Access-Control-Max-Age': '600' });
        res.end();
        return true;
      }
      if (req.method !== 'GET') fail(405, 'invalid_request', 'Use GET.');
      // The metadata never changes between deploys of one origin; let hosts cache it briefly.
      res.setHeader('Cache-Control', 'public, max-age=300');
      send(200, path.startsWith('/.well-known/oauth-protected-resource') ? protectedResource(origin) : authorizationServer(origin));
      return true;
    }
    if (req.method !== 'POST') fail(405, 'invalid_request', 'Use POST.');
    // Server-to-server only: a browser page can't register clients or redeem codes.
    if (req.headers.origin !== undefined) fail(403, 'invalid_request', 'This endpoint isn’t available to browsers.');
    if (path === '/oauth/register') {
      send(201, await store.registerOAuthClient(await registrationBody(req), clientAddress(req, trustProxy)));
      return true;
    }
    // AHA-SEC-3: token requests are limited per client address.
    const verdict = require('./buyer-rate-limit.cjs').addressLimiterFor(store).take(clientAddress(req, trustProxy), 'token');
    if (!verdict.allowed) {
      res.setHeader('Retry-After', String(verdict.retryAfterSeconds));
      fail(429, 'RATE_LIMITED', 'Too many token requests from this address. Wait and try again.');
    }
    const form = await formBody(req);
    if (form.resource !== undefined && form.resource !== `${origin}/mcp`) fail(400, 'invalid_target', 'Relay issues tokens for its MCP resource only.');
    res.setHeader('Pragma', 'no-cache');
    send(200, await store.exchangeOAuthToken(form));
    return true;
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    send(oauthStatus(error), { error: oauthCode(error), error_description: error.message });
    return true;
  }
}

module.exports = { oauthRoutes, formBody, protectedResource, authorizationServer, clientAddress, isMetadataPath, resourceMetadataUrl };
