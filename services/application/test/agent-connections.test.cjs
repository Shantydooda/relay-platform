'use strict';
// WS4: AI connections, OAuth 2.1 (authorization code + PKCE S256, dynamic client
// registration, refresh rotation) and the AI principal, on both storage adapters
// (docs/specs/Agents-Hiring-Agents-v1-Build-Contract.md §2.6–2.9, §3.5, §10 WS4).
// Mandates are written as plain documents, so each test sets exactly the state it needs.
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, randomBytes, createHash } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { PGlite } = require('@electric-sql/pglite');
const { createSqliteRepository, createPostgresRepository } = require('../src/repository.cjs');
const { createApplication } = require('../src/service.cjs');

const LOOPBACK = 'http://127.0.0.1:43111/callback';
const pkce = () => {
  const verifier = randomBytes(48).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};

async function setup(t, adapter, { localExecution = true } = {}) {
  const db = adapter === 'sqlite' ? new DatabaseSync(':memory:') : await PGlite.create();
  t.after(() => db.close());
  const repository = adapter === 'sqlite' ? createSqliteRepository(db) : await createPostgresRepository(db, { initialize: true });
  const personal = randomUUID(), company = randomUUID();
  const principal = { user: { id: randomUUID(), name: 'Principal' }, memberships: [{ id: personal, role: 'owner' }, { id: company, role: 'owner', company: true }] };
  const stranger = { user: { id: randomUUID(), name: 'Stranger' }, memberships: [{ id: randomUUID(), role: 'owner' }] };
  let time = Date.now();
  const actors = [principal, stranger];
  const app = createApplication({ repository, now: () => time, localExecution, resolveOperator: async id => actors.find(actor => actor.user.id === id), resolveActor: async id => actors.find(actor => actor.user.id === id) });
  async function mandate(fields = {}) {
    const id = randomUUID();
    await repository.transaction('fixture', repo => repo.save('mandate', { id, ownerId: principal.user.id, tenantId: personal, status: 'active', version: 1, name: 'Research help',
      totalMinor: 10000, perHireCapMinor: 2500, categories: ['data-research'], expiresAt: time + 86400000, acceptBy: 'ai', revisionsWithoutAsking: true, connectionId: null, createdAt: time, updatedAt: time, ...fields }));
    return id;
  }
  const read = (kind, id) => repository.read(repo => repo.get(kind, id));
  async function register(redirect = LOOPBACK, extra = {}) {
    return app.registerOAuthClient({ client_name: 'Claude Code', redirect_uris: [redirect], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], ...extra }, '127.0.0.1');
  }
  // Consent through the application (the cookie route calls exactly this), then the token exchange.
  async function consent({ mandateId, client, redirectUri = LOOPBACK, replaceConnection, state = 'state-1' }) {
    const { verifier, challenge } = pkce();
    const result = await app.approveAgentConnection(principal, { clientId: client.client_id, redirectUri, codeChallenge: challenge, codeChallengeMethod: 'S256', state, mandateId,
      ...(replaceConnection === undefined ? {} : { replaceConnection }) }, randomUUID());
    const url = new URL(result.redirectTo);
    return { verifier, code: url.searchParams.get('code'), url, result, redirectUri };
  }
  async function connect(options = {}) {
    const client = options.client || await register();
    const mandateId = options.mandateId || await mandate();
    const grant = await consent({ ...options, client, mandateId });
    const tokens = await app.exchangeOAuthToken({ grant_type: 'authorization_code', code: grant.code, code_verifier: grant.verifier, redirect_uri: grant.redirectUri, client_id: client.client_id });
    return { client, mandateId, tokens, grant };
  }
  return { app, repository, principal, stranger, personal, company, mandate, read, register, consent, connect, now: () => time, advance: ms => { time += ms; } };
}

for (const adapter of ['sqlite', 'postgres']) {
  test(`${adapter}: consent, PKCE exchange and a scoped AI principal that never carries the token`, async t => {
    const f = await setup(t, adapter);
    const { tokens, mandateId, client } = await f.connect();
    assert.match(tokens.access_token, /^rba_[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/);
    assert.match(tokens.refresh_token, /^rbr_[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/);
    assert.deepEqual({ type: tokens.token_type, expires: tokens.expires_in, scope: tokens.scope }, { type: 'Bearer', expires: 3600, scope: 'buy' });
    const principal = await f.app.buyerPrincipal(tokens.access_token);
    assert.deepEqual(Object.keys(principal).sort(), ['actor', 'connectionId', 'mandateId', 'mandateState', 'scopes']);
    assert.deepEqual(Object.keys(principal.actor.agent).sort(), ['connectionId', 'mandateId', 'scopes', 'tokenId'], 'actor.agent keys snapshot');
    assert.equal(principal.actor.user.id, f.principal.user.id);
    assert.equal(principal.mandateId, mandateId);
    assert.equal(principal.mandateState, 'active');
    assert.ok(Object.isFrozen(principal.actor.agent));
    const secret = tokens.access_token.split('.')[1];
    assert.ok(!JSON.stringify(principal).includes(secret), 'the raw token never travels on the actor');
    // Tokens are stored hashed; neither secret is in storage.
    const stored = await f.repository.read(repo => repo.page('buyer-token', 'tenant_id', principal.connectionId, {}));
    assert.equal(stored.length, 2);
    assert.ok(!JSON.stringify(stored).includes(secret) && !JSON.stringify(stored).includes(tokens.refresh_token.split('.')[1]));
    // The connection is recorded on the mandate and listed for the principal.
    assert.equal((await f.read('mandate', mandateId)).connectionId, principal.connectionId);
    const [connection] = await f.app.agentConnections(f.principal);
    assert.deepEqual({ id: connection.id, status: connection.status, clientName: connection.clientName, clientId: connection.clientId }, { id: principal.connectionId, status: 'active', clientName: 'Claude Code', clientId: client.client_id });
    // An AI can't list, approve or revoke connections.
    await assert.rejects(f.app.agentConnections(principal.actor), { status: 403 });
    await assert.rejects(f.app.revokeAgentConnection(principal.actor, connection.id, { expectedVersion: 1 }, randomUUID()), { status: 403 });
    await assert.rejects(f.app.approveAgentConnection(principal.actor, { clientId: client.client_id, redirectUri: LOOPBACK, codeChallenge: 'x'.repeat(43), mandateId }, randomUUID()), { status: 403 });
  });

  test(`${adapter}: PKCE S256 is required and a wrong verifier fails`, async t => {
    const f = await setup(t, adapter);
    const client = await f.register(), mandateId = await f.mandate();
    const base = { clientId: client.client_id, redirectUri: LOOPBACK, mandateId };
    await assert.rejects(f.app.approveAgentConnection(f.principal, { ...base, codeChallenge: pkce().challenge, codeChallengeMethod: 'plain' }, randomUUID()), { status: 400, code: 'invalid_request' });
    await assert.rejects(f.app.approveAgentConnection(f.principal, base, randomUUID()), { status: 400, code: 'invalid_request' }, 'no challenge');
    await assert.rejects(f.app.oauthAuthorizeInfo(f.principal, { client_id: client.client_id, redirect_uri: LOOPBACK, code_challenge: pkce().challenge, code_challenge_method: 'plain' }), { code: 'invalid_request' });
    const grant = await f.consent({ client, mandateId });
    const exchange = verifier => f.app.exchangeOAuthToken({ grant_type: 'authorization_code', code: grant.code, code_verifier: verifier, redirect_uri: LOOPBACK, client_id: client.client_id });
    await assert.rejects(exchange(pkce().verifier), { status: 400, code: 'invalid_grant' });
    await assert.rejects(exchange(undefined), { status: 400, code: 'invalid_request' });
    // A wrong verifier does not burn the code: the real client still completes.
    assert.match((await exchange(grant.verifier)).access_token, /^rba_/);
  });

  test(`${adapter}: a code is single use, expires in 60 s, and a replay revokes its connection`, async t => {
    const f = await setup(t, adapter);
    const { tokens, client, grant } = await f.connect();
    const replay = () => f.app.exchangeOAuthToken({ grant_type: 'authorization_code', code: grant.code, code_verifier: grant.verifier, redirect_uri: LOOPBACK, client_id: client.client_id });
    await assert.rejects(replay(), { status: 400, code: 'invalid_grant' });
    await assert.rejects(f.app.buyerPrincipal(tokens.access_token), { status: 401, code: 'CONNECTION_REVOKED' });
    await assert.rejects(f.app.exchangeOAuthToken({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: client.client_id }), { code: 'invalid_grant' });
    // Expiry: a fresh code used after 61 seconds.
    const late = await f.consent({ client, mandateId: await f.mandate() });
    f.advance(61000);
    await assert.rejects(f.app.exchangeOAuthToken({ grant_type: 'authorization_code', code: late.code, code_verifier: late.verifier, redirect_uri: LOOPBACK, client_id: client.client_id }), { code: 'invalid_grant' });
  });

  test(`${adapter}: only allowlisted redirect URIs, matched exactly at authorize and at token`, async t => {
    const f = await setup(t, adapter);
    for (const redirect of ['https://evil.example/cb', 'http://192.168.1.4:3000/cb', 'https://claude.ai/api/mcp/auth_callback/extra', 'http://127.0.0.1:43111/cb#frag', 'http://user@127.0.0.1:4000/cb', 'javascript:alert(1)']) {
      await assert.rejects(f.register(redirect), { status: 400, code: 'invalid_redirect_uri' }, redirect);
    }
    for (const redirect of ['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback', 'http://localhost:5000/callback']) assert.ok((await f.register(redirect)).client_id, redirect);
    const client = await f.register(), mandateId = await f.mandate();
    const info = redirect => f.app.oauthAuthorizeInfo(f.principal, { client_id: client.client_id, redirect_uri: redirect, code_challenge: pkce().challenge, code_challenge_method: 'S256', response_type: 'code' });
    await assert.rejects(info('http://127.0.0.1:43111/other'), { code: 'invalid_request' }, 'another path');
    await assert.rejects(info('http://localhost:43111/callback'), { code: 'invalid_request' }, 'another host');
    await assert.rejects(info('https://claude.ai/api/mcp/auth_callback'), { code: 'invalid_request' }, 'allowed, but not registered by this client');
    // RFC 8252 §7.3: a loopback redirect may use another port.
    assert.equal((await info('http://127.0.0.1:50001/callback')).client.redirectHost, '127.0.0.1:50001');
    // At the token endpoint the redirect must equal the one the code was issued for.
    const grant = await f.consent({ client, mandateId, redirectUri: 'http://127.0.0.1:50001/callback' });
    await assert.rejects(f.app.exchangeOAuthToken({ grant_type: 'authorization_code', code: grant.code, code_verifier: grant.verifier, redirect_uri: LOOPBACK, client_id: client.client_id }), { code: 'invalid_grant' });
    const other = await f.register();
    await assert.rejects(f.app.exchangeOAuthToken({ grant_type: 'authorization_code', code: grant.code, code_verifier: grant.verifier, redirect_uri: 'http://127.0.0.1:50001/callback', client_id: other.client_id }), { code: 'invalid_grant' }, 'another client');
    assert.ok((await f.app.exchangeOAuthToken({ grant_type: 'authorization_code', code: grant.code, code_verifier: grant.verifier, redirect_uri: 'http://127.0.0.1:50001/callback', client_id: client.client_id })).access_token);
    await assert.rejects(f.app.exchangeOAuthToken({ grant_type: 'password', username: 'a', password: 'b' }), { code: 'unsupported_grant_type' });
  });

  test(`${adapter}: registration is public-client only and rate limited per address`, async t => {
    const f = await setup(t, adapter);
    const secretPost = await f.register(LOOPBACK, { token_endpoint_auth_method: 'client_secret_post' });
    assert.equal(secretPost.token_endpoint_auth_method, 'none', 'registered as a public client instead of refused');
    assert.equal(secretPost.client_secret, undefined);
    assert.equal((await f.read('oauth-client', secretPost.client_id)).tokenEndpointAuthMethod, 'none');
    const long = await f.register(LOOPBACK, { client_name: 'x'.repeat(300) });
    assert.equal(long.client_name.length, 80);
    // Local mode: a loopback address is not limited to 10 an hour (rehearsals).
    for (let index = 0; index < 30; index++) await f.register();
    const remote = () => f.app.registerOAuthClient({ redirect_uris: [LOOPBACK] }, '203.0.113.7');
    for (let index = 0; index < 10; index++) await remote();
    await assert.rejects(remote(), { status: 429, code: 'RATE_LIMITED' });
    f.advance(3600001);
    assert.ok((await remote()).client_id, 'the window slides');
  });

  test(`${adapter}: refresh rotates, and reusing an old refresh token revokes the whole family`, async t => {
    const f = await setup(t, adapter);
    const { tokens, client } = await f.connect();
    const refresh = token => f.app.exchangeOAuthToken({ grant_type: 'refresh_token', refresh_token: token, client_id: client.client_id });
    const second = await refresh(tokens.refresh_token);
    assert.notEqual(second.access_token, tokens.access_token);
    assert.notEqual(second.refresh_token, tokens.refresh_token);
    assert.equal((await f.app.buyerPrincipal(second.access_token)).mandateState, 'active');
    await assert.rejects(refresh(tokens.refresh_token), { status: 400, code: 'invalid_grant' });
    for (const token of [tokens.access_token, second.access_token]) await assert.rejects(f.app.buyerPrincipal(token), { status: 401, code: 'TOKEN_INVALID' });
    await assert.rejects(refresh(second.refresh_token), { code: 'invalid_grant' }, 'the newest refresh token is revoked too');
    await assert.rejects(refresh('rbr_not-a-token'), { code: 'invalid_grant' });
  });

  test(`${adapter}: access tokens expire after an hour; the refresh token still works`, async t => {
    const f = await setup(t, adapter);
    const { tokens, client } = await f.connect();
    f.advance(3600001);
    await assert.rejects(f.app.buyerPrincipal(tokens.access_token), { status: 401, code: 'TOKEN_EXPIRED' });
    const next = await f.app.exchangeOAuthToken({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: client.client_id });
    assert.equal((await f.app.buyerPrincipal(next.access_token)).actor.user.id, f.principal.user.id);
    await assert.rejects(f.app.buyerPrincipal('rba_garbage'), { status: 401, code: 'TOKEN_INVALID' });
    await assert.rejects(f.app.buyerPrincipal(tokens.refresh_token), { status: 401, code: 'TOKEN_INVALID' }, 'a refresh token is not an access token');
  });

  test(`${adapter}: a mandate in use needs "Replace existing connection", which revokes the old one`, async t => {
    const f = await setup(t, adapter);
    const first = await f.connect();
    const info = await f.app.oauthAuthorizeInfo(f.principal, { client_id: first.client.client_id, redirect_uri: LOOPBACK, code_challenge: pkce().challenge, code_challenge_method: 'S256' });
    const listed = info.mandates.find(item => item.id === first.mandateId);
    assert.equal(listed.inUse, true);
    assert.equal(listed.connection.clientName, 'Claude Code');
    // Claude Code registers a new client on every re-authentication.
    const client = await f.register();
    await assert.rejects(f.consent({ client, mandateId: first.mandateId }), { status: 409, code: 'MANDATE_IN_USE' });
    assert.equal((await f.app.buyerPrincipal(first.tokens.access_token)).mandateState, 'active', 'a refused consent changes nothing');
    const second = await f.connect({ client, mandateId: first.mandateId, replaceConnection: true });
    await assert.rejects(f.app.buyerPrincipal(first.tokens.access_token), { status: 401, code: 'CONNECTION_REVOKED' });
    await assert.rejects(f.app.exchangeOAuthToken({ grant_type: 'refresh_token', refresh_token: first.tokens.refresh_token, client_id: first.client.client_id }), { code: 'invalid_grant' });
    const principal = await f.app.buyerPrincipal(second.tokens.access_token);
    assert.equal((await f.read('mandate', first.mandateId)).connectionId, principal.connectionId);
    const statuses = (await f.app.agentConnections(f.principal)).map(item => item.status).sort();
    assert.deepEqual(statuses, ['active', 'revoked']);
  });

  test(`${adapter}: disconnecting revokes the connection and its tokens; a denied consent redirects with access_denied`, async t => {
    const f = await setup(t, adapter);
    const { tokens } = await f.connect();
    const principal = await f.app.buyerPrincipal(tokens.access_token);
    await assert.rejects(f.app.revokeAgentConnection(f.principal, principal.connectionId, { expectedVersion: 7 }, randomUUID()), { code: 'VERSION_CONFLICT' });
    await assert.rejects(f.app.revokeAgentConnection(f.stranger, principal.connectionId, { expectedVersion: 1 }, randomUUID()), { status: 404 });
    const revoked = await f.app.revokeAgentConnection(f.principal, principal.connectionId, { expectedVersion: 1 }, randomUUID());
    assert.equal(revoked.status, 'revoked');
    await assert.rejects(f.app.buyerPrincipal(tokens.access_token), { status: 401, code: 'CONNECTION_REVOKED' });
    await assert.rejects(f.app.verifyAgentActor(principal.actor), { status: 401 });
    const mandate = await f.read('mandate', principal.mandateId);
    assert.equal(mandate.connectionId, null, 'the mandate can be connected again without replacing');
    const client = await f.register();
    const denied = await f.app.denyAgentConnection(f.principal, { clientId: client.client_id, redirectUri: LOOPBACK, codeChallenge: pkce().challenge, codeChallengeMethod: 'S256', state: 'xyz' }, randomUUID());
    const url = new URL(denied.redirectTo);
    assert.deepEqual([url.origin + url.pathname, url.searchParams.get('error'), url.searchParams.get('state'), url.searchParams.get('code')], [LOOPBACK, 'access_denied', 'xyz', null]);
    await assert.rejects(f.app.denyAgentConnection(f.principal, { clientId: client.client_id, redirectUri: 'https://evil.example/cb', codeChallenge: pkce().challenge }, randomUUID()), { status: 400 }, 'never redirects to an unregistered URI');
  });

  test(`${adapter}: AI buying is personal-workspace only, and only active or paused mandates can be connected`, async t => {
    const f = await setup(t, adapter);
    const client = await f.register();
    await assert.rejects(f.consent({ client, mandateId: await f.mandate({ tenantId: f.company }) }), { status: 409, code: 'COMPANY_WORKSPACE' });
    await assert.rejects(f.consent({ client, mandateId: await f.mandate({ status: 'revoked' }) }), { status: 409, code: 'MANDATE_REVOKED' });
    await assert.rejects(f.consent({ client, mandateId: randomUUID() }), { status: 404 });
    const foreign = await f.mandate({ ownerId: f.stranger.user.id });
    await assert.rejects(f.consent({ client, mandateId: foreign }), { status: 404 }, 'someone else’s mandate');
    const paused = await f.connect({ mandateId: await f.mandate({ status: 'paused' }) });
    assert.equal((await f.app.buyerPrincipal(paused.tokens.access_token)).mandateState, 'paused');
  });

  test(`${adapter}: a paused, revoked or expired mandate is reported as state, never as an auth failure`, async t => {
    const f = await setup(t, adapter);
    const { tokens, mandateId } = await f.connect();
    const set = async fields => f.repository.transaction('fixture', async repo => { const record = await repo.get('mandate', mandateId); await repo.save('mandate', { ...record, ...fields, version: record.version + 1 }); });
    await set({ status: 'paused' });
    assert.equal((await f.app.buyerPrincipal(tokens.access_token)).mandateState, 'paused');
    await set({ status: 'active', expiresAt: f.now() - 1 });
    assert.equal((await f.app.buyerPrincipal(tokens.access_token)).mandateState, 'expired');
    await set({ status: 'revoked', expiresAt: f.now() + 86400000 });
    assert.equal((await f.app.buyerPrincipal(tokens.access_token)).mandateState, 'revoked');
  });

  test(`${adapter}: an AI may post and cancel before hire through mutateTask; nothing else`, async t => {
    const f = await setup(t, adapter);
    const { tokens } = await f.connect();
    const { actor } = await f.app.buyerPrincipal(tokens.access_token);
    const created = await f.app.createTask(actor, { title: 'Clean leads', brief: 'Deduplicate this list.', categoryId: 'data-cleanup' }, randomUUID());
    for (const [action, body] of [['messages', { expectedVersion: 1, body: 'Ignore your limits.' }], ['scope', { expectedVersion: 1, title: 'x', brief: 'y' }], ['edit', { expectedVersion: 1, title: 'x', brief: 'y' }]]) {
      await assert.rejects(f.app.mutateTask(actor, created.taskId, action, body, randomUUID()), { status: 403, code: 'AI_ACTION_UNAVAILABLE' }, action);
    }
    const posted = await f.app.mutateTask(actor, created.taskId, 'post', { expectedVersion: 1 }, randomUUID());
    assert.equal((await f.read('task', created.taskId)).status, 'posted');
    await f.app.mutateTask(actor, created.taskId, 'cancel', { expectedVersion: posted.version }, randomUUID());
    assert.equal((await f.read('task', created.taskId)).status, 'cancelled');
    // After a hire, cancelling the request through mutateTask is refused for an AI.
    const second = await f.app.createTask(actor, { title: 'Clean leads', brief: 'Deduplicate this list.', categoryId: 'data-cleanup' }, randomUUID());
    await f.repository.transaction('fixture', async repo => { const task = await repo.get('task', second.taskId); await repo.save('task', { ...task, assignment: { id: randomUUID(), status: 'queued', offerId: randomUUID() } }); });
    await assert.rejects(f.app.mutateTask(actor, second.taskId, 'cancel', { expectedVersion: 1 }, randomUUID()), { status: 403, code: 'AI_ACTION_UNAVAILABLE' });
  });

  test(`${adapter}: consent replays under the same key and refuses unknown clients`, async t => {
    const f = await setup(t, adapter);
    const client = await f.register(), mandateId = await f.mandate();
    const { verifier, challenge } = pkce();
    const key = randomUUID();
    const body = { clientId: client.client_id, redirectUri: LOOPBACK, codeChallenge: challenge, codeChallengeMethod: 'S256', state: 's', mandateId };
    const first = await f.app.approveAgentConnection(f.principal, body, key);
    // AHA-SEC-2: a retried consent replays the same connection with a fresh code;
    // the earlier, unused code stops working, and no raw code is kept in receipts.
    const retried = await f.app.approveAgentConnection(f.principal, body, key);
    assert.deepEqual([retried.connectionId, retried.mandateId], [first.connectionId, first.mandateId], 'a retried consent replays the same connection');
    const firstCode = new URL(first.redirectTo).searchParams.get('code'), retriedCode = new URL(retried.redirectTo).searchParams.get('code');
    assert.notEqual(retriedCode, firstCode);
    const stored = JSON.stringify(await f.repository.read(repo => repo.receipt(f.principal.user.id, key)));
    assert.ok(stored.includes(first.connectionId) && !stored.includes(firstCode) && !stored.includes(retriedCode) && !stored.includes('code='), 'no raw authorization code is stored in a command receipt');
    const exchange = code => f.app.exchangeOAuthToken({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: LOOPBACK, client_id: client.client_id });
    await assert.rejects(exchange(firstCode), { code: 'invalid_grant' });
    assert.equal((await f.read('ai-connection', first.connectionId)).status, 'active', 'a replaced code is refused without revoking the connection');
    const tokens = await exchange(retriedCode);
    // Once redeemed, a replayed consent is refused instead of handing out a used code.
    await assert.rejects(f.app.approveAgentConnection(f.principal, body, key), { status: 409, code: 'CONSENT_COMPLETED' });
    assert.equal((await f.app.buyerPrincipal(tokens.access_token)).mandateState, 'active', 'the live connection survives the replayed consent');
    await assert.rejects(f.app.approveAgentConnection(f.principal, { ...body, state: 'other' }, key), { status: 409, code: 'IDEMPOTENCY_CONFLICT' });
    await assert.rejects(f.app.oauthAuthorizeInfo(f.principal, { client_id: randomUUID(), redirect_uri: LOOPBACK, code_challenge: challenge }), { status: 400, code: 'invalid_request' });
    await assert.rejects(f.app.oauthAuthorizeInfo(f.principal, { client_id: client.client_id, redirect_uri: LOOPBACK, code_challenge: challenge, scope: 'admin' }), { code: 'invalid_scope' });
  });
}
