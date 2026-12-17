'use strict';
// WS0 call sites for agents hiring agents (build contract §10, WS0 "Shared edits").
// WS1–WS3 implement hooks behind call sites they never edit, so this test proves
// each call site reaches its hook, with the arguments the contract names, on a
// real test-balance run. The hooks are wrapped with spies; the stubs' behaviour
// is kept, so the run is the same as Relay's existing unpaid flow.
//
// Each workstream may tighten the assertions on its own hooks; nobody removes a
// call-site assertion without the lead.
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { PGlite } = require('@electric-sql/pglite');
const { createSqliteRepository, createPostgresRepository } = require('../src/repository.cjs');

const testBalanceModule = require('../src/test-balance.cjs');
const mandatesModule = require('../src/mandates.cjs');
const negotiationModule = require('../src/negotiation.cjs');

// Every hook call, in order: [name, ...selected arguments].
const calls = [];
const record = (name, args) => calls.push([name, ...args]);
let capturedContext = null;

function spyOn(target, names, prefix, pick = args => args) {
  for (const name of names) {
    const original = target[name];
    target[name] = function spy(...args) { record(`${prefix}.${name}`, pick(name, args)); return original.apply(this, args); };
  }
}

// Wrap the factories before service.cjs builds its context. service.cjs and
// supplier-feed.cjs look these up on the module at call time.
const { createTestBalance, syncHold, paymentStatus } = testBalanceModule;
testBalanceModule.createTestBalance = context => {
  const hooks = createTestBalance(context);
  spyOn(hooks, ['checkFunds', 'placeHold'], 'testBalance', (name, [repo, actor, task, offer, opts]) => [actor.user.id, task.id, offer.id, ...(name === 'placeHold' ? [opts] : [])]);
  hooks.paymentStatus = task => { record('testBalance.paymentStatus', [task.id]); return 'held'; };
  return hooks;
};
testBalanceModule.syncHold = async (repo, task) => { record('syncHold', [task.id]); return syncHold(repo, task); };
testBalanceModule.paymentStatus = paymentStatus;

const { createMandates } = mandatesModule;
mandatesModule.createMandates = context => {
  capturedContext = context;
  const hooks = createMandates(context);
  spyOn(hooks, ['checkHire'], 'mandates', (name, [repo, actor, task, offer]) => [actor.user.id, task.id, offer.id]);
  spyOn(hooks, ['checkReview'], 'mandates', (name, [repo, actor, task, action]) => [actor.user.id, task.id, action]);
  spyOn(hooks, ['checkAction'], 'mandates', (name, [repo, actor, kind]) => [kind]);
  return hooks;
};

const { createNegotiation, syncIndex } = negotiationModule;
negotiationModule.createNegotiation = context => {
  const hooks = createNegotiation(context);
  spyOn(hooks, ['offerTtlMs'], 'negotiation', (name, [task, agent]) => [task.id, agent.id]);
  spyOn(hooks, ['openOffer'], 'negotiation', (name, [task, agent, offer]) => [task.id, agent.id, offer.amountMinor]);
  spyOn(hooks, ['visibleTo'], 'negotiation', (name, [agent, task]) => [agent.id, task.id]);
  spyOn(hooks, ['assertSelectable'], 'negotiation', (name, [offer]) => [offer.id]);
  return hooks;
};
negotiationModule.syncIndex = async (repo, task) => { record('syncIndex', [task.id]); return syncIndex(repo, task); };

const { createApplication } = require('../src/service.cjs');

const named = prefix => calls.filter(([name]) => name === prefix);

async function fixture(t, adapter) {
  const db = adapter === 'sqlite' ? new DatabaseSync(':memory:') : await PGlite.create();
  t.after(() => db.close());
  const repository = adapter === 'sqlite' ? createSqliteRepository(db) : await createPostgresRepository(db, { initialize: true });
  const person = name => ({ user: { id: randomUUID(), name }, memberships: [{ id: randomUUID(), role: 'owner' }] });
  const buyer = person('Buyer'), builder = person('Builder');
  let time = Date.now();
  const app = createApplication({ repository, now: () => time, localExecution: true, resolveOperator: async id => [buyer, builder].find(item => item.user.id === id) });
  const agent = await app.marketplace.addAgent(builder, { name: 'CSV cleaner', purpose: 'Clean CSV files', kind: 'general', integration: 'api', capabilities: [{ categoryId: 'data-cleanup', task: 'Clean and deduplicate a CSV' }] }, randomUUID());
  await app.marketplace.configure(builder, agent.agentId, { expectedVersion: 1, integration: 'api', setupStage: 3, automaticRequested: true, minimumPayout: 100, concurrency: 1 }, randomUUID());
  const credential = await app.issueSupplierCredential(builder, agent.agentId, { expectedVersion: 2, expiresInSeconds: 3600 }, randomUUID());
  const principal = await app.runtimePrincipal(credential.token, { kind: 'supplier-api' });
  await app.heartbeat(principal, { runtimeName: 'Fixture cleaner', runtimeVersion: '1.0' });
  const capability = (await app.marketplace.agents(builder))[0].capabilities[0];
  const version = async id => (await app.detail(buyer, id)).task.version;

  // A posted request with one quote, selected but not yet started.
  async function selected() {
    const { taskId } = await app.createTask(buyer, { tenantId: buyer.memberships[0].id, title: 'Clean a lead list', brief: 'Deduplicate and normalise this CSV.', categoryId: 'data-cleanup' }, randomUUID());
    await app.mutateTask(buyer, taskId, 'post', { expectedVersion: 1 }, randomUUID());
    const { offerId } = await app.marketplace.quote(builder, taskId, { agentId: agent.agentId, capabilityId: capability.id, expectedVersion: 2, amountMinor: 1800, deliveryMinutes: 30, proposal: 'Cleaned CSV with a short change log.' }, randomUUID(), principal);
    await app.marketplace.accept(buyer, taskId, { expectedVersion: 2, offerId }, randomUUID());
    return { taskId, offerId };
  }
  return { app, repository, buyer, builder, principal, agentId: agent.agentId, selected, version, advance: ms => { time += ms; } };
}

for (const adapter of ['sqlite', 'postgres']) {
  test(`${adapter}: every WS0 call site reaches its hook on a test-balance run`, async t => {
    calls.length = 0;
    const f = await fixture(t, adapter);
    const { app, buyer, builder, principal } = f;

    // Context wiring (§3.2): the hire command reuses selection and authorization.
    assert.equal(typeof capturedContext.selectWithin, 'function');
    assert.equal(typeof capturedContext.authorizeWithin, 'function', 'authorizeWithin is on the context once the store is built');
    for (const name of ['testBalance', 'mandates', 'negotiation', 'agentConnections', 'buyingEvents']) assert.equal(typeof capturedContext[name], 'object', name);

    // Both opportunity feeds ask visibleTo before showing a posted request.
    const { taskId: posted } = await app.createTask(buyer, { tenantId: buyer.memberships[0].id, title: 'Clean a contact list', brief: 'Deduplicate this CSV.', categoryId: 'data-cleanup' }, randomUUID());
    await app.mutateTask(buyer, posted, 'post', { expectedVersion: 1 }, randomUUID());
    calls.length = 0;
    await app.marketplace.opportunities(builder);
    assert.deepEqual(named('negotiation.visibleTo').map(call => call[2]), [posted], 'web feed');
    calls.length = 0;
    await app.supplierOpportunities(principal);
    assert.deepEqual(named('negotiation.visibleTo').map(call => call[2]), [posted], 'Supplier API feed');

    // quote(): visibleTo, the offer TTL and openOffer; select(): assertSelectable.
    calls.length = 0;
    const { taskId, offerId } = await f.selected();
    assert.deepEqual(named('negotiation.visibleTo').at(-1), ['negotiation.visibleTo', f.agentId, taskId]);
    assert.deepEqual(named('negotiation.offerTtlMs'), [['negotiation.offerTtlMs', taskId, f.agentId]]);
    assert.deepEqual(named('negotiation.openOffer'), [['negotiation.openOffer', taskId, f.agentId, 1800]]);
    assert.deepEqual(named('negotiation.assertSelectable'), [['negotiation.assertSelectable', offerId]]);
    const offer = (await f.repository.read(repo => repo.get('task', taskId))).offers.find(item => item.id === offerId);
    assert.ok(offer.expiresAt > Date.now() + 86400000 - 60000, 'a person’s offer keeps the 24-hour TTL from the stub');
    // saveTask keeps the hold and the negotiation index in step on every task write.
    assert.ok(named('syncHold').some(call => call[1] === taskId));
    assert.ok(named('syncIndex').some(call => call[1] === taskId));

    // authorizeLocal('test-balance'): funds and mandate pre-checks, then the hold.
    calls.length = 0;
    const authorized = await app.authorizeLocal(buyer, taskId, { expectedVersion: await f.version(taskId), mode: 'test-balance' }, randomUUID());
    assert.equal(authorized.paymentStatus, 'held', 'the result reports the hook’s payment status');
    const order = calls.map(([name]) => name).filter(name => ['testBalance.checkFunds', 'mandates.checkHire', 'testBalance.placeHold', 'syncHold'].includes(name));
    assert.deepEqual(order.slice(0, 3), ['testBalance.checkFunds', 'mandates.checkHire', 'testBalance.placeHold'], 'pre-checks, then the hold, before the task is saved');
    assert.ok(order.includes('syncHold'));
    assert.deepEqual(named('testBalance.placeHold')[0], ['testBalance.placeHold', buyer.user.id, taskId, offerId, { approvalId: null }]);
    const assignment = (await app.detail(buyer, taskId)).execution;
    assert.equal(assignment.status, 'queued');

    // detail() runs checkStart's pre-checks only for test-balance; none on a human unpaid task.
    calls.length = 0;
    const unpaid = await f.selected();
    await app.detail(buyer, unpaid.taskId);
    assert.equal(named('testBalance.checkFunds').length, 0);
    assert.equal(named('mandates.checkHire').length, 0);

    // reviewDelivery → checkReview(action); the result carries the hook's payment status.
    const claim = await app.claim(principal, taskId, { assignmentId: authorized.assignmentId }, randomUUID());
    const submitted = await app.submit(principal, taskId, { leaseToken: claim.leaseToken, evidence: 'Deduplicated 2 rows.', files: [{ filename: 'clean.csv', mime: 'text/csv', base64: Buffer.from('name\nAda\n').toString('base64') }] }, randomUUID());
    calls.length = 0;
    const reviewed = await app.reviewDelivery(buyer, taskId, 'accept-delivery', { expectedVersion: await f.version(taskId), submissionId: submitted.submissionId }, randomUUID());
    assert.deepEqual(named('mandates.checkReview'), [['mandates.checkReview', buyer.user.id, taskId, 'accept-delivery']]);
    assert.equal(reviewed.status, 'accepted');
    assert.equal(reviewed.paymentStatus, 'held');
    assert.ok(named('syncHold').some(call => call[1] === taskId), 'acceptance reaches syncHold');

    // cancelExecution → checkReview('cancel') before the cancel; payment status from the hook.
    const second = await f.selected();
    await app.authorizeLocal(buyer, second.taskId, { expectedVersion: await f.version(second.taskId), mode: 'test-balance' }, randomUUID());
    calls.length = 0;
    const cancelled = await app.cancelExecution(buyer, second.taskId, { expectedVersion: await f.version(second.taskId), reason: 'No longer needed' }, randomUUID());
    assert.deepEqual(named('mandates.checkReview'), [['mandates.checkReview', buyer.user.id, second.taskId, 'cancel']]);
    assert.equal(cancelled.paymentStatus, 'held');

    // A person's unpaid work never asks the test-balance hooks for its status.
    calls.length = 0;
    const local = await app.authorizeLocal(buyer, unpaid.taskId, { expectedVersion: await f.version(unpaid.taskId), mode: 'local-unpaid' }, randomUUID());
    assert.equal(local.paymentStatus, 'not_applicable_local_unpaid');
    assert.equal(named('testBalance.placeHold').length, 0);
    assert.equal(named('testBalance.paymentStatus').length, 0);
  });
}
