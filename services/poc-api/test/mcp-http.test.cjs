'use strict';
// WS5: POST /mcp over HTTP on a real local server (build contract §5, §10 WS5).
// Auth, transport rules, mandate states as tool errors, the 400 000-byte body
// limit and D11 retries, through WS4's real buyerOperations and the real local
// store. The OAuth flow is the real one (discovery → registration → consent
// through the cookie route → PKCE exchange), driven by packages/buyer-mcp's client.
// Ports 4269, 4271, 4272 (WS5; 4270 is the SDK conformance test).
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { openDatabase } = require('../src/database.cjs');
const { createUnifiedLocalStore } = require('../src/unified-store.cjs');
const { createApp } = require('../src/app.cjs');
const { createSession, connectWithSession } = require('../../../packages/buyer-mcp/src/client.cjs');

const LIMIT_MS = 10000;

async function serve(t, port) {
  const authDb = openDatabase(':memory:'), applicationDb = new DatabaseSync(':memory:');
  const store = await createUnifiedLocalStore({ authDb, applicationDb, localExecution: true });
  const origin = `http://127.0.0.1:${port}`;
  const server = createApp({ store, origin, logger: { error: () => {} } });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); authDb.close(); applicationDb.close(); }));

  // The person: a local account and a mandate document (so tests can set paused or expired states directly).
  const session = createSession(origin);
  const me = await session.signUp({ name: 'Principal', email: `p-${randomUUID()}@example.test`, password: `Local QA ${randomUUID()}` });
  const personal = me.memberships.find(item => item.role === 'owner' && !item.company).id;
  const mandateId = randomUUID(), time = Date.now();
  await store.repository.transaction('fixture', repo => repo.save('mandate', { id: mandateId, ownerId: me.user.id, tenantId: personal, status: 'active', version: 1, name: 'Research help',
    totalMinor: 10000, perHireCapMinor: 2500, categories: ['data-research'], expiresAt: time + 86400000, acceptBy: 'ai', revisionsWithoutAsking: true, connectionId: null, createdAt: time, updatedAt: time }));
  const connected = await connectWithSession({ origin, session, mandateId, clientName: 'Claude Code' });
  const token = connected.tokens.access_token;

  const timings = [];
  async function post(body, { headers = {}, auth = token, raw = false } = {}) {
    const started = Date.now();
    const response = await fetch(`${origin}/mcp`, { method: 'POST', signal: AbortSignal.timeout(LIMIT_MS + 2000),
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(auth ? { Authorization: `Bearer ${auth}` } : {}), ...headers },
      body: raw ? body : JSON.stringify(body) });
    const text = await response.text();
    timings.push(Date.now() - started);
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch {}
    return { status: response.status, headers: response.headers, json, text };
  }
  let nextId = 1;
  const rpc = (method, params, options) => post({ jsonrpc: '2.0', id: nextId++, method, params }, options);
  async function tool(name, args = {}, options) {
    const response = await rpc('tools/call', { name, arguments: args }, options);
    assert.equal(response.status, 200, `${name}: ${response.text.slice(0, 300)}`);
    assert.equal(response.json.error, undefined, `${name}: ${JSON.stringify(response.json.error)}`);
    return response.json.result;
  }
  const setMandate = status => store.repository.transaction('fixture', async repo => repo.save('mandate', { ...(await repo.get('mandate', mandateId)), status }));
  return { store, origin, session, me, personal, mandateId, connected, token, post, rpc, tool, setMandate, timings };
}

test('transport and auth: bearer on every method, 401 with WWW-Authenticate, 405, 403 Origin, 202 notifications', async t => {
  const s = await serve(t, 4269);
  const challenge = `Bearer resource_metadata="${s.origin}/.well-known/oauth-protected-resource/mcp", scope="buy"`;
  // No token, even for initialize.
  const anonymous = await s.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } }, { auth: null });
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.headers.get('www-authenticate'), challenge);
  assert.equal(anonymous.json.jsonrpc, '2.0');
  // An invalid token says so in the challenge.
  const invalid = await s.rpc('tools/list', {}, { auth: `rba_${randomUUID()}.not-a-real-secret` });
  assert.equal(invalid.status, 401);
  assert.equal(invalid.headers.get('www-authenticate'), `${challenge}, error="invalid_token"`);
  // The challenge leads to metadata naming this resource.
  const metadata = await (await fetch(`${s.origin}/.well-known/oauth-protected-resource/mcp`)).json();
  assert.equal(metadata.resource, `${s.origin}/mcp`);

  // initialize negotiates the version; the session id header is ignored and never issued.
  const init = await s.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } }, { headers: { 'Mcp-Session-Id': 'whatever' } });
  assert.equal(init.status, 200);
  assert.equal(init.json.result.protocolVersion, '2025-06-18');
  assert.equal(init.headers.get('mcp-session-id'), null);
  assert.equal((await s.rpc('initialize', { protocolVersion: '2024-01-01' })).json.result.protocolVersion, '2025-11-25');
  // Notifications: 202 and no body.
  const note = await s.post({ jsonrpc: '2.0', method: 'notifications/initialized' }, { headers: { 'MCP-Protocol-Version': '2025-06-18' } });
  assert.deepEqual([note.status, note.text], [202, '']);
  assert.equal((await s.rpc('ping', {})).json.result && 'ok', 'ok');
  const list = await s.rpc('tools/list', {}, { headers: { 'MCP-Protocol-Version': '2025-11-25' } });
  assert.equal(list.json.result.tools.length, 13);
  assert.equal((await s.rpc('tools/list', {}, { headers: { 'MCP-Protocol-Version': '1999-01-01' } })).status, 400);

  // GET (no SSE stream) and other methods: 405 with Allow.
  for (const method of ['GET', 'DELETE', 'PUT']) {
    const response = await fetch(`${s.origin}/mcp`, { method, headers: { Authorization: `Bearer ${s.token}`, Accept: 'text/event-stream' } });
    assert.equal(response.status, 405, method);
    assert.equal(response.headers.get('allow'), 'POST');
  }
  // A foreign Origin is refused before anything else; Relay's own is allowed.
  assert.equal((await s.rpc('tools/list', {}, { headers: { Origin: 'https://evil.example' } })).status, 403);
  assert.equal((await s.rpc('tools/list', {}, { headers: { Origin: 'http://localhost:4269' } })).status, 403);
  assert.equal((await s.rpc('tools/list', {}, { headers: { Origin: s.origin } })).status, 200);
  // Bad framing is a 400 with a JSON-RPC error; the wrong media type is 415.
  const parse = await s.post('{nope', { raw: true });
  assert.deepEqual([parse.status, parse.json.error.code], [400, -32700]);
  const batch = await s.post([{ jsonrpc: '2.0', id: 1, method: 'ping' }]);
  assert.deepEqual([batch.status, batch.json.error.code], [400, -32600]);
  assert.equal((await s.post('{}', { raw: true, headers: { 'Content-Type': 'text/plain' } })).status, 415);
  // A JSON-RPC error for a valid message is still HTTP 200.
  const unknown = await s.rpc('resources/list', {});
  assert.deepEqual([unknown.status, unknown.json.error.code], [200, -32601]);

  // A revoked connection is 401 at once.
  const [connection] = (await s.session.call('/api/agent-connections')).json.connections;
  const revoked = await s.session.call(`/api/agent-connections/${connection.id}/revoke`, { method: 'POST', body: { expectedVersion: connection.version } });
  assert.equal(revoked.json.status, 'revoked');
  const gone = await s.rpc('tools/list', {});
  assert.equal(gone.status, 401);
  assert.equal(gone.headers.get('www-authenticate'), `${challenge}, error="invalid_token"`);
  assert.ok(Math.max(...s.timings) < LIMIT_MS, 'every response within the 10 s limit');
});

test('mandate states are tool errors on HTTP 200: paused, revoked, expired; get_mandate is never refused for its state', async t => {
  const s = await serve(t, 4271);
  for (const [status, code] of [['paused', 'MANDATE_PAUSED'], ['revoked', 'MANDATE_REVOKED']]) {
    await s.setMandate(status);
    // initialize and tools/list keep working.
    assert.equal((await s.rpc('initialize', { protocolVersion: '2025-11-25' })).status, 200);
    assert.equal((await s.rpc('tools/list', {})).status, 200);
    const search = await s.tool('search_agents', { category: 'data-research' });
    assert.equal(search.isError, true);
    assert.equal(search.structuredContent.code, code);
    assert.equal(typeof search.structuredContent.nextStep, 'string');
    assert.match(search.content[0].text, new RegExp(`^${code}: .*Next step:`));
    const quotes = await s.tool('request_quotes', { title: 'x', brief: 'y', category: 'data-cleanup' });
    assert.equal(quotes.structuredContent.code, code);
    // get_mandate answers whatever the mandate's state.
    const mandate = await s.tool('get_mandate', {});
    assert.notEqual(mandate.isError, true, JSON.stringify(mandate.structuredContent));
    assert.notEqual(mandate.structuredContent.code, code);
  }
  await s.store.repository.transaction('fixture', async repo => repo.save('mandate', { ...(await repo.get('mandate', s.mandateId)), status: 'active', expiresAt: Date.now() - 1000 }));
  assert.equal((await s.tool('search_agents', {})).structuredContent.code, 'MANDATE_EXPIRED');
  await s.store.repository.transaction('fixture', async repo => repo.save('mandate', { ...(await repo.get('mandate', s.mandateId)), status: 'active', expiresAt: Date.now() + 86400000 }));
  const back = await s.tool('search_agents', {});
  assert.equal(back.isError, false, 'resuming restores access');
  assert.deepEqual(back.structuredContent.agents, []);
});

test('real store through MCP: a 250 KB csv_text is accepted, 300 KB is a tool error, request_key replays, no key means two requests, 413 above 400 000 bytes', async t => {
  const s = await serve(t, 4272);
  // 300 KB of csv_text is inside the /mcp body limit, so it reaches the tool, but the
  // CSV limit is the 256 KiB stored-file limit (contract §13): a tool error the model
  // can act on, never an HTTP 413.
  const big = `name,email\n${'Ada Lovelace,ada@example.com\n'.repeat(Math.ceil(310000 / 29))}`;
  assert.ok(Buffer.byteLength(big) > 300000 && Buffer.byteLength(big) < 400000);
  const large = await s.tool('request_quotes', { title: 'Clean leads', brief: 'Deduplicate.', category: 'data-cleanup', input: { filename: 'leads.csv', csv_text: big } });
  assert.equal(large.isError, true);
  assert.equal(large.structuredContent.code, 'INVALID_ARGUMENTS', 'the input schema states the limit');
  assert.match(large.structuredContent.message, /262144/);

  const csv = `name,email\n${'Ada Lovelace,ada@example.com\n'.repeat(Math.floor(250000 / 29))}`;
  const args = { title: 'Clean leads', brief: 'Deduplicate and normalise.', category: 'data-cleanup', input: { filename: 'leads.csv', csv_text: csv }, request_key: 'quotes-0001' };
  const first = await s.tool('request_quotes', args);
  assert.equal(first.isError, false, JSON.stringify(first.structuredContent));
  assert.equal(first.structuredContent.state, 'posted');
  const retry = await s.tool('request_quotes', args);
  assert.deepEqual(retry.structuredContent, first.structuredContent, 'a retry with the same request_key gives the same result');
  const conflict = await s.tool('request_quotes', { ...args, title: 'Something else' });
  assert.deepEqual([conflict.isError, conflict.structuredContent.code], [true, 'IDEMPOTENCY_CONFLICT']);
  const short = { title: 'Clean leads', brief: 'Deduplicate.', category: 'data-cleanup' };
  const one = await s.tool('request_quotes', short), two = await s.tool('request_quotes', short);
  assert.notEqual(one.structuredContent.taskId, two.structuredContent.taskId, 'two identical calls without request_key are two requests');
  // A request_key outside the pattern never reaches the application.
  const bad = await s.tool('request_quotes', { ...short, request_key: 'no' });
  assert.deepEqual([bad.isError, bad.structuredContent.code], [true, 'INVALID_ARGUMENTS']);
  // A field is refused with the valid task ids.
  const field = await s.tool('request_quotes', { ...short, category: 'data-research' });
  assert.equal(field.structuredContent.code, 'INVALID_CATEGORY');
  assert.ok(field.structuredContent.validCategories.includes('data-cleanup'));

  // The job reads through the projection; an unknown task is not found.
  const job = await s.tool('get_job', { taskId: first.structuredContent.taskId });
  assert.deepEqual([job.isError, job.structuredContent.state, job.structuredContent.offerCount], [false, 'posted', 0]);
  assert.equal(job.content[0].text, job.structuredContent.summary);
  const offers = await s.tool('list_offers', { taskId: first.structuredContent.taskId });
  assert.deepEqual([offers.isError, offers.structuredContent.liveCount], [false, 0]);
  const missing = await s.tool('get_job', { taskId: randomUUID() });
  assert.deepEqual([missing.isError, missing.structuredContent.code, typeof missing.structuredContent.nextStep], [true, 'NOT_FOUND', 'string']);
  const cancelled = await s.tool('cancel_job', { taskId: two.structuredContent.taskId });
  assert.deepEqual([cancelled.isError, cancelled.structuredContent.status], [false, 'cancelled']);

  // Above the 400 000-byte body limit: HTTP 413 with a JSON-RPC error body.
  const huge = await s.rpc('tools/call', { name: 'request_quotes', arguments: { ...short, input: { filename: 'big.csv', csv_text: 'x'.repeat(400001) } } });
  assert.equal(huge.status, 413);
  assert.equal(huge.json.error.data.code, 'BODY_TOO_LARGE');
  assert.ok(Math.max(...s.timings) < LIMIT_MS, 'every response within the 10 s limit');
});
