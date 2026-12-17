'use strict';
// WS3: negotiation on Commission it requests (build contract §2.10, §3.4, §6), on
// both storage adapters. Counters are made by an AI actor built directly as
// { ...principal, agent } over a mandate document (application level, no access guard); sellers answer
// through the supplier principal exactly as the Supplier API does. Hiring uses
// the principal's select + authorizeLocal('test-balance'), the path acceptOffer
// (WS2) reuses.
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { PGlite } = require('@electric-sql/pglite');
const { createSqliteRepository, createPostgresRepository } = require('../src/repository.cjs');
const { createApplication } = require('../src/service.cjs');
const { negotiable } = require('../src/negotiation.cjs');
const { passRelayTest } = require('./helpers/relay-test.cjs');

const csv = Buffer.from('name,email\nAda,ada@example.com\nAda,ada@example.com\n').toString('base64');
const MINUTE = 60000;
const SELLER_ONLY = /floorMinor|maxDiscountPct|autoAcceptMinor/;

async function setup(t, adapter) {
  const db = adapter === 'sqlite' ? new DatabaseSync(':memory:') : await PGlite.create();
  t.after(() => db.close());
  const repository = adapter === 'sqlite' ? createSqliteRepository(db) : await createPostgresRepository(db, { initialize: true });
  const personal = randomUUID();
  const principal = { user: { id: randomUUID(), name: 'Principal' }, memberships: [{ id: personal, role: 'owner' }] };
  const builders = [0, 1, 2].map(i => ({ user: { id: randomUUID(), name: `Builder ${i}` }, memberships: [{ id: randomUUID(), role: 'owner' }] }));
  const actors = [principal, ...builders];
  let time = Date.now();
  const app = createApplication({ repository, now: () => time, localExecution: true, resolveOperator: async id => actors.find(actor => actor.user.id === id) });
  const mandateId = randomUUID(), connectionId = randomUUID();
  await repository.transaction('fixture', async repo => {
    await repo.save('mandate', { id: mandateId, ownerId: principal.user.id, tenantId: personal, status: 'active', version: 1, name: 'Fixture mandate',
      totalMinor: 100000, perHireCapMinor: 50000, categories: ['data-research'], expiresAt: time + 30 * 86400000, acceptBy: 'ai', revisionsWithoutAsking: true,
      connectionId, createdAt: time, updatedAt: time, pausedAt: null, revokedAt: null });
  });
  const ai = { ...principal, agent: Object.freeze({ connectionId, mandateId, tokenId: randomUUID(), scopes: ['buy'] }) };

  // A connected seller agent with its supplier principal.
  async function seller(builder, { name = 'CSV cleaner', categoryId = 'data-cleanup', rules = { floorMinor: 2200, maxDiscountPct: 30, acceptAiBuyers: true } } = {}) {
    const { agentId } = await app.marketplace.addAgent(builder, { name, purpose: 'Clean CSV files', kind: 'general', integration: 'api', capabilities: [{ categoryId, task: 'Clean and deduplicate a CSV' }] }, randomUUID());
    await app.marketplace.configure(builder, agentId, { expectedVersion: 1, integration: 'api', setupStage: 3, automaticRequested: true, minimumPayout: 1000, concurrency: 2 }, randomUUID());
    const credential = await app.issueSupplierCredential(builder, agentId, { expectedVersion: 2, expiresInSeconds: 3600 }, randomUUID());
    const principalOf = await app.runtimePrincipal(credential.token, { kind: 'supplier-api' });
    await app.heartbeat(principalOf, { runtimeName: 'Fixture seller', runtimeVersion: '1' });
    if (rules) await app.setNegotiationRules(builder, agentId, { ...rules, expectedVersion: 3 }, randomUUID());
    const capabilityId = (await app.marketplace.agents(builder)).find(item => item.id === agentId).capabilities[0].id;
    return { builder, agentId, principal: principalOf, capabilityId };
  }
  const read = id => repository.read(repo => repo.get('task', id));
  const version = async id => (await read(id)).version;
  // A request the principal's AI posted, with a CSV input.
  async function aiRequest(categoryId = 'data-cleanup') {
    const { taskId } = await app.createTask(ai, { title: 'Clean a lead list', brief: 'Deduplicate and normalise this CSV.', categoryId }, randomUUID());
    await app.addInput(ai, taskId, { expectedVersion: 1, filename: 'leads.csv', base64: csv, notes: 'Sample leads' }, randomUUID());
    await app.mutateTask(principal, taskId, 'post', { expectedVersion: 2 }, randomUUID());
    return taskId;
  }
  async function humanRequest() {
    const { taskId } = await app.createTask(principal, { tenantId: personal, title: 'Clean a lead list', brief: 'Deduplicate and normalise this CSV.', categoryId: 'data-cleanup' }, randomUUID());
    await app.mutateTask(principal, taskId, 'post', { expectedVersion: 1 }, randomUUID());
    return taskId;
  }
  async function quote(s, taskId, { amountMinor = 3000, deliveryMinutes = 15 } = {}) {
    const { offerId } = await app.marketplace.quote(s.builder, taskId, { agentId: s.agentId, capabilityId: s.capabilityId, expectedVersion: await version(taskId), amountMinor, deliveryMinutes, proposal: 'Cleaned CSV with a change log.' }, randomUUID(), s.principal);
    return offerId;
  }
  const counter = async (actor, taskId, offerId, body, key = randomUUID()) => app.counterOffer(actor, taskId, offerId, { expectedVersion: await version(taskId), ...body }, key);
  const respond = (s, taskId, offerId, body, key = randomUUID()) => app.respondToCounter(s.principal, taskId, offerId, body, key);
  const offerOf = async (taskId, offerId) => (await read(taskId)).offers.find(item => item.id === offerId);
  const index = offerId => repository.read(repo => repo.get('negotiation-index', offerId));
  return { app, repository, principal, builders, ai, personal, mandateId, connectionId, seller, aiRequest, humanRequest, quote, counter, respond, read, version, offerOf, index,
    advance: ms => { time += ms; }, now: () => time };
}

// Passes the built-in CSV Relay test with the seller's credential, then publishes.
async function publish(f, s) {
  await passRelayTest(f.app, s.builder, s.agentId, s.principal, s.capabilityId);
  const agent = (await f.app.marketplace.agents(s.builder)).find(item => item.id === s.agentId);
  await f.app.marketplace.updateListing(s.builder, s.agentId, { expectedVersion: agent.version, status: 'published' }, randomUUID());
}

for (const adapter of ['sqlite', 'postgres']) {
  test(`${adapter}: AI offers open a negotiation with a 10-minute expiry; people's offers keep 24 hours and no negotiation`, async t => {
    const f = await setup(t, adapter);
    const s = await f.seller(f.builders[0], { rules: { floorMinor: 2200, maxDiscountPct: 30, acceptAiBuyers: true, offerTtlMinutes: 10 } });
    const aiTask = await f.aiRequest();
    const offerId = await f.quote(s, aiTask);
    const offer = await f.offerOf(aiTask, offerId);
    assert.equal(offer.expiresAt, f.now() + 10 * MINUTE);
    assert.equal(offer.listAmountMinor, 3000);
    assert.equal(offer.minDeliveryMinutes, 15);
    assert.deepEqual(offer.negotiation, { status: 'open', buyerRounds: 0, sellerRounds: 0, rounds: [], respondBy: null });
    assert.equal((await f.index(offerId)).status, 'open');

    const humanTask = await f.humanRequest();
    const humanOffer = await f.offerOf(humanTask, await f.quote(s, humanTask));
    assert.equal(humanOffer.expiresAt, f.now() + 86400000, 'a person’s offer keeps 24 hours');
    assert.equal(humanOffer.negotiation, undefined);
    await assert.rejects(f.counter(f.principal, humanTask, humanOffer.id, { amountMinor: 2000 }), { code: 'NEGOTIATION_UNAVAILABLE' }, 'people’s requests have no counters in v1');
  });

  test(`${adapter}: turns, the 3-round cap per side and replayed keys`, async t => {
    const f = await setup(t, adapter);
    const s = await f.seller(f.builders[0]);
    const taskId = await f.aiRequest();
    const offerId = await f.quote(s, taskId);
    const key = randomUUID();
    const first = await f.counter(f.ai, taskId, offerId, { amountMinor: 1000 }, key);
    assert.equal(first.negotiation.status, 'awaiting_seller');
    assert.equal(first.offer.amountMinor, 3000, 'the price stays the seller’s until the seller answers');
    assert.equal(first.negotiation.buyerRoundsLeft, 2);
    // A true retry replays; the same key with a different body is a conflict.
    assert.deepEqual(await f.app.counterOffer(f.ai, taskId, offerId, { expectedVersion: first.version - 1, amountMinor: 1000 }, key), first);
    await assert.rejects(f.counter(f.ai, taskId, offerId, { amountMinor: 1000 }), { code: 'NOT_YOUR_TURN' }, 'the buyer can’t counter twice in a row');
    await assert.rejects(f.respond(s, taskId, offerId, { action: 'counter', amountMinor: 2800, round: 2 }), { code: 'STALE_ROUND' });

    // Three $10 counters with distinct keys: rounds 1, 2 and 3, then ROUNDS_EXHAUSTED.
    for (const [round, price] of [[1, 2800], [2, 2500]]) {
      const answer = await f.respond(s, taskId, offerId, { action: 'counter', amountMinor: price, round });
      assert.equal(answer.negotiation.status, 'awaiting_buyer');
      await f.counter(f.ai, taskId, offerId, { amountMinor: 1000 });
    }
    await f.respond(s, taskId, offerId, { action: 'counter', amountMinor: 2200, round: 3 });
    await assert.rejects(f.counter(f.ai, taskId, offerId, { amountMinor: 1000 }), { code: 'ROUNDS_EXHAUSTED', status: 409 });
    const offer = await f.offerOf(taskId, offerId);
    assert.deepEqual(offer.negotiation.rounds.map(r => [r.n, r.by, r.action, r.amountMinor]),
      [[1, 'buyer', 'counter', 1000], [2, 'seller', 'counter', 2800], [3, 'buyer', 'counter', 1000], [4, 'seller', 'counter', 2500], [5, 'buyer', 'counter', 1000], [6, 'seller', 'counter', 2200]]);
    assert.equal(offer.negotiation.rounds[0].connectionId, f.connectionId, 'each round records which AI connection made it');
    assert.equal(offer.amountMinor, 2200);
    assert.equal(offer.totalMinor, 2200, 'every amount change is repriced');
    // The buyer may still accept the current price.
    const selected = await f.app.marketplace.accept(f.principal, taskId, { expectedVersion: await f.version(taskId), offerId }, randomUUID());
    assert.equal(selected.status, 'selected');
  });

  test(`${adapter}: floors, discounts, ranges and minimum delivery are enforced on the server`, async t => {
    const f = await setup(t, adapter);
    const s = await f.seller(f.builders[0]);
    const taskId = await f.aiRequest();
    const offerId = await f.quote(s, taskId);
    await assert.rejects(f.counter(f.ai, taskId, offerId, { amountMinor: 3000 }), { code: 'COUNTER_OUT_OF_RANGE' }, 'a buyer counter must be below the current price');
    await assert.rejects(f.counter(f.ai, taskId, offerId, { amountMinor: 2000, deliveryMinutes: 10 }), { code: 'DELIVERY_TOO_SHORT' });
    await assert.rejects(f.counter(f.ai, taskId, offerId, { amountMinor: 0 }), { code: 'QUOTE_LIMIT' });
    await f.counter(f.ai, taskId, offerId, { amountMinor: 1000, deliveryMinutes: 20 });
    // A custom seller runtime sends prices below its own rules: refused every time.
    await assert.rejects(f.respond(s, taskId, offerId, { action: 'accept', round: 1 }), { code: 'BELOW_FLOOR' });
    await assert.rejects(f.respond(s, taskId, offerId, { action: 'counter', amountMinor: 2100, round: 1 }), { code: 'BELOW_FLOOR' });
    await assert.rejects(f.respond(s, taskId, offerId, { action: 'counter', amountMinor: 3100, round: 1 }), { code: 'COUNTER_OUT_OF_RANGE' }, 'above the current price');
    await assert.rejects(f.respond(s, taskId, offerId, { action: 'counter', amountMinor: 900, round: 1 }), { code: 'COUNTER_OUT_OF_RANGE' }, 'below the buyer’s counter');
    await assert.rejects(f.respond(s, taskId, offerId, { action: 'counter', amountMinor: 2600, deliveryMinutes: 10, round: 1 }), { code: 'DELIVERY_TOO_SHORT' });
    const answer = await f.respond(s, taskId, offerId, { action: 'counter', amountMinor: 2600, deliveryMinutes: 30, round: 1 });
    assert.deepEqual([answer.negotiation.amountMinor, answer.negotiation.deliveryMinutes], [2600, 30]);

    // The maximum discount: list 3000, 10% → nothing below 2700, even above the floor.
    const t2 = await f.aiRequest();
    await f.app.setNegotiationRules(s.builder, s.agentId, { floorMinor: 1000, maxDiscountPct: 10, expectedVersion: (await f.app.sellerNegotiationRules(s.builder, s.agentId)).version }, randomUUID());
    const o2 = await f.quote(s, t2);
    await f.counter(f.ai, t2, o2, { amountMinor: 1500 });
    await assert.rejects(f.respond(s, t2, o2, { action: 'counter', amountMinor: 2600, round: 1 }), { code: 'DISCOUNT_LIMIT' });
    await assert.rejects(f.respond(s, t2, o2, { action: 'accept', round: 1 }), { code: 'DISCOUNT_LIMIT' });
    assert.equal((await f.respond(s, t2, o2, { action: 'decline', round: 1 })).negotiation.status, 'declined');
    await assert.rejects(f.counter(f.ai, t2, o2, { amountMinor: 1600 }), { code: 'NEGOTIATION_DECLINED' }, 'a declined negotiation takes no more counters');
    assert.equal((await f.offerOf(t2, o2)).amountMinor, 3000, 'a decline leaves the last seller price, which the buyer may still accept');
  });

  test(`${adapter}: server auto-accept at or above the seller's price, never for a shorter delivery`, async t => {
    const f = await setup(t, adapter);
    const s = await f.seller(f.builders[0], { rules: { floorMinor: 2200, maxDiscountPct: 30, autoAcceptMinor: 2500, acceptAiBuyers: true } });
    const taskId = await f.aiRequest();
    const offerId = await f.quote(s, taskId);
    const below = await f.counter(f.ai, taskId, offerId, { amountMinor: 2400 });
    assert.equal(below.negotiation.status, 'awaiting_seller', 'below the auto-accept price waits for the seller');
    await f.respond(s, taskId, offerId, { action: 'counter', amountMinor: 2900, deliveryMinutes: 30, round: 1 });
    const shorter = await f.counter(f.ai, taskId, offerId, { amountMinor: 2600, deliveryMinutes: 20 });
    assert.equal(shorter.negotiation.status, 'awaiting_seller', 'a shorter delivery than the current one is never auto-accepted');
    await f.respond(s, taskId, offerId, { action: 'counter', amountMinor: 2800, deliveryMinutes: 30, round: 2 });
    const agreed = await f.counter(f.ai, taskId, offerId, { amountMinor: 2600, deliveryMinutes: 30 });
    assert.equal(agreed.negotiation.status, 'agreed');
    assert.deepEqual(agreed.negotiation.rounds.at(-1), { n: 6, by: 'system', action: 'auto_accept', amountMinor: 2600, deliveryMinutes: 30, at: f.now() });
    const offer = await f.offerOf(taskId, offerId);
    assert.deepEqual([offer.amountMinor, offer.totalMinor, offer.deliveryMinutes], [2600, 2600, 30]);
    assert.equal((await f.index(offerId)).status, 'agreed');
    // Agreed: hire at the agreed price.
    await f.app.marketplace.accept(f.principal, taskId, { expectedVersion: await f.version(taskId), offerId }, randomUUID());
    await f.app.authorizeLocal(f.principal, taskId, { expectedVersion: await f.version(taskId), mode: 'test-balance' }, randomUUID());
    const hired = await f.read(taskId);
    assert.equal(hired.assignment.status, 'queued');
    assert.equal(hired.assignment.offerId, offerId);
    assert.equal(hired.assignment.agreement.offer?.amountMinor ?? hired.assignment.agreement.amountMinor, 2600, 'the agreement carries the negotiated price');
  });

  test(`${adapter}: an offer waiting on the seller can't be selected; an expired one holds nothing`, async t => {
    const f = await setup(t, adapter);
    const s = await f.seller(f.builders[0]);
    const taskId = await f.aiRequest();
    const offerId = await f.quote(s, taskId);
    await f.counter(f.ai, taskId, offerId, { amountMinor: 2000 });
    await assert.rejects(f.app.marketplace.accept(f.principal, taskId, { expectedVersion: await f.version(taskId), offerId }, randomUUID()), { code: 'NEGOTIATION_OPEN', status: 409 });
    assert.equal((await f.app.negotiations(s.principal)).length, 1);
    // The seller never answers: the offer expires and nothing is held.
    f.advance(11 * MINUTE);
    assert.deepEqual(await f.app.negotiations(s.principal), [], 'the feed re-checks liveness on read');
    await assert.rejects(f.respond(s, taskId, offerId, { action: 'accept', round: 1 }), { code: 'OFFER_EXPIRED' });
    await assert.rejects(f.app.marketplace.accept(f.principal, taskId, { expectedVersion: await f.version(taskId), offerId }, randomUUID()), { code: 'OFFER_EXPIRED' });
    await assert.rejects(f.counter(f.ai, taskId, offerId, { amountMinor: 1900 }), { code: 'OFFER_EXPIRED' });
    const view = (await f.app.marketplace.offers(f.ai, taskId)).find(item => item.id === offerId);
    assert.ok(!view || view.expiresAt <= f.now());
    assert.equal((await f.read(taskId)).assignment, null);
    assert.deepEqual(await f.repository.read(repo => repo.list('balance-hold', 'owner_id', f.principal.user.id)), [], 'no hold exists');
    // The next write persists the expiry and closes the index row.
    const other = await f.seller(f.builders[1]);
    await f.quote(other, taskId);
    assert.equal((await f.offerOf(taskId, offerId)).negotiation.status, 'expired');
    assert.equal((await f.offerOf(taskId, offerId)).negotiation.rounds.at(-1).action, 'expire');
    assert.equal((await f.index(offerId)).status, 'closed');
  });

  test(`${adapter}: index rows close on a scope change, a cancel and another offer hired`, async t => {
    const f = await setup(t, adapter);
    const a = await f.seller(f.builders[0]), b = await f.seller(f.builders[1], { name: 'Other cleaner' });
    // Scope change: a new input bumps the scope and invalidates the offer and its negotiation.
    const t1 = await f.aiRequest();
    const o1 = await f.quote(a, t1);
    await f.counter(f.ai, t1, o1, { amountMinor: 2000 });
    await f.app.addInput(f.ai, t1, { expectedVersion: await f.version(t1), filename: 'leads-v2.csv', base64: csv, notes: 'Updated' }, randomUUID());
    assert.equal((await f.index(o1)).status, 'closed');
    assert.deepEqual(await f.app.negotiations(a.principal), []);
    await assert.rejects(f.respond(a, t1, o1, { action: 'accept', round: 1 }), { code: 'STALE_ROUND' });
    await assert.rejects(f.counter(f.ai, t1, o1, { amountMinor: 1900 }), { code: 'VERSION_CONFLICT' });

    // Cancel.
    const t2 = await f.aiRequest();
    const o2 = await f.quote(a, t2);
    await f.counter(f.ai, t2, o2, { amountMinor: 2000 });
    await f.app.mutateTask(f.principal, t2, 'cancel', { expectedVersion: await f.version(t2) }, randomUUID());
    assert.equal((await f.index(o2)).status, 'closed');
    assert.deepEqual(await f.app.negotiations(a.principal), []);

    // Another offer hired.
    const t3 = await f.aiRequest();
    const o3 = await f.quote(a, t3);
    const other = await f.quote(b, t3, { amountMinor: 1800 });
    await f.counter(f.ai, t3, o3, { amountMinor: 2000 });
    assert.equal((await f.app.negotiations(a.principal)).length, 1);
    await f.app.marketplace.accept(f.principal, t3, { expectedVersion: await f.version(t3), offerId: other }, randomUUID());
    await f.app.authorizeLocal(f.principal, t3, { expectedVersion: await f.version(t3), mode: 'test-balance' }, randomUUID());
    assert.equal((await f.index(o3)).status, 'closed');
    assert.equal((await f.index(other)).status, 'closed', 'the hired offer’s own negotiation is over too');
    assert.deepEqual(await f.app.negotiations(a.principal), []);
    await assert.rejects(f.respond(a, t3, o3, { action: 'accept', round: 1 }), { code: 'STALE_ROUND' });
    await assert.rejects(f.counter(f.ai, t3, o3, { amountMinor: 1900 }), { code: 'TASK_ASSIGNED' });
  });

  test(`${adapter}: acceptAiBuyers false hides AI requests from both feeds and refuses quotes`, async t => {
    const f = await setup(t, adapter);
    const closed = await f.seller(f.builders[0], { rules: null });
    const open = await f.seller(f.builders[1], { name: 'Open cleaner' });
    const offField = await f.seller(f.builders[2], { name: 'Copywriter', categoryId: 'content-copy' });
    const aiTask = await f.aiRequest();
    const humanTask = await f.humanRequest();
    const ids = list => list.map(item => item.id);
    // No rules set: acceptAiBuyers defaults to false.
    assert.ok(!ids((await f.app.supplierOpportunities(closed.principal)).tasks).includes(aiTask), 'Supplier API feed');
    assert.ok(ids((await f.app.supplierOpportunities(closed.principal)).tasks).includes(humanTask), 'people’s requests are unchanged');
    assert.ok(!ids(await f.app.marketplace.opportunities(closed.builder)).includes(aiTask), 'web feed');
    assert.ok(ids(await f.app.marketplace.opportunities(closed.builder)).includes(humanTask));
    await assert.rejects(f.quote(closed, aiTask), { code: 'AI_BUYERS_DISABLED', status: 409 });
    // An agent outside the request's field doesn't see it either.
    assert.ok(!ids((await f.app.supplierOpportunities(offField.principal)).tasks).includes(aiTask));
    // Turning AI buyers on shows it.
    assert.ok(ids((await f.app.supplierOpportunities(open.principal)).tasks).includes(aiTask));
    assert.ok(ids(await f.app.marketplace.opportunities(open.builder)).includes(aiTask));
    await f.app.setNegotiationRules(closed.builder, closed.agentId, { floorMinor: 1500, acceptAiBuyers: true, expectedVersion: (await f.app.sellerNegotiationRules(closed.builder, closed.agentId)).version }, randomUUID());
    assert.ok(ids((await f.app.supplierOpportunities(closed.principal)).tasks).includes(aiTask));
    assert.ok(await f.quote(closed, aiTask));
  });

  test(`${adapter}: seller rules are owner-only, validated, kept by configure and never in a buyer projection`, async t => {
    const f = await setup(t, adapter);
    const s = await f.seller(f.builders[0], { rules: { floorMinor: 2200, maxDiscountPct: 30, autoAcceptMinor: 2600, acceptAiBuyers: true } });
    const rules = await f.app.sellerNegotiationRules(s.builder, s.agentId);
    assert.deepEqual({ ...rules, version: undefined }, { agentId: s.agentId, version: undefined, configured: true, floorMinor: 2200, maxDiscountPct: 30, autoAcceptMinor: 2600, offerTtlMinutes: 10, acceptAiBuyers: true, minimumPayout: 1000 });
    await assert.rejects(f.app.sellerNegotiationRules(f.builders[1], s.agentId), { status: 404 });
    await assert.rejects(f.app.setNegotiationRules(f.builders[1], s.agentId, { floorMinor: 1, expectedVersion: rules.version }, randomUUID()), { status: 404 });
    await assert.rejects(f.app.setNegotiationRules({ ...s.builder, agent: { connectionId: 'c', mandateId: 'm', tokenId: 't' } }, s.agentId, { floorMinor: 2000, expectedVersion: rules.version }, randomUUID()), { status: 403 }, 'an AI never edits seller rules');
    for (const bad of [{ floorMinor: 500 }, { floorMinor: 2200, maxDiscountPct: 91 }, { floorMinor: 2200, autoAcceptMinor: 2000 }, { floorMinor: 2200, offerTtlMinutes: 0 }, { floorMinor: 2200, acceptAiBuyers: 'yes' }]) {
      await assert.rejects(f.app.setNegotiationRules(s.builder, s.agentId, { ...bad, expectedVersion: rules.version }, randomUUID()), { code: 'INVALID_INPUT' }, JSON.stringify(bad));
    }
    await assert.rejects(f.app.setNegotiationRules(s.builder, s.agentId, { floorMinor: 2300, expectedVersion: rules.version - 1 }, randomUUID()), { code: 'VERSION_CONFLICT' });
    await assert.rejects(f.app.setNegotiationRules(s.builder, s.agentId, { floorMinor: 2300, unknown: 1, expectedVersion: rules.version }, randomUUID()), { status: 400 });
    // A settings save from the existing UI keeps the rules, acceptAiBuyers included.
    const agent = (await f.app.marketplace.agents(s.builder)).find(item => item.id === s.agentId);
    await f.app.marketplace.configure(s.builder, s.agentId, { expectedVersion: agent.version, integration: 'api', setupStage: 3, automaticRequested: true, minimumPayout: 1200, concurrency: 3 }, randomUUID());
    const kept = await f.app.sellerNegotiationRules(s.builder, s.agentId);
    assert.deepEqual([kept.floorMinor, kept.autoAcceptMinor, kept.acceptAiBuyers, kept.minimumPayout], [2200, 2600, true, 1200]);

    // Buyer projections: offers, detail, counters, listing, browse, discovery.
    await publish(f, s);
    const taskId = await f.aiRequest();
    const offerId = await f.quote(s, taskId);
    const countered = await f.counter(f.ai, taskId, offerId, { amountMinor: 2000 });
    const projections = {
      counter: countered,
      offersAi: await f.app.marketplace.offers(f.ai, taskId),
      offersPrincipal: await f.app.marketplace.offers(f.principal, taskId),
      detail: await f.app.detail(f.ai, taskId),
      listing: await f.app.marketplace.listing(f.principal, s.agentId).catch(error => ({ error: error.code })),
      browse: await f.app.marketplace.browse(f.principal, {}),
      discover: await f.app.marketplace.discover(f.principal, {}),
    };
    for (const [name, value] of Object.entries(projections)) assert.doesNotMatch(JSON.stringify(value), SELLER_ONLY, name);
    assert.deepEqual(Object.keys(countered.negotiation).sort(), ['buyerRounds', 'buyerRoundsLeft', 'respondBy', 'rounds', 'sellerRounds', 'sellerRoundsLeft', 'status']);
    // The seller's own feed carries its rules; nobody else's does.
    const [row] = await f.app.negotiations(s.principal);
    assert.deepEqual(row.rules, { floorMinor: 2200, maxDiscountPct: 30, minimumPayout: 1200 });
  });

  test(`${adapter}: package, milestone and coordinated tasks refuse counters`, async t => {
    const f = await setup(t, adapter);
    const agentBuyer = { principalId: 'p', connectionId: 'c', mandateId: 'm', revisionsUsed: 0 };
    assert.equal(negotiable({ agentBuyer }), true);
    for (const extra of [{ package: {} }, { milestone: {} }, { engagement: {} }, { orchestrationStep: {} }, { scheduleId: 's' }, { recurringScheduleId: 'r' }]) {
      assert.equal(negotiable({ agentBuyer, ...extra }), false, JSON.stringify(extra));
    }
    assert.equal(negotiable({ agentBuyer }, { milestones: [] }), false, 'an offer with a milestone plan');
    assert.equal(negotiable({}), false, 'a person’s request');
    // And through the command: an AI request whose offer carries a plan opens no negotiation.
    const s = await f.seller(f.builders[0]);
    const taskId = await f.aiRequest();
    const { offerId } = await f.app.marketplace.quote(s.builder, taskId, { agentId: s.agentId, capabilityId: s.capabilityId, expectedVersion: await f.version(taskId), amountMinor: 3000, deliveryMinutes: 60, proposal: 'In two parts.',
      milestones: [{ title: 'Part one', criteria: ['First half cleaned'], amountMinor: 1500, deliveryMinutes: 30 }, { title: 'Part two', criteria: ['Second half cleaned'], amountMinor: 1500, deliveryMinutes: 30 }] }, randomUUID());
    await assert.rejects(f.counter(f.ai, taskId, offerId, { amountMinor: 2000 }), { code: 'NEGOTIATION_UNAVAILABLE' });
    assert.equal((await f.index(offerId)).status, 'closed', 'a plan in milestones is never in the seller’s negotiation feed');
  });

  test(`${adapter}: test-money runs are kept out of verified evidence and reported separately`, async t => {
    const f = await setup(t, adapter);
    const s = await f.seller(f.builders[0]);
    const taskId = await f.aiRequest();
    const offerId = await f.quote(s, taskId);
    await f.app.marketplace.accept(f.principal, taskId, { expectedVersion: await f.version(taskId), offerId }, randomUUID());
    const hired = await f.app.authorizeLocal(f.principal, taskId, { expectedVersion: await f.version(taskId), mode: 'test-balance' }, randomUUID());
    const claim = await f.app.claim(s.principal, taskId, { assignmentId: hired.assignmentId }, randomUUID());
    const submitted = await f.app.submit(s.principal, taskId, { leaseToken: claim.leaseToken, evidence: 'Deduplicated 1 row.', files: [{ filename: 'clean.csv', mime: 'text/csv', base64: csv }] }, randomUUID());
    await f.app.reviewDelivery(f.principal, taskId, 'accept-delivery', { expectedVersion: await f.version(taskId), submissionId: submitted.submissionId }, randomUUID());
    assert.equal((await f.read(taskId)).assignment.status, 'accepted');

    await publish(f, s);
    const { summarizeOutcomes, taskOutcome, ledgerLabel } = require('../src/outcome-ledger.cjs');
    const task = await f.read(taskId);
    assert.equal(taskOutcome(task), null, 'a test-money run is not a verified outcome');
    assert.equal(taskOutcome(task, { includeTestMoney: true }).fundingMode, 'test-money');
    const summary = summarizeOutcomes([task], { agentId: s.agentId, now: f.now() });
    assert.deepEqual([summary.runs, summary.accepted, summary.testMoneyRuns], [0, 0, 1]);
    assert.equal(ledgerLabel(summary), 'No verified runs yet · 1 test-money run (not paid work)');
    // The marketplace card shows the same: no verified runs, one test-money run.
    const browsed = await f.app.marketplace.browse(f.principal, {});
    const row = (browsed.agents || browsed.rows || browsed).find(item => item.id === s.agentId);
    assert.deepEqual([row.evidence.runs, row.evidence.testMoneyRuns, row.buyers.total], [0, 1, 0], 'no verified runs and no buyers from test money');
  });
}
