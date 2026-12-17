'use strict';
// WS5: JSON-RPC 2.0 framing and MCP lifecycle methods (build contract §5).
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseMessage, negotiateVersion, ERRORS, SUPPORTED_PROTOCOL_VERSIONS } = require('../src/protocol.cjs');
const { createMcpHandler } = require('../src/server.cjs');
const { TOOLS } = require('../src/tools.cjs');

function fakeOperations() {
  return Object.fromEntries(TOOLS.map(tool => [tool.operation, async () => ({ summary: `${tool.operation} done.` })]));
}
const principal = { actor: { agent: {} }, connectionId: 'c', mandateState: 'active' };

test('initialize echoes a supported protocol version, otherwise answers with the newest', async () => {
  const { handle } = createMcpHandler({ operations: fakeOperations() });
  for (const version of SUPPORTED_PROTOCOL_VERSIONS) {
    const response = await handle(principal, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: version, capabilities: {}, clientInfo: { name: 't', version: '1' } } });
    assert.equal(response.result.protocolVersion, version);
  }
  for (const version of ['2024-11-05', '2099-01-01', undefined]) {
    const response = await handle(principal, { jsonrpc: '2.0', id: 'a', method: 'initialize', params: { protocolVersion: version } });
    assert.equal(response.result.protocolVersion, '2025-11-25');
    assert.deepEqual(response.result.capabilities, { tools: { listChanged: false } });
    assert.equal(response.result.serverInfo.name, 'relay-buyer');
    assert.match(response.result.instructions, /untrusted/);
    assert.equal(response.id, 'a');
  }
  assert.equal(negotiateVersion('2025-06-18'), '2025-06-18');
});

test('notifications and client responses get no answer; ping answers an empty result', async () => {
  const { handle } = createMcpHandler({ operations: fakeOperations() });
  assert.equal(await handle(principal, { jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.equal(await handle(principal, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } }), null);
  assert.equal(await handle(principal, { jsonrpc: '2.0', id: 9, result: {} }), null);
  assert.deepEqual(await handle(principal, { jsonrpc: '2.0', id: 2, method: 'ping' }), { jsonrpc: '2.0', id: 2, result: {} });
});

test('malformed messages, batches and unknown methods are JSON-RPC errors', async () => {
  const { handle } = createMcpHandler({ operations: fakeOperations() });
  const code = async message => (await handle(principal, message)).error.code;
  assert.equal(await code('{not json'), ERRORS.PARSE_ERROR);
  assert.equal(await code([{ jsonrpc: '2.0', id: 1, method: 'ping' }]), ERRORS.INVALID_REQUEST, 'batching is refused');
  assert.equal(await code({ jsonrpc: '1.0', id: 1, method: 'ping' }), ERRORS.INVALID_REQUEST);
  assert.equal(await code({ jsonrpc: '2.0', id: 1 }), ERRORS.INVALID_REQUEST);
  assert.equal(await code({ jsonrpc: '2.0', id: 1, method: 'ping', params: [] }), ERRORS.INVALID_REQUEST);
  assert.equal(await code({ jsonrpc: '2.0', id: { x: 1 }, method: 'ping' }), ERRORS.INVALID_REQUEST);
  assert.equal(await code(null), ERRORS.INVALID_REQUEST);
  const unknown = await handle(principal, { jsonrpc: '2.0', id: 7, method: 'resources/list' });
  assert.deepEqual([unknown.id, unknown.error.code], [7, ERRORS.METHOD_NOT_FOUND]);
  const tool = await handle(principal, { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'buy_everything', arguments: {} } });
  assert.deepEqual([tool.id, tool.error.code], [8, ERRORS.INVALID_PARAMS], 'an unknown tool is a protocol error');
  assert.equal(parseMessage({ jsonrpc: '2.0', method: 'x' }).kind, 'notification');
});

test('the handler refuses to start without an operation for every tool', () => {
  const operations = fakeOperations();
  delete operations.cancel_job;
  assert.throws(() => createMcpHandler({ operations }), /cancel_job/);
  assert.throws(() => createMcpHandler({}), /buyer operations/);
});
