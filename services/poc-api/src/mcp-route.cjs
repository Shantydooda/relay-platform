'use strict';

// POST /mcp: stateless Streamable HTTP, JSON responses only (build contract D12, §5).
// WS0 stub: matches nothing. WS5 owns this file.

// jsonBody arrives bound to the 400 000-byte buyer limit (app.cjs, AHA-V1:body-limit).
async function mcpRoute({ req, res, url, store, send, jsonBody, expected }) {
  return false;
}

module.exports = { mcpRoute };
