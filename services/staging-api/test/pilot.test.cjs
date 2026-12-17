'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { createSqliteRepository } = require('../../application/src/repository.cjs');
const { loadConfig } = require('../../pilot-api/src/config.cjs');
const { composePilot } = require('../../pilot-api/src/composition.cjs');
const { createApp } = require('../../poc-api/src/app.cjs');
const env = () => ({ RELAY_ENVIRONMENT:'private-pilot', RELAY_APP_ORIGIN:'https://relay-pilot-test.onrender.com',
  SUPABASE_URL:'https://nnxtpkksvurcrajyjqmn.supabase.co', SUPABASE_PUBLISHABLE_KEY:'fixture', SUPABASE_SECRET_KEY:'fixture',
  RELAY_SESSION_KEY:'a'.repeat(64), RELAY_MEMBERSHIP_KEY:'b'.repeat(64), RELAY_PILOT_DATABASE_PASSWORD:'fixture',
  RELAY_DATABASE_CA:'-----BEGIN CERTIFICATE-----\nfixture\n-----END CERTIFICATE-----' });
test('pilot config rejects other environments, missing encryption and all payment credentials', () => {
  assert.equal(loadConfig(env()).storageEnabled, false);
  assert.equal(loadConfig({ ...env(), RELAY_PILOT_STORAGE: 'private-bucket' }).storageEnabled, true);
  assert.throws(() => loadConfig({ ...env(), RELAY_PILOT_STORAGE: 'public' }), /STORAGE_MODE/);
  assert.equal(loadConfig(env()).database.projectRef, 'nnxtpkksvurcrajyjqmn');
  for (const patch of [{RELAY_ENVIRONMENT:'staging'}, {SUPABASE_URL:'https://pjnhmlhaabjqqifjixio.supabase.co'},
    {RELAY_APP_ORIGIN:'https://relay-staging-j2iy.onrender.com'}, {RELAY_DATABASE_CA:''},
    {STRIPE_SECRET_KEY:'sk_live_fixture'}, {STRIPE_SECRET_KEY:'sk_test_fixture'}]) {
    assert.throws(() => loadConfig({...env(), ...patch}));
  }
});
test('managed pilot never permits loopback execution over HTTPS', () => {
  assert.throws(() => createApp({origin:env().RELAY_APP_ORIGIN, mode:'managed-pilot',store:{features:{localExecution:true}}}), /loopback/);
  assert.throws(() => createApp({origin:'http://127.0.0.1:4180',mode:'managed-pilot',store:{}}), /HTTPS/);
});
test('pilot startup consumes trusted changes and drains workers; provider outage blocks startup', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const repository = createSqliteRepository(db);
  const user = randomUUID(), tenant = randomUUID();
  const pool = {query: async sql => sql.includes('from public.relay_membership_changes') ? {rows:[{
    sequence:1, event_id:randomUUID(), user_id:user, revision:1, memberships:[{id:tenant,role:'owner',company:false}]
  }]} : {rows:[{sequence:1,stream_id:'fixture',retained_through:0}]}};
  const query = pool.query;
  pool.query = (sql, args) => sql.includes('from public.relay_membership_changes') && args[0] === 1 ? Promise.resolve({rows:[]}) : query(sql,args);
  const pilot = composePilot({provider:{},repository,pool,sessionKey:randomBytes(32),membershipKey:randomBytes(32),logger:{error(){}}});
  t.after(() => pilot.close());
  await pilot.start();
  assert.equal(pilot.store.features.localExecution, false);
  assert.equal(pilot.store.features.supplierConnections, true);
  assert.equal(pilot.store.features.pilotConnections, true);
  assert.equal(pilot.health().workers.length, 2);
  await assert.rejects(pilot.start(), /ALREADY/);
  await pilot.close();
  assert.ok(pilot.health().workers.every(w => w.status === 'stopped'));
  const failed = composePilot({provider:{},repository,pool:{query:async()=>{throw new Error('offline');}},sessionKey:randomBytes(32),membershipKey:randomBytes(32)});
  await assert.rejects(failed.start(), /offline/);
  assert.equal(failed.health().workers.length,0);
  await failed.close();
});

test('pilot supplier access cannot be mounted on localhost or the older staging launcher', () => {
  const store = { features: { pilotConnections: true, localExecution: false } };
  assert.throws(() => createApp({ origin: 'http://127.0.0.1:4180', store }), /managed HTTPS pilot/);
  assert.throws(() => createApp({ origin: env().RELAY_APP_ORIGIN, mode: 'managed-staging', store }), /managed HTTPS pilot/);
  const server = createApp({ origin: env().RELAY_APP_ORIGIN, mode: 'managed-pilot', store });
  server.close();
});

// ---- Build contract §11: agents hiring agents on the hosted pilot (test money only) ----
const { createHash } = require('node:crypto');
const { pilot: pilotFixture, ORIGIN } = require('./helpers/pilot-fixture.cjs');
const { installHostedFetch } = require('./helpers/hosted-fetch.cjs');
const { createSession, createMcpClient, pkce } = require('../../../packages/buyer-mcp/src/client.cjs');
const CLAUDE_AI = 'https://claude.ai/api/mcp/auth_callback';

const stubPool = user => {
  const tenant = randomUUID();
  const pool = { query: async (sql, args) => sql.includes('from public.relay_membership_changes') ? { rows: args?.[0] === 1 ? [] : [{
    sequence: 1, event_id: randomUUID(), user_id: user, revision: 1, memberships: [{ id: tenant, role: 'owner', company: false }] }] }
    : { rows: [{ sequence: 1, stream_id: 'fixture', retained_through: 0 }] } };
  return pool;
};
async function composed(t, options = {}) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const pilot = composePilot({ provider: {}, repository: createSqliteRepository(db), pool: stubPool(randomUUID()), sessionKey: randomBytes(32), membershipKey: randomBytes(32), logger: { error() {}, info() {} }, ...options });
  t.after(() => pilot.close());
  await pilot.start();
  return pilot;
}

test('pilot composition: test money and AI buyers are off by default and on only behind their switches', async t => {
  const off = await composed(t);
  assert.deepEqual([off.store.features.testBalance, off.store.features.agentBuyers, off.store.features.unpaidExecution], [false, false, false]);
  assert.ok(!off.health().workers.some(worker => worker.name === 'execution-recovery'));
  assert.equal(off.startReferenceSellers(), 0, 'no sellers configured');

  const money = await composed(t, { testBalance: true });
  assert.deepEqual([money.store.features.testBalance, money.store.features.agentBuyers], [true, false]);
  // Test-money hires run through assignments, so their deadlines need the sweeper.
  assert.ok(money.health().workers.some(worker => worker.name === 'execution-recovery'));

  const on = await composed(t, { testBalance: true, agentBuyers: true });
  assert.deepEqual([on.store.features.testBalance, on.store.features.agentBuyers, on.store.features.localExecution, on.store.features.unpaidExecution, on.store.features.pilotConnections],
    [true, true, false, false, true], 'local processes, sandbox payments and general supplier execution stay off');
  assert.equal(on.store.features.fees.charging, false);
  // AI buyers without the test balance can't be composed.
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  assert.throws(() => composePilot({ provider: {}, repository: createSqliteRepository(db), pool: stubPool(randomUUID()), sessionKey: randomBytes(32), membershipKey: randomBytes(32), agentBuyers: true }), /REQUIRES_TEST_BALANCE/);
  assert.throws(() => composePilot({ provider: {}, repository: createSqliteRepository(db), pool: stubPool(randomUUID()), sessionKey: randomBytes(32), membershipKey: randomBytes(32), testBalance: true,
    referenceSellers: { operatorId: randomUUID(), sellers: [] } }), /REFERENCE_SELLERS_REQUIRE_AGENT_BUYERS/);
});

test('the pilot exposes worker health by name and state only', async t => {
  const pilot = await composed(t, { testBalance: true, agentBuyers: true });
  const server = createApp({ origin: ORIGIN, mode: 'managed-pilot', store: pilot.store, getWorkerHealth: pilot.health });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const fetchPilot = installHostedFetch(t, { origin: ORIGIN, port: server.address().port });
  const response = await fetchPilot(`${ORIGIN}/health/workers`);
  const body = await response.json();
  assert.ok([200, 503].includes(response.status));
  assert.deepEqual(Object.keys(body).sort(), ['status', 'workers']);
  assert.ok(body.workers.every(worker => Object.keys(worker).sort().join() === 'name,status'), 'no timings or counts in public');
  assert.ok(body.workers.some(worker => worker.name === 'execution-recovery'));
  assert.equal((await fetchPilot(`${ORIGIN}/health/live`)).status, 200);
});

async function hostedPilot(t, options = {}) {
  const operator = randomUUID();
  const fixture = await pilotFixture(t, { pilotTestBalance: true, pilotAgentBuyers: true, isReferenceOperator: id => id === operator, ...options },
    { trustProxy: true });
  let address = '203.0.113.10';
  return { ...fixture, operator, setAddress: value => { address = value; }, address: () => address };
}

test('hosted AI buying: claude.ai connector OAuth on the HTTPS origin, then MCP behind the proxy', async t => {
  const fixture = await hostedPilot(t);
  const port = fixture.port;
  let address = '203.0.113.10';
  installHostedFetch(t, { origin: ORIGIN, port, clientAddress: () => address });

  // Discovery documents are bound to the configured HTTPS origin, and public.
  const metadata = await fetch(`${ORIGIN}/.well-known/oauth-authorization-server`, { headers: { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'cors' } });
  assert.equal(metadata.status, 200);
  assert.equal(metadata.headers.get('access-control-allow-origin'), '*');
  const server = await metadata.json();
  assert.equal(server.issuer, ORIGIN);
  for (const field of ['authorization_endpoint', 'token_endpoint', 'registration_endpoint']) assert.ok(server[field].startsWith(`${ORIGIN}/`), field);
  assert.deepEqual(server.code_challenge_methods_supported, ['S256']);
  const preflight = await fetch(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`, { method: 'OPTIONS', headers: { Origin: 'https://inspector.example', 'Sec-Fetch-Site': 'cross-site' } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
  const resource = await (await fetch(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`)).json();
  assert.deepEqual([resource.resource, resource.authorization_servers], [`${ORIGIN}/mcp`, [ORIGIN]]);

  // An unauthenticated MCP call names the resource metadata (MCP authorization, RFC 9728).
  const anonymous = await fetch(`${ORIGIN}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) });
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.headers.get('www-authenticate'), `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp", scope="buy"`);
  // CORS on /mcp: never granted to another origin; MCP hosts call server to server.
  const foreign = await fetch(`${ORIGIN}/mcp`, { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } });
  assert.equal(foreign.status, 403);
  assert.equal(foreign.headers.get('access-control-allow-origin'), null);
  const own = await fetch(`${ORIGIN}/mcp`, { method: 'OPTIONS' });
  assert.equal(own.status, 204);
  assert.equal(own.headers.get('access-control-allow-origin'), null);

  // claude.ai registers itself (dynamic client registration) with its callback.
  const registration = await fetch(server.registration_endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'Claude', redirect_uris: [CLAUDE_AI], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }) });
  assert.equal(registration.status, 201);
  const client = await registration.json();
  assert.deepEqual([client.redirect_uris, client.token_endpoint_auth_method], [[CLAUDE_AI], 'none']);
  for (const redirect of ['https://claude.com/api/mcp/auth_callback', 'http://127.0.0.1:33418/callback']) {
    const other = await fetch(server.registration_endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_name: 'Claude', redirect_uris: [redirect] }) });
    assert.equal(other.status, 201, redirect);
  }
  for (const redirect of ['https://evil.example/api/mcp/auth_callback', 'https://claude.ai/api/mcp/auth_callback/', 'https://claude.ai.evil.example/api/mcp/auth_callback', 'http://claude.ai/api/mcp/auth_callback']) {
    const refused = await fetch(server.registration_endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_name: 'x', redirect_uris: [redirect] }) });
    assert.equal(refused.status, 400, redirect);
  }
  // A browser page can't register clients or redeem codes.
  assert.equal((await fetch(server.registration_endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://claude.ai' }, body: JSON.stringify({ redirect_uris: [CLAUDE_AI] }) })).status, 403);

  // The person: an invited, signed-in pilot user (HTTPS session cookie).
  const session = createSession(ORIGIN);
  const signedOut = await session.call('/api/oauth/authorize-info?client_id=' + client.client_id);
  assert.equal(signedOut.status, 401, 'consent needs a signed-in Relay user');
  const me = await session.signIn({ email: 'buyer@pilot.test', password: 'fixture' });
  const tenantId = me.memberships.find(item => item.role === 'owner').id;
  const config = (await session.call('/api/config')).json;
  assert.deepEqual([config.mcpUrl, config.hosted, config.features.agentBuyers, config.features.testBalance], [`${ORIGIN}/mcp`, true, true, true]);
  assert.equal((await session.call('/api/balance/open', { method: 'POST', body: {} })).json.availableMinor, 20000);
  const mandate = (await session.call('/api/mandates', { method: 'POST', body: { name: 'Pilot research', totalMinor: 10000, perHireCapMinor: 2500, categories: ['data-research'],
    expiresAt: Date.now() + 7 * 86400000, acceptBy: 'ai', revisionsWithoutAsking: true, tenantId } })).json;
  const mandateId = mandate.mandate?.id || mandate.id;

  // claude.ai opens the consent page in the person's browser (a cross-site navigation).
  const { verifier, challenge } = pkce();
  const state = randomBytes(16).toString('base64url');
  const query = new URLSearchParams({ response_type: 'code', client_id: client.client_id, redirect_uri: CLAUDE_AI, code_challenge: challenge, code_challenge_method: 'S256', state, resource: `${ORIGIN}/mcp`, scope: 'buy' });
  const page = await fetch(`${ORIGIN}/oauth/authorize?${query}`, { headers: { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' } });
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  const info = await session.call(`/api/oauth/authorize-info?${query}`);
  assert.equal(info.status, 200);
  assert.equal(info.json.client.redirectHost, 'claude.ai');
  const consent = await session.call('/api/oauth/consent', { method: 'POST', body: { clientId: client.client_id, redirectUri: CLAUDE_AI, codeChallenge: challenge, codeChallengeMethod: 'S256', state, resource: `${ORIGIN}/mcp`, scope: 'buy', mandateId } });
  assert.equal(consent.status, 200, JSON.stringify(consent.json));
  const back = new URL(consent.json.redirectTo);
  assert.equal(`${back.origin}${back.pathname}`, CLAUDE_AI, 'sent back to exactly the registered claude.ai callback');
  assert.deepEqual([back.searchParams.get('state'), back.searchParams.get('iss')], [state, ORIGIN]);

  // claude.ai's server redeems the code with its PKCE verifier and the resource.
  const tokenForm = fields => fetch(server.token_endpoint, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() });
  const wrongVerifier = await tokenForm({ grant_type: 'authorization_code', code: back.searchParams.get('code'), code_verifier: pkce().verifier, redirect_uri: CLAUDE_AI, client_id: client.client_id, resource: `${ORIGIN}/mcp` });
  assert.equal(wrongVerifier.status, 400);
  const consent2 = await session.call('/api/oauth/consent', { method: 'POST', body: { clientId: client.client_id, redirectUri: CLAUDE_AI, codeChallenge: challenge, codeChallengeMethod: 'S256', state, resource: `${ORIGIN}/mcp`, scope: 'buy', mandateId, replaceConnection: true } });
  const code = new URL(consent2.json.redirectTo).searchParams.get('code');
  const issued = await tokenForm({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: CLAUDE_AI, client_id: client.client_id, resource: `${ORIGIN}/mcp` });
  assert.equal(issued.status, 200);
  const tokens = await issued.json();
  assert.match(tokens.access_token, /^rba_/);
  assert.equal(createHash('sha256').update(verifier).digest('base64url'), challenge);

  // MCP with the token: Relay's own hosted MCP endpoint, 13 tools, the mandate.
  const mcp = createMcpClient({ url: `${ORIGIN}/mcp`, getToken: async () => tokens.access_token });
  const init = await mcp.initialize();
  assert.equal(init.serverInfo.name.length > 0, true);
  assert.equal((await mcp.listTools()).length, 13);
  const limits = (await mcp.callTool('get_mandate')).structuredContent;
  assert.equal(limits.mandate.perHireCapMinor, 2500);
  assert.equal(limits.mandate.testMoney ?? limits.testMoney, true);
  const search = await mcp.callTool('search_agents', { category: 'data-research' });
  assert.notEqual(search.isError, true, JSON.stringify(search.structuredContent));
  // A refresh works on the hosted token endpoint too.
  const refreshed = await tokenForm({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: client.client_id });
  assert.equal(refreshed.status, 200);

  // Per-address limits read the address Render's proxy appended, not the socket.
  address = '198.51.100.7';
  let limited = 0;
  for (let attempt = 0; attempt < 35; attempt++) {
    const bad = await fetch(`${ORIGIN}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer rba_bad' }, body: '{}' });
    if (bad.status === 429) limited++;
  }
  assert.ok(limited > 0, 'one address that keeps failing is limited');
  address = '198.51.100.8';
  const other = await fetch(`${ORIGIN}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer rba_bad' }, body: '{}' });
  assert.equal(other.status, 401, 'another address is not');
  // A forged X-Forwarded-For entry in front of the proxy's own is ignored.
  address = '198.51.100.9';
  const forged = await fetch(`${ORIGIN}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer rba_bad', 'X-Forwarded-For': '198.51.100.7' }, body: '{}' });
  assert.equal(forged.status, 401);

  // Disconnecting in Relay ends the token at once.
  const connections = (await session.call('/api/agent-connections')).json.connections;
  const active = connections.find(item => item.status === 'active');
  const revoked = await session.call(`/api/agent-connections/${active.id}/revoke`, { method: 'POST', body: { expectedVersion: active.version } });
  assert.equal(revoked.status, 200, JSON.stringify(revoked.json));
  address = '203.0.113.10';
  const after = await fetch(`${ORIGIN}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${refreshed.ok ? (await refreshed.json()).access_token : tokens.access_token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  assert.equal(after.status, 401);
  assert.match(after.headers.get('www-authenticate'), /error="invalid_token"/);
});

test('managed buyer access: an AI is re-validated by tokenId and its person’s memberships, never a browser session', async t => {
  const fixture = await hostedPilot(t);
  const { store, access, users } = fixture;
  const person = fixture.actors.buyer;
  await store.openTestBalance(person, {}, randomUUID());
  const mandate = await store.createMandate(person, { name: 'M', totalMinor: 5000, perHireCapMinor: 2000, categories: ['data-research'], expiresAt: Date.now() + 86400000,
    acceptBy: 'ai', revisionsWithoutAsking: true, tenantId: person.memberships[0].id }, randomUUID());
  const client = await store.registerOAuthClient({ client_name: 'Claude', redirect_uris: [CLAUDE_AI] }, '203.0.113.1');
  const { verifier, challenge } = pkce();
  const consent = await store.approveAgentConnection(person, { clientId: client.client_id, redirectUri: CLAUDE_AI, codeChallenge: challenge, codeChallengeMethod: 'S256', mandateId: mandate.id }, randomUUID());
  const tokens = await store.exchangeOAuthToken({ grant_type: 'authorization_code', code: new URL(consent.redirectTo).searchParams.get('code'), code_verifier: verifier, redirect_uri: CLAUDE_AI, client_id: client.client_id });
  const principal = await store.buyerPrincipal(tokens.access_token);
  const ai = principal.actor;
  assert.equal(ai.user.id, users.buyer.id);
  assert.equal(ai.user.name, 'Pilot member', 'the person’s name, kept from consent');
  assert.equal(ai.agent.mandateId, mandate.id);

  // Allowlisted reads and writes work, with the person's current memberships.
  assert.equal((await store.mandate(ai)).mandate?.id ?? (await store.mandate(ai)).id, mandate.id);
  assert.equal((await store.balance(ai)).availableMinor, 20000);
  assert.ok(Array.isArray((await store.marketplace.browse(ai, {})).agents ?? (await store.marketplace.browse(ai, {}))));
  // Anything outside the allowlist is refused before the application sees it.
  for (const call of [
    () => store.decideMandateApproval(ai, randomUUID(), { decision: 'approve', expectedVersion: 1 }, randomUUID()),
    () => store.createMandate(ai, {}, randomUUID()),
    () => store.openTestBalance(ai, {}, randomUUID()),
    () => store.revokeAgentConnection(ai, principal.connectionId, { expectedVersion: 1 }, randomUUID()),
    () => store.issueSupplierCredential(ai, randomUUID(), {}, randomUUID()),
  ]) await assert.rejects(call(), { status: 403, code: 'AI_ACTION_UNAVAILABLE' });
  // An AI inside an internal principal (a supplier runtime) is refused too.
  await assert.rejects(store.heartbeat({ actor: ai, agentId: randomUUID() }, {}), { status: 403 });
  // A forged actor (wrong tokenId, or a person's session id dressed as an AI) is refused.
  await assert.rejects(store.mandate({ ...ai, agent: { ...ai.agent, tokenId: randomUUID() } }), { status: 401 });
  await assert.rejects(store.mandate({ user: person.user, memberships: person.memberships, agent: { connectionId: ai.agent.connectionId, mandateId: mandate.id, tokenId: 'x' } }), { status: 401 });
  // The person loses pilot access: the AI's next call is refused as a lost connection.
  await access.apply({ userId: users.buyer.id, revision: 2, expiresAt: Date.now() + 300000, memberships: [] });
  await assert.rejects(store.mandate(ai), error => error.status === 401 || error.code === 'OPERATOR_UNAVAILABLE');
  await assert.rejects(store.buyerPrincipal(tokens.access_token), { status: 401 });
});
