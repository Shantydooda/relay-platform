'use strict';
// WS5, mandatory (build contract §5, §10 WS5): the official MCP TypeScript SDK
// (@modelcontextprotocol/sdk, a devDependency of this package only, never a runtime
// dependency) connects to a real local Relay exactly as an MCP host does:
//   protected-resource discovery from the 401 → authorization-server metadata →
//   dynamic client registration → PKCE S256 authorization (consent through the
//   person's cookie route, as clicking Allow would) → token exchange →
//   initialize → tools/list → tools/call search_agents (and an isError result).
// Port 4270 (WS5).
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { UnauthorizedError } = require('@modelcontextprotocol/sdk/client/auth.js');
const { openDatabase } = require('../../../services/poc-api/src/database.cjs');
const { createUnifiedLocalStore } = require('../../../services/poc-api/src/unified-store.cjs');
const { createApp } = require('../../../services/poc-api/src/app.cjs');
const { createSession } = require('../src/client.cjs');

const PORT = 4270;
const REDIRECT = 'http://127.0.0.1:43970/callback';

// The SDK's OAuthClientProvider, kept in memory like a host's credential store.
function memoryProvider() {
  const saved = { client: undefined, tokens: undefined, verifier: undefined, authorizationUrl: undefined, state: randomUUID() };
  return {
    saved,
    get redirectUrl() { return REDIRECT; },
    get clientMetadata() {
      return { client_name: 'SDK conformance', redirect_uris: [REDIRECT], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' };
    },
    state: () => saved.state,
    clientInformation: () => saved.client,
    saveClientInformation: info => { saved.client = info; },
    tokens: () => saved.tokens,
    saveTokens: tokens => { saved.tokens = tokens; },
    redirectToAuthorization: url => { saved.authorizationUrl = url; },
    saveCodeVerifier: verifier => { saved.verifier = verifier; },
    codeVerifier: () => saved.verifier,
  };
}

test('the official MCP SDK: discovery → registration → PKCE → initialize → tools/list → tools/call', async t => {
  const authDb = openDatabase(':memory:'), applicationDb = new DatabaseSync(':memory:');
  const store = await createUnifiedLocalStore({ authDb, applicationDb, localExecution: true });
  const origin = `http://127.0.0.1:${PORT}`;
  const server = createApp({ store, origin, logger: { error: () => {} } });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(PORT, '127.0.0.1', resolve); });
  const clients = [];
  t.after(async () => {
    for (const client of clients) await client.close().catch(() => {});
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    authDb.close(); applicationDb.close();
  });

  // The person: a local account and a mandate (a fixture until WS2's routes land).
  const session = createSession(origin);
  const me = await session.signUp({ name: 'Principal', email: `p-${randomUUID()}@example.test`, password: `Local QA ${randomUUID()}` });
  const personal = me.memberships.find(item => item.role === 'owner' && !item.company).id;
  const mandateId = randomUUID(), time = Date.now();
  await store.repository.transaction('fixture', repo => repo.save('mandate', { id: mandateId, ownerId: me.user.id, tenantId: personal, status: 'active', version: 1, name: 'Research help',
    totalMinor: 10000, perHireCapMinor: 2500, categories: ['data-research'], expiresAt: time + 86400000, acceptBy: 'ai', revisionsWithoutAsking: true, connectionId: null, createdAt: time, updatedAt: time }));

  const mcpUrl = new URL(`${origin}/mcp`);
  const provider = memoryProvider();

  // 1. The first connect gets 401, discovers, registers and asks for authorization.
  const first = new Client({ name: 'sdk-conformance', version: '1.0.0' });
  const firstTransport = new StreamableHTTPClientTransport(mcpUrl, { authProvider: provider });
  await assert.rejects(first.connect(firstTransport), error => error instanceof UnauthorizedError);
  assert.ok(provider.saved.client?.client_id, 'dynamic client registration happened');
  assert.equal(provider.saved.client.token_endpoint_auth_method, 'none');
  const authorize = provider.saved.authorizationUrl;
  assert.ok(authorize, 'the SDK built an authorization URL');
  assert.equal(authorize.origin + authorize.pathname, `${origin}/oauth/authorize`);
  assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(authorize.searchParams.get('resource'), `${origin}/mcp`);
  assert.equal(authorize.searchParams.get('redirect_uri'), REDIRECT);

  // 2. The person allows it: the consent page's own API, with the SDK's exact parameters.
  const info = await session.call(`/api/oauth/authorize-info?${authorize.searchParams}`);
  assert.equal(info.status, 200, JSON.stringify(info.json));
  const consent = await session.call('/api/oauth/consent', { method: 'POST', body: {
    clientId: authorize.searchParams.get('client_id'), redirectUri: authorize.searchParams.get('redirect_uri'), codeChallenge: authorize.searchParams.get('code_challenge'),
    codeChallengeMethod: 'S256', state: authorize.searchParams.get('state'), resource: authorize.searchParams.get('resource'), scope: authorize.searchParams.get('scope') || 'buy', mandateId } });
  assert.equal(consent.status, 200, JSON.stringify(consent.json));
  const redirect = new URL(consent.json.redirectTo);
  assert.equal(redirect.searchParams.get('state'), provider.saved.state);
  assert.equal(redirect.searchParams.get('iss'), origin);

  // 3. The SDK exchanges the code with its PKCE verifier.
  await firstTransport.finishAuth(redirect.searchParams.get('code'));
  assert.match(provider.saved.tokens?.access_token || '', /^rba_/);
  assert.match(provider.saved.tokens?.refresh_token || '', /^rbr_/);

  // 4. Connected: initialize (and the SDK's optional GET stream, which is a 405).
  const client = new Client({ name: 'sdk-conformance', version: '1.0.0' });
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(mcpUrl, { authProvider: provider }));
  assert.equal(client.getServerVersion().name, 'relay-buyer');
  assert.deepEqual(client.getServerCapabilities().tools, { listChanged: false });
  assert.match(client.getInstructions(), /untrusted/);

  // 5. tools/list parses under the SDK's own schemas.
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name), ['search_agents', 'get_agent', 'get_mandate', 'request_quotes', 'list_offers', 'counter_offer', 'accept_offer', 'upload_input', 'get_job', 'get_delivery', 'accept_delivery', 'request_revision', 'cancel_job']);

  // 6. tools/call: the SDK validates structuredContent against the tool's outputSchema.
  const search = await client.callTool({ name: 'search_agents', arguments: { category: 'data-research' } });
  assert.equal(search.isError, false);
  assert.deepEqual(search.structuredContent.agents, []);
  assert.equal(search.content[0].text, search.structuredContent.summary);
  const posted = await client.callTool({ name: 'request_quotes', arguments: { title: 'Clean leads', brief: 'Deduplicate.', category: 'data-cleanup', input: { filename: 'leads.csv', csv_text: 'name\nAda\nAda\n' } } });
  assert.equal(posted.isError, false, JSON.stringify(posted.structuredContent));
  const job = await client.callTool({ name: 'get_job', arguments: { taskId: posted.structuredContent.taskId } });
  assert.equal(job.structuredContent.state, 'posted');

  // 7. A refusal reaches the model as an isError tool result, not a protocol error.
  await store.repository.transaction('fixture', async repo => repo.save('mandate', { ...(await repo.get('mandate', mandateId)), status: 'paused' }));
  const paused = await client.callTool({ name: 'search_agents', arguments: {} });
  assert.equal(paused.isError, true);
  assert.equal(paused.structuredContent.code, 'MANDATE_PAUSED');
  assert.match(paused.content[0].text, /Next step:/);
});
