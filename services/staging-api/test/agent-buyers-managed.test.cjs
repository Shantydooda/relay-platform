'use strict';
// Build contract §3.6 and §11. Where AI buyers are off, the managed (hosted)
// adapter refuses any call that carries an AI actor, whatever the method. Where the
// pilot switches them on, the tests below cover the managed buyer branch.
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

// Build contract §11: where AI buyers are on, the managed branch admits the
// allowlist only, re-validates the token by tokenId, re-reads the person's
// memberships, and never mints or refreshes a browser session for the AI.
function enabledFixture({ verify = async () => true, memberships = async () => [{ id: 'tenant', role: 'owner', company: false }] } = {}) {
  const calls = [], refreshed = [], verified = [];
  const record = name => async (actor, ...args) => { calls.push({ name, actor, args }); return name; };
  const application = {
    features: { agentBuyers: true },
    verifyAgentActor: async actor => { verified.push(actor.agent.tokenId); return verify(actor); },
    detail: record('detail'), balance: record('balance'), createMandate: record('createMandate'), heartbeat: record('heartbeat'),
    marketplace: { browse: record('marketplace.browse'), offers: record('marketplace.offers') },
  };
  const refreshActor = async actor => { refreshed.push(actor); return { ...actor, scope: 'app' }; };
  const store = composeManagedAccess({}, application, refreshActor, null, { resolveMemberships: memberships });
  return { store, calls, refreshed, verified };
}

test('AI buyers on: allowlisted calls run with a re-validated actor, never through refreshActor', async () => {
  const { store, calls, refreshed, verified } = enabledFixture();
  const forged = { ...aiActor, user: { id: 'principal', name: 'P', email: 'leak@example.com' }, memberships: [{ id: 'someone-elses', role: 'owner' }], csrf: 'x', access: 'y', scope: 'recovery' };
  assert.equal(await store.detail(forged, 'task'), 'detail');
  assert.equal(await store.marketplace.browse(forged, {}), 'marketplace.browse');
  assert.deepEqual(refreshed, [], 'no browser session for an AI');
  assert.deepEqual(verified, ['t', 't'], 'the token is re-checked on every call');
  const actor = calls[0].actor;
  assert.deepEqual(actor.memberships, [{ id: 'tenant', role: 'owner', company: false }], 'memberships come from the authority, not the caller');
  assert.deepEqual(Object.keys(actor).sort(), ['agent', 'memberships', 'recoveryRequired', 'scope', 'user']);
  assert.deepEqual(actor.user, { id: 'principal', name: 'P' });
  assert.equal(actor.scope, 'app');
  assert.ok(Object.isFrozen(actor) && Object.isFrozen(actor.agent));
});

test('AI buyers on: anything outside the allowlist, or an AI inside an internal principal, is refused', async () => {
  const { store, calls } = enabledFixture();
  await assert.rejects(store.createMandate(aiActor, {}, 'k'), { status: 403, code: 'AI_ACTION_UNAVAILABLE' });
  await assert.rejects(store.heartbeat({ actor: aiActor, agentId: 'a' }, {}), { status: 403, code: 'AI_ACTION_UNAVAILABLE' });
  await assert.rejects(store.detail({ ...aiActor, onBehalfOf: { id: 'org' } }, 'task'), { status: 403 });
  assert.deepEqual(calls, []);
});

test('AI buyers on: a stale token or a person without access stops the AI', async () => {
  const stale = enabledFixture({ verify: async () => { const error = new Error('gone'); error.status = 401; error.code = 'TOKEN_INVALID'; throw error; } });
  await assert.rejects(stale.store.balance(aiActor), { status: 401, code: 'TOKEN_INVALID' });
  const gone = enabledFixture({ memberships: async () => { const error = new Error('x'); error.code = 'OPERATOR_UNAVAILABLE'; throw error; } });
  await assert.rejects(gone.store.balance(aiActor), { status: 401, code: 'CONNECTION_REVOKED' });
  const empty = enabledFixture({ memberships: async () => [] });
  await assert.rejects(empty.store.balance(aiActor), { status: 401, code: 'CONNECTION_REVOKED' });
  assert.deepEqual([...stale.calls, ...gone.calls, ...empty.calls], []);
});

test('without a membership resolver the managed adapter still refuses every AI (v1 behaviour)', async () => {
  const application = { features: { agentBuyers: true }, verifyAgentActor: async () => true, balance: async () => 'balance' };
  const store = composeManagedAccess({}, application, async actor => actor, null);
  await assert.rejects(store.balance(aiActor), { status: 403, code: 'AGENT_BUYERS_LOCAL_ONLY' });
});
