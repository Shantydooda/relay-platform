'use strict';
// WS4: the managed (hosted) adapter fails closed for AI buyers in v1 (build contract
// §3.6, §11). Against the real application: every method, including every
// marketplace method, refuses an AI actor before reaching the application, and the
// OAuth and buyer-token methods authorize themselves (INTERNAL), never through a
// browser session refresh.
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { createSqliteRepository } = require('../../application/src/repository.cjs');
const { createApplication } = require('../../application/src/service.cjs');
const { composeManagedAccess, MANAGED_BUYER_COMMANDS } = require('../src/application-access.cjs');
const { BUYER_AGENT_COMMANDS } = require('../../application/src/agent-connections.cjs');

function managed(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const repository = createSqliteRepository(db);
  const application = createApplication({ repository, localExecution: true });
  const refreshed = [];
  const refreshActor = async actor => { refreshed.push(actor?.user?.id || null); return { ...actor, scope: 'app' }; };
  return { store: composeManagedAccess({}, application, refreshActor, null), application, refreshed };
}
const person = { user: { id: randomUUID(), name: 'Principal' }, memberships: [] };
const ai = { ...person, agent: Object.freeze({ connectionId: randomUUID(), mandateId: randomUUID(), tokenId: randomUUID(), scopes: ['buy'] }) };

test('every managed method refuses an AI actor, allowlisted or not', async t => {
  const { store, refreshed } = managed(t);
  const methods = [
    ...Object.entries(store).filter(([, fn]) => typeof fn === 'function').map(([name, fn]) => [name, fn]),
    ...Object.entries(store.marketplace).filter(([, fn]) => typeof fn === 'function').map(([name, fn]) => [`marketplace.${name}`, fn]),
  ];
  assert.ok(methods.length > 100, 'the whole surface is checked');
  for (const [name, fn] of methods) {
    await assert.rejects(Promise.resolve().then(() => fn(ai, randomUUID(), {}, randomUUID())), { status: 403, code: 'AGENT_BUYERS_LOCAL_ONLY' }, name);
  }
  // Every allowlisted name is among them (fail closed even for the buyer's own commands).
  for (const { managed: name } of BUYER_AGENT_COMMANDS) assert.ok(methods.some(([method]) => method === name), name);
  assert.deepEqual(refreshed, [], 'nothing reached the session refresh or the application');
});

test('OAuth and buyer-token methods are INTERNAL: they authorize themselves, not a browser session', async t => {
  const { store, refreshed } = managed(t);
  await assert.rejects(store.buyerPrincipal(`rba_${randomUUID()}.${'a'.repeat(43)}`), { status: 401, code: 'TOKEN_INVALID' });
  const client = await store.registerOAuthClient({ redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] }, '203.0.113.9');
  assert.equal(client.token_endpoint_auth_method, 'none');
  await assert.rejects(store.exchangeOAuthToken({ grant_type: 'refresh_token', refresh_token: 'rbr_x' }), { status: 400, code: 'invalid_grant' });
  assert.deepEqual(refreshed, [], 'no session refresh for INTERNAL methods');
  // Principal methods still go through the session refresh.
  assert.ok(Array.isArray(await store.agentConnections(person)));
  assert.deepEqual(refreshed, [person.user.id]);
  assert.ok(MANAGED_BUYER_COMMANDS.has('marketplace.offers') && !MANAGED_BUYER_COMMANDS.has('offers'));
});
