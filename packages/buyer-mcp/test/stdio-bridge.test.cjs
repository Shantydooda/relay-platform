'use strict';
// WS5: the stdio bridge for Claude Desktop (bin/relay-mcp-stdio.cjs) against a real
// local Relay: login (loopback OAuth with PKCE), credentials saved 0600, newline-
// delimited JSON-RPC forwarded to POST /mcp, notifications answered with nothing,
// refresh before expiry and on 401, and a plain "run login" error when it can't.
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, statSync, readFileSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { spawn } = require('node:child_process');
const { request } = require('../src/client.cjs');
const { login, createBridge, localOrigin } = require('../bin/relay-mcp-stdio.cjs');
const { startLocalRelay } = require('./helpers/local-relay.cjs');

const BIN = join(__dirname, '..', 'bin', 'relay-mcp-stdio.cjs');

test('login, forward, refresh and re-login through the stdio bridge', async t => {
  const relay = await startLocalRelay(t);
  const dir = mkdtempSync(join(tmpdir(), 'relay-bridge-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const credentialsPath = join(dir, 'nested', 'credentials.json');

  // The person opens the printed URL and clicks Allow: here, the consent page's API.
  const logs = [];
  await login({ origin: relay.origin, credentialsPath, log: line => logs.push(line), openUrl: async url => {
    const consent = await relay.session.call('/api/oauth/consent', { method: 'POST', body: { clientId: url.searchParams.get('client_id'), redirectUri: url.searchParams.get('redirect_uri'),
      codeChallenge: url.searchParams.get('code_challenge'), codeChallengeMethod: 'S256', state: url.searchParams.get('state'), resource: url.searchParams.get('resource'), scope: 'buy', mandateId: relay.mandateId } });
    assert.equal(consent.status, 200, JSON.stringify(consent.json));
    await request(consent.json.redirectTo);
  } });
  assert.match(logs[0], /oauth\/authorize\?/);
  assert.equal(statSync(credentialsPath).mode & 0o777, 0o600, 'the credentials file is private');
  const saved = JSON.parse(readFileSync(credentialsPath, 'utf8'));
  assert.match(saved.tokens.access_token, /^rba_/);

  // Forwarding: requests answer one line each; notifications answer nothing.
  const bridge = createBridge({ origin: relay.origin, credentialsPath, log: () => {} });
  const init = await bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'Claude Desktop', version: 'x' } } }));
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.equal(await bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })), null);
  const search = await bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'search_agents', arguments: {} } }));
  assert.equal(search.result.isError, false);
  assert.deepEqual((await bridge.handleLine('{oops')).error.code, -32700);
  // An HTTP-level refusal (here 413) comes back with the host's own request id.
  const huge = await bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 'big', method: 'tools/call', params: { name: 'upload_input', arguments: { csv_text: 'x'.repeat(400001) } } }));
  assert.deepEqual([huge.id, huge.error.data.code], ['big', 'BODY_TOO_LARGE']);

  // An access token near expiry is refreshed first; the refresh token rotates.
  writeFileSync(credentialsPath, JSON.stringify({ ...saved, tokens: { ...saved.tokens, obtainedAt: Date.now() - 3600000 } }), { mode: 0o600 });
  const refreshing = createBridge({ origin: relay.origin, credentialsPath, log: () => {} });
  const listed = await refreshing.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }));
  assert.equal(listed.result.tools.length, 13);
  const rotated = JSON.parse(readFileSync(credentialsPath, 'utf8'));
  assert.notEqual(rotated.tokens.refresh_token, saved.tokens.refresh_token);
  assert.equal(statSync(credentialsPath).mode & 0o777, 0o600);

  // The connection is disconnected in Relay: the bridge says to log in again.
  const [connection] = (await relay.session.call('/api/agent-connections')).json.connections.filter(item => item.status === 'active');
  await relay.session.call(`/api/agent-connections/${connection.id}/revoke`, { method: 'POST', body: { expectedVersion: connection.version } });
  const refused = await refreshing.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list' }));
  assert.equal(refused.id, 4);
  assert.match(refused.error.message, /relay-mcp-stdio\.cjs login --origin/);

  // The real process over stdio: one JSON line in, one out, stdout carries only protocol.
  const fresh = join(dir, 'missing.json');
  const child = spawn(process.execPath, [BIN, '--origin', relay.origin, '--credentials', fresh], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stdin.end(`${JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'ping' })}\n`);
  await new Promise(resolve => child.on('close', resolve));
  const [line, ...rest] = stdout.trim().split('\n');
  assert.deepEqual(rest, []);
  const answer = JSON.parse(line);
  assert.equal(answer.id, 9);
  assert.match(answer.error.message, /not connected/);
});

test('the bridge refuses anything but a loopback http origin', () => {
  assert.equal(localOrigin('http://127.0.0.1:4180'), 'http://127.0.0.1:4180');
  for (const origin of ['https://relay-pilot-app.onrender.com', 'http://localhost:4180', 'http://127.0.0.1', 'http://0.0.0.0:4180']) assert.throws(() => localOrigin(origin), /local Relay only/);
});
