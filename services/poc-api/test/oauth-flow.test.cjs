'use strict';
// WS4: OAuth 2.1 over HTTP on a real local server (build contract §4.2, §4.3).
// Discovery → dynamic registration → consent through the cookie route → PKCE
// token exchange → a bearer call on /v1/buyer. Ports 4263–4264 (WS4).
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { randomUUID, randomBytes, createHash } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { openDatabase } = require('../src/database.cjs');
const { createUnifiedLocalStore } = require('../src/unified-store.cjs');
const { createApp } = require('../src/app.cjs');

const CALLBACK = 'http://127.0.0.1:43999/callback';

async function serve(t, port) {
  const authDb = openDatabase(':memory:'), applicationDb = new DatabaseSync(':memory:');
  const store = await createUnifiedLocalStore({ authDb, applicationDb, localExecution: true });
  const origin = `http://127.0.0.1:${port}`;
  const server = createApp({ store, origin, logger: { error: () => {} } });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); authDb.close(); applicationDb.close(); }));
  const call = async (path, { method = 'GET', headers = {}, body } = {}) => {
    const response = await fetch(origin + path, { method, headers, body, signal: AbortSignal.timeout(10000) });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: response.status, headers: response.headers, body: json, text };
  };
  async function account(name) {
    const session = await store.register({ name, email: `${name}-${randomUUID()}@example.test`, password: `Local QA ${randomUUID()}`, workspace: 'buyer' }, '127.0.0.1');
    const actor = await store.principal(session);
    const personal = actor.memberships.find(item => item.role === 'owner' && !item.company).id;
    return { session, actor, personal };
  }
  const cookie = (who, path, body, method = body ? 'POST' : 'GET', key = randomUUID()) => call(path, { method,
    headers: { Origin: origin, Cookie: `relay_local_session_${port}=${who.session}`, ...(body ? { 'Content-Type': 'application/json', 'X-CSRF-Token': who.actor.csrf, 'Idempotency-Key': key } : {}) },
    body: body ? JSON.stringify(body) : undefined });
  async function mandate(who, fields = {}) {
    const id = randomUUID(), time = Date.now();
    await store.repository.transaction('fixture', repo => repo.save('mandate', { id, ownerId: who.actor.user.id, tenantId: who.personal, status: 'active', version: 1, name: 'Research help',
      totalMinor: 10000, perHireCapMinor: 2500, categories: ['data-research'], expiresAt: time + 86400000, acceptBy: 'ai', revisionsWithoutAsking: true, connectionId: null, createdAt: time, updatedAt: time, ...fields }));
    return id;
  }
  const form = (path, fields, headers = {}) => call(path, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams(fields).toString() });
  const register = (body, headers = {}) => call('/oauth/register', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { store, origin, call, account, cookie, mandate, form, register };
}
const pkce = () => {
  const verifier = randomBytes(48).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};

test('discovery → registration → consent → PKCE token → a bearer call', async t => {
  const s = await serve(t, 4263);
  // Discovery metadata is built from the configured origin, not request headers.
  const spoof = { 'X-Forwarded-Host': 'evil.example', 'X-Forwarded-Proto': 'https', Forwarded: 'host=evil.example' };
  for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
    const resource = await s.call(path, { headers: spoof });
    assert.equal(resource.status, 200, path);
    assert.deepEqual({ resource: resource.body.resource, servers: resource.body.authorization_servers, scopes: resource.body.scopes_supported, methods: resource.body.bearer_methods_supported },
      { resource: `${s.origin}/mcp`, servers: [s.origin], scopes: ['buy'], methods: ['header'] });
  }
  const metadata = (await s.call('/.well-known/oauth-authorization-server', { headers: spoof })).body;
  assert.deepEqual(metadata, {
    issuer: s.origin, authorization_endpoint: `${s.origin}/oauth/authorize`, token_endpoint: `${s.origin}/oauth/token`, registration_endpoint: `${s.origin}/oauth/register`,
    response_types_supported: ['code'], response_modes_supported: ['query'], grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'], scopes_supported: ['buy'], authorization_response_iss_parameter_supported: true });
  assert.ok(!JSON.stringify(metadata).includes('evil.example'));

  // Dynamic registration: whatever auth method is asked for, the client is public.
  const registered = await s.register({ client_name: 'Claude Code', redirect_uris: [CALLBACK], token_endpoint_auth_method: 'client_secret_post', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] });
  assert.equal(registered.status, 201);
  assert.equal(registered.body.token_endpoint_auth_method, 'none');
  assert.equal(registered.body.client_secret, undefined);
  const clientId = registered.body.client_id;

  // The consent page's API, signed in with the principal's cookie.
  const principal = await s.account('principal');
  const mandateId = await s.mandate(principal);
  const { verifier, challenge } = pkce();
  const query = new URLSearchParams({ client_id: clientId, redirect_uri: CALLBACK, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', state: 'st-1', resource: `${s.origin}/mcp`, scope: 'buy' });
  const info = await s.cookie(principal, `/api/oauth/authorize-info?${query}`);
  assert.equal(info.status, 200);
  assert.deepEqual(info.body.client, { id: clientId, name: 'Claude Code', redirectHost: '127.0.0.1:43999' });
  assert.deepEqual(info.body.mandates.map(item => [item.id, item.inUse]), [[mandateId, false]]);
  assert.equal((await s.call(`/api/oauth/authorize-info?${query}`)).status, 401, 'needs the principal’s session');
  const wrongResource = new URLSearchParams({ client_id: clientId, redirect_uri: CALLBACK, code_challenge: challenge, resource: 'https://evil.example/mcp' });
  assert.equal((await s.cookie(principal, `/api/oauth/authorize-info?${wrongResource}`)).body.error.code, 'invalid_target');

  const consent = await s.cookie(principal, '/api/oauth/consent', { clientId, redirectUri: CALLBACK, codeChallenge: challenge, codeChallengeMethod: 'S256', state: 'st-1', resource: `${s.origin}/mcp`, scope: 'buy', mandateId });
  assert.equal(consent.status, 200);
  const redirect = new URL(consent.body.redirectTo);
  assert.equal(redirect.origin + redirect.pathname, CALLBACK);
  assert.equal(redirect.searchParams.get('state'), 'st-1');
  assert.equal(redirect.searchParams.get('iss'), s.origin, 'RFC 9207 issuer in the response');
  const code = redirect.searchParams.get('code');

  // The token endpoint: form-encoded, no Origin, PKCE verified.
  assert.equal((await s.call('/oauth/token', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).body.error, 'invalid_request');
  const exchange = { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: CALLBACK, client_id: clientId, resource: `${s.origin}/mcp` };
  assert.equal((await s.form('/oauth/token', exchange, { Origin: s.origin })).status, 403, 'browsers cannot redeem codes');
  assert.equal((await s.form('/oauth/token', { ...exchange, resource: 'https://evil.example/mcp' })).body.error, 'invalid_target');
  const wrongVerifier = await s.form('/oauth/token', { ...exchange, code_verifier: pkce().verifier });
  assert.deepEqual([wrongVerifier.status, wrongVerifier.body.error], [400, 'invalid_grant']);
  const tokens = await s.form('/oauth/token', exchange);
  assert.equal(tokens.status, 200);
  assert.equal(tokens.headers.get('cache-control'), 'no-store');
  assert.deepEqual(Object.keys(tokens.body).sort(), ['access_token', 'expires_in', 'refresh_token', 'scope', 'token_type']);

  // The token works on the buyer API (a read-only route on the real store).
  const search = await s.call('/v1/buyer/agents', { headers: { Authorization: `Bearer ${tokens.body.access_token}` } });
  assert.equal(search.status, 200);
  assert.deepEqual(search.body.agents, []);
  assert.equal(typeof search.body.summary, 'string');

  // Replaying the code fails and revokes the connection it created.
  const replay = await s.form('/oauth/token', exchange);
  assert.deepEqual([replay.status, replay.body.error], [400, 'invalid_grant']);
  const after = await s.call('/v1/buyer/agents', { headers: { Authorization: `Bearer ${tokens.body.access_token}` } });
  assert.equal(after.status, 401);
  assert.equal(after.body.error.code, 'CONNECTION_REVOKED');
  assert.equal(after.headers.get('www-authenticate'), `Bearer resource_metadata="${s.origin}/.well-known/oauth-protected-resource"`);
});

test('registration, refresh rotation, family revocation, replace and disconnect over HTTP', async t => {
  const s = await serve(t, 4264);
  // Registration is refused from browsers and for redirect URIs outside the allowlist.
  assert.equal((await s.register({ redirect_uris: [CALLBACK] }, { Origin: s.origin })).status, 403);
  const evil = await s.register({ redirect_uris: ['https://evil.example/callback'] });
  assert.deepEqual([evil.status, evil.body.error], [400, 'invalid_redirect_uri']);
  const notJson = await s.call('/oauth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{' });
  assert.deepEqual([notJson.status, notJson.body.error], [400, 'invalid_client_metadata']);
  // Loopback rehearsals are not capped at 10 an hour in local mode.
  for (let index = 0; index < 12; index++) assert.equal((await s.register({ redirect_uris: [CALLBACK] })).status, 201);

  const principal = await s.account('principal');
  const mandateId = await s.mandate(principal);
  async function connect({ replaceConnection } = {}) {
    const clientId = (await s.register({ client_name: 'Claude Code', redirect_uris: [CALLBACK] })).body.client_id;
    const { verifier, challenge } = pkce();
    const consent = await s.cookie(principal, '/api/oauth/consent', { clientId, redirectUri: CALLBACK, codeChallenge: challenge, codeChallengeMethod: 'S256', state: 's', mandateId, ...(replaceConnection ? { replaceConnection } : {}) });
    if (consent.status !== 200) return { consent };
    const code = new URL(consent.body.redirectTo).searchParams.get('code');
    const tokens = (await s.form('/oauth/token', { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: CALLBACK, client_id: clientId })).body;
    return { clientId, tokens, consent };
  }
  const bearer = token => s.call('/v1/buyer/agents', { headers: { Authorization: `Bearer ${token}` } });
  const first = await connect();
  assert.equal((await bearer(first.tokens.access_token)).status, 200);

  // Rotation: the new pair works; reusing the old refresh token revokes the family.
  const rotated = (await s.form('/oauth/token', { grant_type: 'refresh_token', refresh_token: first.tokens.refresh_token, client_id: first.clientId })).body;
  assert.equal((await bearer(rotated.access_token)).status, 200);
  const reuse = await s.form('/oauth/token', { grant_type: 'refresh_token', refresh_token: first.tokens.refresh_token, client_id: first.clientId });
  assert.deepEqual([reuse.status, reuse.body.error], [400, 'invalid_grant']);
  for (const token of [first.tokens.access_token, rotated.access_token]) assert.equal((await bearer(token)).status, 401);
  assert.equal((await s.form('/oauth/token', { grant_type: 'refresh_token', refresh_token: rotated.refresh_token, client_id: first.clientId })).body.error, 'invalid_grant');

  // The connection itself is still on the mandate, so a new client must replace it.
  const blocked = await connect();
  assert.deepEqual([blocked.consent.status, blocked.consent.body.error.code], [409, 'MANDATE_IN_USE']);
  const second = await connect({ replaceConnection: true });
  assert.equal((await bearer(second.tokens.access_token)).status, 200);

  // Disconnect from Relay: the token stops working at once.
  const connections = (await s.cookie(principal, '/api/agent-connections')).body.connections;
  const active = connections.find(item => item.status === 'active');
  assert.equal(connections.length, 2);
  const revoked = await s.cookie(principal, `/api/agent-connections/${active.id}/revoke`, { expectedVersion: active.version });
  assert.equal(revoked.body.status, 'revoked');
  const gone = await bearer(second.tokens.access_token);
  assert.deepEqual([gone.status, gone.body.error.code], [401, 'CONNECTION_REVOKED']);

  // Deny: the client gets access_denied with its state and Relay's issuer.
  const clientId = (await s.register({ redirect_uris: [CALLBACK] })).body.client_id;
  const deny = await s.cookie(principal, '/api/oauth/deny', { clientId, redirectUri: CALLBACK, codeChallenge: pkce().challenge, codeChallengeMethod: 'S256', state: 'no' });
  const url = new URL(deny.body.redirectTo);
  assert.deepEqual([url.searchParams.get('error'), url.searchParams.get('state'), url.searchParams.get('iss')], ['access_denied', 'no', s.origin]);
  // The consent page itself loads under a cross-site top-level navigation (WS0 mount).
  const status = await new Promise((resolve, reject) => {
    const request = http.get({ host: '127.0.0.1', port: 4264, path: `/oauth/authorize?client_id=${clientId}`, headers: { Host: '127.0.0.1:4264', 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' }, timeout: 10000 }, response => { response.resume(); resolve(response.statusCode); });
    request.on('error', reject);
  });
  assert.equal(status, 200);
});
