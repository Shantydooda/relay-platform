'use strict';
// WS0 mount points in app.cjs for agents hiring agents (build contract §4.4).
// Local Relay serves the new pages and assets; a Relay without the capability
// serves none of them; a managed server refuses to start with it on.
// Ports 4277–4278 (WS0); never 4180.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { DatabaseSync } = require('node:sqlite');
const { openDatabase } = require('../src/database.cjs');
const { createUnifiedLocalStore } = require('../src/unified-store.cjs');
const { createApp } = require('../src/app.cjs');

async function serve(t, port, { localExecution }) {
  const authDb = openDatabase(':memory:'), applicationDb = new DatabaseSync(':memory:');
  const store = await createUnifiedLocalStore({ authDb, applicationDb, localExecution });
  const origin = `http://127.0.0.1:${port}`;
  const server = createApp({ store, origin, logger: { error: () => {} } });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); authDb.close(); applicationDb.close(); }));
  const get = (path, headers = {}) => fetch(origin + path, { headers, signal: AbortSignal.timeout(10000) });
  // fetch() sets its own Sec-Fetch-* headers, so browser navigations go through node:http.
  const navigate = (path, headers) => new Promise((resolve, reject) => {
    const request = http.get({ host: '127.0.0.1', port, path, headers: { Host: `127.0.0.1:${port}`, ...headers }, timeout: 10000 }, response => { response.resume(); resolve(response.statusCode); });
    request.on('error', reject);
  });
  return { origin, get, navigate };
}
const PAGES = ['/ai', '/ai/connect', '/ai/mandates', '/ai/mandates/0b6c2d4e-1111-4222-8333-444455556666', '/ai/approvals', '/oauth/authorize'];

test('local Relay serves the agent-buying pages, assets and contract', async t => {
  const { get, navigate } = await serve(t, 4277, { localExecution: true });
  const config = await (await get('/api/config')).json();
  assert.equal(config.features.agentBuyers, true);
  assert.equal(config.features.testBalance, true);
  for (const path of PAGES) {
    const response = await get(path);
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get('content-type'), /^text\/html/, path);
    assert.match(await response.text(), /<script src="\/agent-buying-ui\.js" defer><\/script>/, path);
  }
  for (const path of ['/ai/unknown', '/ai/mandates/not-a-uuid', '/oauth/authorize/extra']) assert.equal((await get(path)).status, 404, path);
  const script = await get('/agent-buying-ui.js');
  assert.equal(script.status, 200);
  assert.match(script.headers.get('content-type'), /^text\/javascript/);
  assert.match(await script.text(), /const RelayAgentBuying = \{/);
  assert.match((await get('/agent-buying-ui.css')).headers.get('content-type'), /^text\/css/);
  const contract = await get('/buyer-openapi.json');
  assert.match(contract.headers.get('content-type'), /^application\/json/);
  const openapi = await contract.json();
  assert.equal(openapi.openapi, '3.1.0');
  assert.equal(typeof openapi.paths, 'object');
  // An MCP host opens the consent page from another site; other pages stay same-site only.
  const navigation = { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' };
  assert.equal(await navigate('/oauth/authorize?client_id=x', navigation), 200);
  assert.equal(await navigate('/ai', navigation), 403);
  assert.equal(await navigate('/oauth/authorize', { 'Sec-Fetch-Site': 'cross-site' }), 403, 'only a top-level navigation');
});

test('a Relay without the capability serves none of the agent-buying pages', async t => {
  const { get, navigate } = await serve(t, 4278, { localExecution: false });
  const config = await (await get('/api/config')).json();
  assert.equal(config.features.agentBuyers, false);
  for (const path of PAGES) assert.equal((await get(path)).status, 404, path);
  const navigation = { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' };
  assert.equal(await navigate('/oauth/authorize', navigation), 403);
});

test('agent buyers and test money run on the managed HTTPS pilot only (contract §11)', () => {
  const guard = /managed HTTPS pilot only/;
  for (const features of [{ agentBuyers: true }, { testBalance: true }, { agentBuyers: true, testBalance: true }]) {
    // The older managed staging never runs them, whatever else it has.
    assert.throws(() => createApp({ store: { features }, origin: 'https://relay.example', mode: 'managed-staging' }), guard, JSON.stringify(features));
    assert.throws(() => createApp({ store: { features: { ...features, pilotConnections: true } }, origin: 'https://relay.example', mode: 'managed-staging' }), /managed HTTPS pilot/);
    // A managed pilot store must be a pilot store, without local execution.
    assert.throws(() => createApp({ store: { features }, origin: 'https://relay.example', mode: 'managed-pilot' }), guard);
    assert.throws(() => createApp({ store: { features: { ...features, pilotConnections: true, localExecution: true } }, origin: 'https://relay.example', mode: 'managed-pilot' }), /loopback|managed HTTPS pilot only/);
    const server = createApp({ store: { features: { ...features, pilotConnections: true } }, origin: 'https://relay.example', mode: 'managed-pilot' });
    server.close();
  }
});
