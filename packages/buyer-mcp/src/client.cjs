'use strict';

// A small MCP client for Relay's buyer server, built on fetch and node:crypto with
// no dependencies. It does what an MCP host such as Claude Code does:
//   protected-resource discovery (from the 401's WWW-Authenticate) → authorization
//   server metadata → dynamic client registration → PKCE S256 authorization →
//   code exchange → Streamable HTTP JSON-RPC with the bearer token → refresh.
// Used by scripts/demo-client.cjs and bin/relay-mcp-stdio.cjs. Not used by the server.

const http = require('node:http');
const { randomBytes, createHash, randomUUID } = require('node:crypto');

const PROTOCOL_VERSION = '2025-11-25';
const DEFAULT_TIMEOUT_MS = 15000;

class RelayClientError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'RelayClientError';
    Object.assign(this, details);
  }
}

async function request(url, { method = 'GET', headers = {}, body, timeoutMs = DEFAULT_TIMEOUT_MS, redirect = 'manual' } = {}) {
  const response = await fetch(url, { method, headers, body, redirect, signal: AbortSignal.timeout(timeoutMs) });
  const text = await response.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { status: response.status, headers: response.headers, json, text };
}

function pkce() {
  const verifier = randomBytes(48).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url'), method: 'S256' };
}

// The resource_metadata URL from a Bearer challenge (RFC 9728 §5.1).
function resourceMetadataUrl(header) {
  const match = /resource_metadata="([^"]+)"/.exec(header || '');
  return match ? match[1] : null;
}

// Discovery exactly as an MCP host does it: an unauthenticated call → 401 →
// protected-resource metadata → the authorization server's metadata.
async function discover(mcpUrl) {
  const probe = await request(mcpUrl, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'relay-discovery', version: '1.0.0' } } }) });
  if (probe.status !== 401) throw new RelayClientError(`Expected 401 from ${mcpUrl} before signing in, got ${probe.status}.`, { status: probe.status });
  const metadataUrl = resourceMetadataUrl(probe.headers.get('www-authenticate'));
  if (!metadataUrl) throw new RelayClientError('The 401 has no resource_metadata in WWW-Authenticate.');
  const resource = await request(metadataUrl);
  if (resource.status !== 200 || !resource.json?.authorization_servers?.length) throw new RelayClientError('Protected-resource metadata is missing authorization_servers.');
  const issuer = resource.json.authorization_servers[0];
  const server = await request(`${issuer.replace(/\/$/, '')}/.well-known/oauth-authorization-server`);
  if (server.status !== 200 || server.json?.issuer !== issuer) throw new RelayClientError('Authorization server metadata does not match its issuer.');
  if (!server.json.code_challenge_methods_supported?.includes('S256')) throw new RelayClientError('The authorization server does not support PKCE S256.');
  return { resource: resource.json, server: server.json };
}

async function register(server, { redirectUri, clientName = 'Relay demo client' }) {
  const response = await request(server.registration_endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: clientName, redirect_uris: [redirectUri], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }) });
  if (response.status !== 201) throw new RelayClientError(`Registration failed: ${response.json?.error_description || response.status}.`, { status: response.status });
  return response.json;
}

function authorizationUrl(server, { clientId, redirectUri, challenge, state, resource, scope = 'buy' }) {
  const url = new URL(server.authorization_endpoint);
  for (const [name, value] of Object.entries({ response_type: 'code', client_id: clientId, redirect_uri: redirectUri, code_challenge: challenge, code_challenge_method: 'S256', state, resource, scope })) {
    url.searchParams.set(name, value);
  }
  return url;
}

// Reads the authorization response from the redirect: checks state and the
// RFC 9207 issuer before trusting the code.
function codeFromRedirect(redirectTo, { state, issuer }) {
  const url = new URL(redirectTo);
  if (url.searchParams.get('state') !== state) throw new RelayClientError('The authorization response has the wrong state.');
  if (url.searchParams.get('iss') !== issuer) throw new RelayClientError('The authorization response has the wrong issuer.');
  const error = url.searchParams.get('error');
  if (error) throw new RelayClientError(`Authorization was refused: ${error}.`, { oauthError: error });
  const code = url.searchParams.get('code');
  if (!code) throw new RelayClientError('The authorization response has no code.');
  return code;
}

async function tokenRequest(server, fields) {
  const response = await request(server.token_endpoint, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() });
  if (response.status !== 200) throw new RelayClientError(`Token request failed: ${response.json?.error || response.status}.`, { status: response.status, oauthError: response.json?.error });
  return { ...response.json, obtainedAt: Date.now() };
}
function exchangeCode(server, { code, verifier, redirectUri, clientId, resource }) {
  return tokenRequest(server, { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri, client_id: clientId, resource });
}
function refreshTokens(server, { refreshToken, clientId }) {
  return tokenRequest(server, { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId });
}

// A one-shot loopback listener for the authorization redirect (RFC 8252 §7.3).
async function loopbackListener({ path = '/callback', timeoutMs = 300000 } = {}) {
  let settle;
  const received = new Promise((resolve, reject) => { settle = { resolve, reject }; });
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname !== path) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Relay: you can close this tab and go back to your terminal.');
    settle.resolve(`http://127.0.0.1:${server.address().port}${req.url}`);
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const timer = setTimeout(() => settle.reject(new RelayClientError('Timed out waiting for the authorization redirect.')), timeoutMs);
  timer.unref();
  const close = () => { clearTimeout(timer); server.close(); server.closeAllConnections?.(); };
  return { redirectUri: `http://127.0.0.1:${server.address().port}${path}`, received: received.finally(close), close };
}

// Streamable HTTP client: one POST per message, JSON responses (the server never
// streams). getToken() supplies the bearer; onUnauthorized() may refresh it once.
function createMcpClient({ url, getToken, onUnauthorized, clientInfo = { name: 'relay-demo-client', version: '1.0.0' }, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  let nextId = 1;
  let protocolVersion = null;
  async function post(message, retried = false) {
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${await getToken()}` };
    if (protocolVersion) headers['MCP-Protocol-Version'] = protocolVersion;
    const response = await request(url, { method: 'POST', headers, body: JSON.stringify(message), timeoutMs });
    if (response.status === 401 && onUnauthorized && !retried) {
      await onUnauthorized(response);
      return post(message, true);
    }
    return response;
  }
  async function rpc(method, params = {}) {
    const id = nextId++;
    const response = await post({ jsonrpc: '2.0', id, method, params });
    if (response.status !== 200 || !response.json) {
      throw new RelayClientError(`${method} failed with HTTP ${response.status}${response.json?.error?.message ? `: ${response.json.error.message}` : ''}.`, { status: response.status, body: response.json });
    }
    if (response.json.error) throw new RelayClientError(`${method}: ${response.json.error.message}`, { rpcError: response.json.error });
    return response.json.result;
  }
  return {
    async initialize() {
      const result = await rpc('initialize', { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo });
      protocolVersion = result.protocolVersion;
      const notified = await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
      if (notified.status !== 202) throw new RelayClientError(`notifications/initialized answered ${notified.status}, expected 202.`);
      return result;
    },
    listTools: async () => (await rpc('tools/list')).tools,
    callTool: (name, args = {}) => rpc('tools/call', { name, arguments: args }),
    rpc,
    post,
  };
}

// ---- Local principal helpers (the person's own browser session) -------------------
// The demo and its tests act as the person through the same cookie routes the web
// app uses. Never used for the AI's own calls.
function createSession(origin) {
  // The session cookie Relay sets: __Host- prefixed over HTTPS (the hosted pilot),
  // one per port on a local loopback server.
  const parsed = new URL(origin);
  const cookieName = parsed.protocol === 'https:' ? '__Host-relay_poc_session' : `relay_local_session_${parsed.port || '80'}`;
  let cookie = null, csrf = null;
  async function call(path, { method = 'GET', body } = {}) {
    const headers = { Origin: origin };
    if (cookie) headers.Cookie = `${cookieName}=${cookie}`;
    if (method !== 'GET') Object.assign(headers, { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID(), ...(csrf ? { 'X-CSRF-Token': csrf } : {}) });
    const response = await request(origin + path, { method, headers, body: body === undefined ? (method === 'GET' ? undefined : '{}') : JSON.stringify(body) });
    const set = response.headers.get('set-cookie');
    const match = set && new RegExp(`${cookieName}=([^;]*)`).exec(set);
    if (match) cookie = match[1] || null;
    if (response.json?.csrf) csrf = response.json.csrf;
    return response;
  }
  return {
    call,
    async signUp({ name, email, password }) {
      const response = await call('/api/auth/register', { method: 'POST', body: { name, email, password, workspace: 'buyer' } });
      if (response.status !== 201) throw new RelayClientError(`Sign-up failed: ${response.json?.error?.message || response.status}.`, { status: response.status });
      return response.json;
    },
    async signIn({ email, password }) {
      const response = await call('/api/auth/login', { method: 'POST', body: { email, password } });
      if (response.status !== 200) throw new RelayClientError(`Sign-in failed: ${response.json?.error?.message || response.status}.`, { status: response.status });
      return response.json;
    },
  };
}

// The whole OAuth flow for a local person who is already signed in: the consent
// page's own API (cookie, CSRF, Idempotency-Key) stands in for clicking Allow, then
// the client follows the redirect to its loopback listener like a browser would.
async function connectWithSession({ origin, session, mandateId, replaceConnection = false, clientName = 'Relay demo client' }) {
  const mcpUrl = `${origin}/mcp`;
  const { resource, server } = await discover(mcpUrl);
  const listener = await loopbackListener();
  try {
    const client = await register(server, { redirectUri: listener.redirectUri, clientName });
    const { verifier, challenge } = pkce();
    const state = randomBytes(16).toString('base64url');
    const authorize = authorizationUrl(server, { clientId: client.client_id, redirectUri: listener.redirectUri, challenge, state, resource: resource.resource });
    const info = await session.call(`/api/oauth/authorize-info?${authorize.searchParams}`);
    if (info.status !== 200) throw new RelayClientError(`Consent info failed: ${info.json?.error?.message || info.status}.`, { status: info.status });
    const consent = await session.call('/api/oauth/consent', { method: 'POST', body: { clientId: client.client_id, redirectUri: listener.redirectUri, codeChallenge: challenge, codeChallengeMethod: 'S256', state,
      resource: resource.resource, scope: 'buy', mandateId, ...(replaceConnection ? { replaceConnection: true } : {}) } });
    if (consent.status !== 200) throw new RelayClientError(`Consent failed: ${consent.json?.error?.code || consent.status}.`, { status: consent.status, code: consent.json?.error?.code });
    // Follow the redirect to our own listener, as the browser would.
    await request(consent.json.redirectTo);
    const redirected = await listener.received;
    const code = codeFromRedirect(redirected, { state, issuer: server.issuer });
    const tokens = await exchangeCode(server, { code, verifier, redirectUri: listener.redirectUri, clientId: client.client_id, resource: resource.resource });
    return { clientId: client.client_id, tokens, server, resource };
  } finally {
    listener.close();
  }
}

module.exports = {
  PROTOCOL_VERSION, RelayClientError, request, pkce, resourceMetadataUrl, discover, register, authorizationUrl, codeFromRedirect,
  exchangeCode, refreshTokens, loopbackListener, createMcpClient, createSession, connectWithSession,
};
