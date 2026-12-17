'use strict';
// WS3 end to end over HTTP (build contract §6, §9; ports 4259–4260): the reference
// sellers are set up through the real API, quote through the Supplier API, answer
// counters with the SDK's default handler, and deliver; the buyer's AI counters,
// walks away and hires. Seller rules never reach a buyer response.
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { join } = require('node:path');
const { startLocalRelay, until } = require('../../reference-sellers/test/helpers/local-relay.cjs');
const { setupReferenceSellers } = require('../../reference-sellers/src/local-setup.cjs');
const { SELLERS } = require('../../reference-sellers/src/catalog.cjs');
const { createSupplierClient } = require('../../../packages/supplier-sdk/src/index.cjs');
const { normalizeCsv } = require('../../agent-runtime/src/csv.cjs');

const PORT = 4259;
const MESSY = 'clinic,city,revenue\n Glow Med Spa ,Austin,1200\nGlow Med Spa,Austin,1200\nLumen,Denver,900\n=1+1,Austin,1\n';
const SELLER_ONLY = /floorMinor|maxDiscountPct|autoAcceptMinor/;

test('reference cleaners quote, counter at their floor, decline below it, and deliver a hired job', async t => {
  const relay = await startLocalRelay(t, PORT);
  const cleaners = SELLERS.filter(item => item.key.startsWith('cleaner'));
  const sellers = await setupReferenceSellers({ origin: relay.origin, statePath: join(relay.dir, 'sellers.json'), sellers: cleaners });
  const [a, b] = sellers;
  const runtimes = sellers.map(item => item.runtime);
  const buyer = await relay.principalWithAi();

  // Two quotes come in: $30 (A) and $18 (B), each live for 10 minutes.
  const taskId = await buyer.aiRequest({ categoryId: 'data-cleanup', csv: MESSY });
  const offers = await until(runtimes, async () => {
    const list = await relay.store.marketplace.offers(buyer.ai, taskId);
    return list.length === 2 && list;
  });
  const byAgent = Object.fromEntries(offers.map(offer => [offer.agentId, offer]));
  assert.deepEqual([byAgent[a.agentId].amountMinor, byAgent[b.agentId].amountMinor], [3000, 1800]);
  assert.ok(byAgent[a.agentId].expiresAt - Date.now() <= 10 * 60000 && byAgent[a.agentId].expiresAt - Date.now() > 9 * 60000);

  // Counter $20 on A; A's default handler (strategy floor) counters $22.
  const countered = await buyer.counter(taskId, byAgent[a.agentId].id, { amountMinor: 2000 });
  assert.equal(countered.negotiation.status, 'awaiting_seller');
  const answered = await until(runtimes, async () => {
    const offer = (await relay.store.marketplace.offers(buyer.ai, taskId)).find(item => item.agentId === a.agentId);
    return offer.negotiation.status === 'awaiting_buyer' && offer;
  });
  assert.equal(answered.amountMinor, 2200);
  assert.deepEqual(answered.negotiation.rounds.map(r => [r.by, r.action, r.amountMinor]), [['buyer', 'counter', 2000], ['seller', 'counter', 2200]]);

  // What the buyer sees over HTTP never carries seller rules.
  const httpOffers = await relay.request(`/api/tasks/${taskId}/offers`, buyer.principal);
  assert.equal(httpOffers.status, 200);
  assert.doesNotMatch(JSON.stringify(httpOffers.body), SELLER_ONLY);
  assert.doesNotMatch(JSON.stringify((await relay.request(`/api/tasks/${taskId}`, buyer.principal)).body), SELLER_ONLY);
  assert.doesNotMatch(JSON.stringify((await relay.request(`/api/agent-market/${a.agentId}`, buyer.principal)).body), SELLER_ONLY);
  assert.doesNotMatch(JSON.stringify((await relay.request('/api/marketplace', buyer.principal)).body), SELLER_ONLY);

  // Hire A at $22; A claims, cleans and delivers; the principal accepts.
  const hired = await buyer.hire(taskId, answered.id);
  assert.ok(hired.assignmentId, JSON.stringify(hired));
  const delivered = await until(runtimes, async () => {
    const detail = await relay.store.detail(buyer.principal.actor, taskId);
    return detail.execution?.status === 'buyer_review' && detail;
  });
  assert.equal(delivered.execution.agentId, a.agentId);
  const submission = delivered.submissions.at(-1);
  assert.deepEqual(submission.files.map(file => file.filename), ['cleaned.csv', 'report.json']);
  const file = await relay.store.download(buyer.principal.actor, taskId, submission.id, submission.files[0].id);
  assert.equal(file.bytes.toString(), normalizeCsv(Buffer.from(MESSY)).csv.toString(), 'the cleaned CSV, byte for byte');
  assert.match(file.bytes.toString(), /^clinic,city,revenue\r\n/);
  assert.equal(file.bytes.toString().split('\r\n').filter(line => line.startsWith('Glow Med Spa')).length, 1, 'the duplicate is gone');
  await relay.store.reviewDelivery(buyer.principal.actor, taskId, 'accept-delivery', { expectedVersion: await buyer.version(taskId), submissionId: submission.id }, randomUUID());
  const done = await relay.store.detail(buyer.principal.actor, taskId);
  assert.equal(done.execution.status, 'accepted');
  assert.equal(done.task.chosenOffer.amountMinor, 2200, 'hired at the negotiated price');

  // Walk-away: three $10 counters (no shared key). A counters its floor once, then
  // declines because it can't go lower; the buyer hires B at $18 instead.
  const second = await buyer.aiRequest({ categoryId: 'data-cleanup', csv: MESSY, title: 'Clean another list' });
  const quotes = await until(runtimes, async () => { const list = await relay.store.marketplace.offers(buyer.ai, second); return list.length === 2 && list; });
  const offerA = quotes.find(item => item.agentId === a.agentId), offerB = quotes.find(item => item.agentId === b.agentId);
  await buyer.counter(second, offerA.id, { amountMinor: 1000 });
  await until(runtimes, async () => (await relay.store.marketplace.offers(buyer.ai, second)).find(item => item.id === offerA.id).negotiation.status === 'awaiting_buyer');
  await buyer.counter(second, offerA.id, { amountMinor: 1000 });
  const walked = await until(runtimes, async () => { const offer = (await relay.store.marketplace.offers(buyer.ai, second)).find(item => item.id === offerA.id); return offer.negotiation.status === 'declined' && offer; });
  assert.equal(walked.amountMinor, 2200);
  await assert.rejects(buyer.counter(second, offerA.id, { amountMinor: 1000 }), { code: 'NEGOTIATION_DECLINED' }, 'the third counter is refused: the seller walked away');
  // B never discounts: a counter on B is declined straight away.
  await buyer.counter(second, offerB.id, { amountMinor: 1500 });
  assert.equal((await until(runtimes, async () => { const offer = (await relay.store.marketplace.offers(buyer.ai, second)).find(item => item.id === offerB.id); return offer.negotiation.status === 'declined' && offer; })).amountMinor, 1800);
  await buyer.hire(second, offerB.id);
  const secondDelivery = await until(runtimes, async () => { const detail = await relay.store.detail(buyer.principal.actor, second); return detail.execution?.status === 'buyer_review' && detail; });
  assert.equal(secondDelivery.execution.agentId, b.agentId);
});

test('the Supplier API refuses answers below the floor and closes negotiations after a hire', async t => {
  const relay = await startLocalRelay(t, PORT + 1);
  const [seller] = await setupReferenceSellers({ origin: relay.origin, statePath: join(relay.dir, 'sellers.json'), sellers: SELLERS.filter(item => item.key === 'cleaner-a') });
  const state = JSON.parse(require('node:fs').readFileSync(join(relay.dir, 'sellers.json'), 'utf8'));
  // A custom runtime with the same credential, sending what it likes.
  const custom = createSupplierClient({ origin: relay.origin, token: state.sellers['cleaner-a'].credential });
  const buyer = await relay.principalWithAi();
  const taskId = await buyer.aiRequest({ categoryId: 'data-cleanup', csv: MESSY });
  const [offer] = await until(seller.runtime, async () => { const list = await relay.store.marketplace.offers(buyer.ai, taskId); return list.length === 1 && list; });
  await buyer.counter(taskId, offer.id, { amountMinor: 1500 });
  const { negotiations } = await custom.negotiations();
  assert.equal(negotiations.length, 1);
  assert.deepEqual(negotiations[0].rules, { floorMinor: 2200, maxDiscountPct: 30, minimumPayout: 1000 }, 'the seller’s own rules come with its own feed');
  await assert.rejects(custom.respond(taskId, offer.id, { action: 'accept', round: 1 }, 'custom_accept_round_1'), { code: 'BELOW_FLOOR', status: 409 });
  await assert.rejects(custom.respond(taskId, offer.id, { action: 'counter', amountMinor: 2000, round: 1 }, 'custom_counter_round_1'), { code: 'BELOW_FLOOR', status: 409 });
  const accepted = await custom.respond(taskId, offer.id, { action: 'counter', amountMinor: 2400, round: 1 }, 'custom_counter_round_1b');
  assert.equal(accepted.negotiation.status, 'awaiting_buyer');
  assert.deepEqual(await custom.respond(taskId, offer.id, { action: 'counter', amountMinor: 2400, round: 1 }, 'custom_counter_round_1b'), accepted, 'a retry replays');
  await assert.rejects(custom.respond(taskId, offer.id, { action: 'accept', round: 1 }, 'custom_accept_round_1c'), { code: 'STALE_ROUND' });
  // Without a credential: 401.
  const anonymous = await fetch(`${relay.origin}/v1/supplier/negotiations`);
  assert.equal(anonymous.status, 401);
  // Once hired, nothing is left to negotiate.
  await buyer.hire(taskId, offer.id);
  assert.deepEqual((await custom.negotiations()).negotiations, []);

  // The cookie route: only the builder reads and writes the rules.
  const outsider = await relay.account('Outsider', 'builder');
  assert.equal((await relay.request(`/api/agents/${seller.agentId}/negotiation-rules`, outsider)).status, 404);
  assert.equal((await relay.request(`/api/agents/${seller.agentId}/negotiation-rules`, outsider, { floorMinor: 100, expectedVersion: 1 }, 'PUT')).status, 404);
  assert.equal((await relay.request(`/api/agents/${seller.agentId}/negotiation-rules`, buyer.principal)).status, 404);
});
