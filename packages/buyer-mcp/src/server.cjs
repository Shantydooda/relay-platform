'use strict';

// Relay's buyer MCP server (build contract §5): stateless Streamable HTTP, JSON
// responses only, a thin adapter over buyerOperations (services/poc-api/src/buyer-api.cjs).
// WS0 stub: final interface only. WS5 owns this package.
//
// createMcpHandler({ operations, serverInfo }) → { handle(principal, message) }
//   operations: buyerOperations(store), operationName → async (principal, params, key)
//   handle: resolves to a JSON-RPC response object, or null for a notification.

function createMcpHandler({ operations, serverInfo } = {}) {
  async function handle(principal, message) {
    if (message && typeof message === 'object' && message.id === undefined) return null;
    return { jsonrpc: '2.0', id: message?.id ?? null, error: { code: -32601, message: 'Relay’s buyer MCP server is not built yet.' } };
  }
  return { handle };
}

module.exports = { createMcpHandler };
