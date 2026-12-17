'use strict';
// WS0 foundation for agents hiring agents (docs/specs/Agents-Hiring-Agents-v1-Build-Contract.md §10).
// Proves the shared wiring that WS1–WS6 build on: capabilities stay local-only,
// every new store method exists with its final name, stubs fail safely, the
// allowlist names resolve, and an existing settings save keeps negotiation rules.
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { createSqliteRepository } = require('../src/repository.cjs');
const { createApplication } = require('../src/service.cjs');
const { composeIdentity } = require('../src/compose.cjs');
const { environmentCapabilities } = require('../src/capabilities.cjs');
const { BUYER_AGENT_COMMANDS } = require('../src/agent-connections.cjs');

const NEW_METHODS = ['balance', 'openTestBalance', 'mandates', 'mandate', 'createMandate', 'updateMandate', 'setMandateStatus', 'mandateApprovals', 'decideMandateApproval', 'acceptOffer', 'aiActivity', 'receipt', 'counterOffer', 'negotiations', 'respondToCounter', 'sellerNegotiationRules', 'setNegotiationRules', 'buyerPrincipal', 'registerOAuthClient', 'oauthAuthorizeInfo', 'approveAgentConnection', 'denyAgentConnection', 'exchangeOAuthToken', 'agentConnections', 'revokeAgentConnection'];

function setup(t, options = {}) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const repository = createSqliteRepository(db);
  const principal = { user: { id: randomUUID(), name: 'Principal' }, memberships: [{ id: randomUUID(), role: 'owner' }] };
  const builder = { user: { id: randomUUID(), name: 'Builder' }, memberships: [{ id: randomUUID(), role: 'owner' }] };
  const app = createApplication({ repository, localExecution: true, ...options });
  return { app, repository, principal, builder };
}

test('test balance and AI buyers are local-only capabilities, off on the pilot', () => {
  const local = environmentCapabilities({ localExecution: true });
  assert.equal(local.testBalance, true);
  assert.equal(local.agentBuyers, true);
  const pilot = environmentCapabilities({ pilotConnections: true, pilotUnpaidExecution: true });
  assert.equal(pilot.testBalance, false);
  assert.equal(pilot.agentBuyers, false);
  assert.equal(environmentCapabilities({}).agentBuyers, false);
});

test('features report the capabilities, so the web app and the routes can gate on them', t => {
  assert.equal(setup(t).app.features.agentBuyers, true);
  assert.equal(setup(t).app.features.testBalance, true);
  const off = setup(t, { localExecution: false }).app.features;
  assert.equal(off.agentBuyers, false);
  assert.equal(off.testBalance, false);
});

test('every new store method exists with its final name and is composed into the store', t => {
  const { app } = setup(t);
  const store = composeIdentity({}, app);
  for (const name of NEW_METHODS) {
    assert.equal(typeof app[name], 'function', `application.${name}`);
    assert.equal(store[name], app[name], `store.${name}`);
  }
  // Hooks stay internal: they are never store methods.
  for (const hook of ['checkFunds', 'placeHold', 'syncHold', 'checkHire', 'checkReview', 'lockAndConsume', 'checkAction', 'offerTtlMs', 'openOffer', 'visibleTo', 'assertAiAction', 'selectWithin', 'authorizeWithin']) {
    assert.equal(store[hook], undefined, hook);
  }
});

// Each workstream deletes its own commands from this test when it replaces the stub;
// integration removes the test once `grep -rn NOT_IMPLEMENTED services packages` is empty.
test('stub commands fail safely until their workstream lands', async t => {
  const { app, principal } = setup(t);
  // WS2 replaced its stubs (mandates.cjs); WS3 its (negotiation.test.cjs); WS4 the OAuth and connection commands.
  const ws2 = require('../src/mandates.cjs').COMMANDS;
  const WS4 = ['buyerPrincipal', 'registerOAuthClient', 'oauthAuthorizeInfo', 'approveAgentConnection', 'denyAgentConnection', 'exchangeOAuthToken', 'agentConnections', 'revokeAgentConnection'];
  const built = ['balance', 'openTestBalance', 'counterOffer', 'negotiations', 'respondToCounter', 'sellerNegotiationRules', 'setNegotiationRules', ...ws2, ...WS4];
  for (const name of NEW_METHODS.filter(name => !built.includes(name))) {
    await assert.rejects(app[name](principal, {}, randomUUID()), { status: 501, code: 'NOT_IMPLEMENTED' }, name);
  }
  // An invalid token mints no AI actor.
  await assert.rejects(app.buyerPrincipal(`rba_${randomUUID()}.secret`), { status: 401, code: 'TOKEN_INVALID' });
  // The balance is a labelled, virtual test-money grant; nothing is stored.
  assert.deepEqual(await app.balance(principal), { testMoney: true, currency: 'USD', grantedMinor: 20000, heldMinor: 0, settledMinor: 0, availableMinor: 20000, version: 0 });
  await assert.rejects(app.balance({ user: null }), { status: 403, code: 'FORBIDDEN' });
  await assert.rejects(app.balance({ ...principal, recoveryRequired: true }), { status: 403, code: 'FORBIDDEN' });
});

test('every allowlisted buyer command resolves to a real store method, in both naming columns', t => {
  const { app } = setup(t);
  assert.equal(BUYER_AGENT_COMMANDS.length, 16);
  assert.ok(Object.isFrozen(BUYER_AGENT_COMMANDS) && BUYER_AGENT_COMMANDS.every(Object.isFrozen));
  for (const { local, managed } of BUYER_AGENT_COMMANDS) {
    const [scope, method] = managed.includes('.') ? managed.split('.') : [null, managed];
    const fn = scope ? app[scope][method] : app[method];
    assert.equal(typeof fn, 'function', managed);
    assert.equal(local, method, `${managed} is called "${local}" by the local guard`);
  }
  // The AI never reaches approvals, mandate edits, budgets, connections or payments.
  const managedNames = BUYER_AGENT_COMMANDS.map(entry => entry.managed);
  for (const forbidden of ['decideMandateApproval', 'updateMandate', 'setMandateStatus', 'createMandate', 'configureBudget', 'decideApproval', 'setNegotiationRules', 'approveAgentConnection', 'revokeAgentConnection', 'openTestBalance', 'authorizeLocal', 'marketplace.buyPackage', 'marketplace.accept', 'sandboxPayment']) {
    assert.ok(!managedNames.includes(forbidden), forbidden);
  }
});

test('test-money work cannot start where the capability is off', async t => {
  const { app, principal } = setup(t, { localExecution: false });
  await assert.rejects(app.authorizeLocal(principal, randomUUID(), { expectedVersion: 1, mode: 'test-balance' }, randomUUID()), { status: 403, code: 'LOCAL_EXECUTION_DISABLED' });
  await assert.rejects(app.authorizeLocal(principal, randomUUID(), { expectedVersion: 1, mode: 'real-money' }, randomUUID()), { status: 400, code: 'INVALID_MODE' });
});

test('saving agent settings keeps the seller’s negotiation rules (§2.10)', async t => {
  const { app, repository, builder } = setup(t);
  const { agentId } = await app.marketplace.addAgent(builder, { name: 'Cleaner', purpose: 'Clean CSV files', kind: 'general', integration: 'api', capabilities: [{ categoryId: 'data-cleanup', task: 'Clean CSV' }] }, randomUUID());
  const rules = { floorMinor: 2200, maxDiscountPct: 30, autoAcceptMinor: null, offerTtlMinutes: 10, acceptAiBuyers: true };
  await repository.transaction('fixture', async repo => {
    const agent = await repo.get('agent', agentId, true);
    agent.rules.negotiation = rules;
    await repo.save('agent', agent);
  });
  await app.marketplace.configure(builder, agentId, { expectedVersion: 1, integration: 'api', setupStage: 3, automaticRequested: true, minimumPayout: 500, concurrency: 2 }, randomUUID());
  const saved = await repository.read(repo => repo.get('agent', agentId));
  assert.deepEqual(saved.rules.negotiation, rules);
  assert.equal(saved.rules.minimumPayout, 500, 'the settings themselves still changed');
  // An agent that never had rules doesn't gain an empty rules object.
  const other = await app.marketplace.addAgent(builder, { name: 'Other', purpose: 'Other work', kind: 'general', integration: 'api', capabilities: [{ categoryId: 'data-cleanup', task: 'Clean CSV' }] }, randomUUID());
  await app.marketplace.configure(builder, other.agentId, { expectedVersion: 1, integration: 'api', setupStage: 3, automaticRequested: false, minimumPayout: 100, concurrency: 1 }, randomUUID());
  assert.equal(Object.hasOwn((await repository.read(repo => repo.get('agent', other.agentId))).rules, 'negotiation'), false);
});
