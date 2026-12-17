'use strict';

// Principal (cookie) routes: /api/balance, /api/balance/open (build contract §4.3).
// Mounted inside app.cjs's unifiedBackend block (AHA-V1:principal-routes), after the
// Origin, cookie and CSRF checks. Returns true when it handled the request.
// Test money only: the store answers with `testMoney: true` on every amount.

async function balanceRoutes({ path, method, actor, key, store, send, jsonBody, req }) {
  if (path !== '/api/balance' && path !== '/api/balance/open') return false;
  // Off wherever the test balance is (the pilot today): the routes don't exist there.
  if (!store.features?.testBalance) return false;
  if (path === '/api/balance' && method === 'GET') { send(200, await store.balance(actor)); return true; }
  if (path === '/api/balance/open' && method === 'POST') { send(200, await store.openTestBalance(actor, await jsonBody(req), key)); return true; }
  return false;
}

module.exports = { balanceRoutes };
