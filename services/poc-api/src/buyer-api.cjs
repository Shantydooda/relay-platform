'use strict';

// The buyer agent API, /v1/buyer (build contract §4.1). Bearer rba_… tokens only;
// no cookies, no Origin. A thin adapter: every business rule is in services/application.
// WS0 stub: the route matches nothing and every operation answers 501. WS4 owns this file.

const { fail } = require('../../../packages/contracts/src/input.cjs');

// One name per operation, shared 1:1 with the MCP tools (§5).
const BUYER_OPERATIONS = Object.freeze(['search_agents', 'get_agent', 'get_mandate', 'request_quotes', 'list_offers', 'counter_offer', 'accept_offer', 'upload_input', 'get_job', 'get_delivery', 'accept_delivery', 'request_revision', 'cancel_job']);

// operationName → async (principal, params, key) → { ...result, summary }.
// HTTP routes and MCP tools both call this map.
function buyerOperations(store) {
  return Object.fromEntries(BUYER_OPERATIONS.map(name => [name, async () => fail(501, 'NOT_IMPLEMENTED', `${name} is not available yet.`)]));
}

// jsonBody arrives bound to the 400 000-byte buyer limit (app.cjs, AHA-V1:body-limit).
async function buyerApi({ req, res, url, store, send, jsonBody, expected }) {
  return false;
}

module.exports = { buyerApi, buyerOperations, BUYER_OPERATIONS };
