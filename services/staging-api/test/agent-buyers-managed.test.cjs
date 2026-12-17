'use strict';
// Build contract §3.6 and §11: AI buyers are local-only in v1. The managed (hosted)
// adapter refuses any call that carries an AI actor, whatever the method, until the
// founder approves pilot enablement. WS4 extends this in buyer-access.test.cjs.
const test = require('node:test');
const assert = require('node:assert/strict');
const { composeManagedAccess, MANAGED_BUYER_COMMANDS } = require('../src/application-access.cjs');

function fixture() {
  const calls = [];
  const record = name => async (...args) => { calls.push(name); return name; };
  const application = {
    detail: record('detail'),
    createTask: record('createTask'),
    balance: record('balance'),
    heartbeat: record('heartbeat'),
    runtimePrincipal: async () => ({ actor: { user: { id: 'builder' } } }),
    marketplace: { browse: record('marketplace.browse') },
  };
  const refreshActor = async actor => ({ ...actor, scope: 'app' });
  const store = composeManagedAccess({}, application, refreshActor, null);
  return { store, calls };
}
const person = { user: { id: 'principal' }, memberships: [] };
const aiActor = { ...person, agent: { connectionId: 'c', mandateId: 'm', tokenId: 't' } };

test('the managed adapter refuses every call that carries an AI actor', async () => {
  const { store, calls } = fixture();
  for (const call of [
    () => store.detail(aiActor, 'task'),
    () => store.createTask(aiActor, {}, 'key'),
    () => store.balance(aiActor),
    () => store.marketplace.browse(aiActor, {}),
    // INTERNAL methods take a principal whose actor is an AI.
    () => store.heartbeat({ actor: aiActor, agentId: 'a' }, {}),
  ]) {
    await assert.rejects(call(), { status: 403, code: 'AGENT_BUYERS_LOCAL_ONLY' });
  }
  assert.deepEqual(calls, [], 'nothing reached the application');
});

test('people and supplier runtimes are unaffected', async () => {
  const { store, calls } = fixture();
  assert.equal(await store.detail(person, 'task'), 'detail');
  assert.equal(await store.marketplace.browse(person, {}), 'marketplace.browse');
  assert.equal(await store.heartbeat({ actor: person, agentId: 'a' }, {}), 'heartbeat');
  assert.deepEqual(calls, ['detail', 'marketplace.browse', 'heartbeat']);
});

test('the managed allowlist column is kept for pilot enablement', () => {
  assert.ok(MANAGED_BUYER_COMMANDS.has('marketplace.browse'));
  assert.ok(MANAGED_BUYER_COMMANDS.has('acceptOffer'));
  assert.ok(!MANAGED_BUYER_COMMANDS.has('browse'), 'managed names are qualified');
  assert.ok(!MANAGED_BUYER_COMMANDS.has('decideMandateApproval'));
});
