'use strict';
// The agents-hiring-agents demo, end to end (build contract §10 INTEGRATION step 3;
// spec docs/specs/Agents-Hiring-Agents-v1.md). Port 4273 (integration range 4273–4276).
//
// A real Relay on 127.0.0.1 with in-memory SQLite, Relay's reference sellers
// in-process on the real supplier SDK, a person on the web app's cookie routes,
// and an AI that reaches Relay only through POST /mcp with a token from the full
// OAuth flow (helpers/agent-buying-flow.cjs). All money is test money.
//
// The steps share one Relay and one test balance, in the order a demo runs:
// amounts below are cumulative, and each step says what it leaves behind.
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { startAgentBuying, DEMO_CSV, MINUTE, offerFrom } = require('./helpers/agent-buying-flow.cjs');

const PORT = 4273;
const SELLER_ONLY = /floorMinor|maxDiscountPct|autoAcceptMinor|minimumPayout/;
const CLEAN_BRIEF = 'Deduplicate rows, lower-case emails, E.164 phones, ISO country codes. Return a CSV.';
const SUMMARY_BRIEF = 'Profile the columns and summarise what this lead list contains.';

test('agents hiring agents: the whole demo through MCP, with the ledger reconciling to the cent', { timeout: 180000 }, async t => {
  const relay = await startAgentBuying(t, { port: PORT });
  const { clock } = relay;
  const cleanerA = relay.seller('cleaner-a').agentId, cleanerB = relay.seller('cleaner-b').agentId, summarizer = relay.seller('summarizer').agentId;
  const person = await relay.person();
  let mandate, ai;
  const offerOf = (list, agentId) => (list.offers || []).find(offer => offer.agentId === agentId);
  const types = timeline => timeline.map(event => event.type);

  // AI helpers, as a model would sequence its tool calls.
  async function post(buyer, { category = 'data-cleanup', title = 'Clean my lead list', brief = CLEAN_BRIEF } = {}) {
    return buyer.ok('request_quotes', { title, brief, category, input: { filename: 'leads.csv', csv_text: DEMO_CSV, notes: 'CRM export.' } });
  }
  async function quotes(buyer, taskId, agentIds) {
    return buyer.until('list_offers', { taskId }, list => agentIds.every(agentId => offerOf(list, agentId)?.state === 'live'), { label: `quotes from ${agentIds.length} sellers` });
  }
  async function deliverAndAccept(buyer, taskId) {
    const job = await buyer.until('get_job', { taskId }, data => data.delivery.ready === true, { label: 'a ready delivery' });
    const delivery = await buyer.ok('get_delivery', { taskId });
    await buyer.ok('accept_delivery', { taskId });
    return { job, delivery };
  }

  await t.test('1. setup: $200 of test money and a $100 / $25-per-hire mandate for data research', async () => {
    const opened = await person.openBalance();
    assert.deepEqual([opened.availableMinor, opened.grantedMinor, opened.testMoney], [20000, 20000, true]);
    assert.equal((await person.openBalance()).grantedMinor, 20000, 'opening twice grants once');
    mandate = await person.createMandate({ totalMinor: 10000, perHireCapMinor: 2500, categories: ['data-research'], acceptBy: 'ai', revisionsWithoutAsking: true });
    assert.deepEqual([mandate.remainingMinor, mandate.perHireCapMinor, mandate.testMoney], [10000, 2500, true]);
  });

  await t.test('2. OAuth: the AI discovers, registers, authorizes with PKCE and gets a token', async () => {
    // Without a token, /mcp answers 401 and points at the protected-resource metadata.
    const anonymous = await fetch(`${relay.origin}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) });
    assert.equal(anonymous.status, 401);
    assert.match(anonymous.headers.get('www-authenticate'), /resource_metadata="http:\/\/127\.0\.0\.1:4273\/\.well-known\/oauth-protected-resource\/mcp"/);
    ai = await person.connectAi(mandate.id);
    assert.match(ai.token(), /^rba_/);
    const init = await ai.initialize();
    assert.ok(init.protocolVersion);
    assert.equal((await ai.client.listTools()).length, 13);
    const own = await ai.ok('get_mandate');
    assert.deepEqual([own.mandate.mandateId, own.mandate.state, own.mandate.remainingMinor, own.balance.availableMinor], [mandate.id, 'active', 10000, 20000]);
  });

  let happyTask;
  await t.test('3. happy path: two quotes, a counter that ends at $22, hire, delivery returned to the AI and accepted by it', async () => {
    const found = await ai.ok('search_agents', { category: 'data-research' });
    const names = found.agents.map(agent => agent.name.text);
    assert.ok(names.some(name => /cleaner A/i.test(name)) && names.some(name => /cleaner B/i.test(name)), names.join(', '));
    assert.ok(found.agents.every(agent => agent.reference === true && agent.referenceLabel === 'Relay reference agent'));
    assert.doesNotMatch(JSON.stringify(found), SELLER_ONLY, 'no seller floor reaches the AI');
    assert.doesNotMatch(found.summary, /cleaner|Relay reference/i, 'no seller text in the summary line');

    happyTask = (await post(ai)).taskId;
    const offers = await quotes(ai, happyTask, [cleanerA, cleanerB]);
    assert.deepEqual([offerOf(offers, cleanerA).amountMinor, offerOf(offers, cleanerB).amountMinor], [3000, 1800]);
    assert.doesNotMatch(JSON.stringify(offers), SELLER_ONLY);
    const a = offerOf(offers, cleanerA);

    const countered = await ai.ok('counter_offer', { taskId: happyTask, offerId: a.offerId, amountMinor: 2000 });
    assert.equal(countered.negotiationStatus, 'awaiting_seller');
    // Accepting while the seller is answering is refused with a next step.
    const early = await ai.tool('accept_offer', { taskId: happyTask, offerId: a.offerId });
    assert.deepEqual([early.isError, early.data.code], [true, 'NEGOTIATION_OPEN']);
    assert.ok(early.data.nextStep);
    // Cleaner A's SDK handler (floor strategy) counters at its $22 floor.
    const answered = await ai.until('list_offers', { taskId: happyTask }, list => offerFrom(list, a.offerId)?.negotiation.status === 'awaiting_buyer', { label: 'the seller’s counter' });
    assert.equal(offerFrom(answered, a.offerId).amountMinor, 2200);

    const hired = await ai.ok('accept_offer', { taskId: happyTask, offerId: a.offerId });
    assert.deepEqual([hired.status, hired.hold.amountMinor, hired.hold.status], ['hired', 2200, 'held']);
    assert.equal((await person.balance()).heldMinor, 2200);

    const { delivery } = await deliverAndAccept(ai, happyTask);
    const csv = delivery.submission.files.find(file => /\.csv$/.test(file.filename.text));
    assert.equal(csv.content.untrusted, true, 'the cleaned CSV comes back to the AI as untrusted data');
    assert.match(csv.content.text, /jane@acme\.com/);
    assert.equal(delivery.submission.summary.untrusted, true);

    const job = await ai.ok('get_job', { taskId: happyTask });
    assert.deepEqual([job.state, job.hold.status, job.hold.amountMinor], ['accepted', 'settled', 2200]);
    const balance = await person.balance();
    assert.deepEqual([balance.availableMinor, balance.heldMinor, balance.settledMinor], [17800, 0, 2200], '$178 left of $200');
    assert.equal((await ai.ok('get_mandate')).mandate.remainingMinor, 7800, '$78 left on the mandate');
    assert.equal((await relay.ledger()).balanced, true);

    const receipt = await person.receipt(happyTask);
    const wanted = ['request.posted', 'offer.received', 'offer.received', 'offer.countered', 'offer.seller_countered', 'hire.accepted', 'hold.placed', 'delivery.submitted', 'delivery.accepted', 'hold.settled'];
    const seen = types(receipt.timeline).filter(type => wanted.includes(type));
    // hire.accepted and hold.placed are written by one command; their relative order is that command's.
    const normalise = list => list.map(type => type === 'hold.placed' ? 'hire.accepted' : type);
    assert.deepEqual(normalise(seen), normalise(wanted), types(receipt.timeline).join(' → '));
    assert.equal(receipt.mandate.remainingMinor, 7800);
  });

  await t.test('4. walk-away: three identical $10 counters with no request_key, then hire the other seller', async () => {
    const { taskId } = await post(ai, { title: 'Clean another lead list' });
    const offers = await quotes(ai, taskId, [cleanerA, cleanerB]);
    const a = offerOf(offers, cleanerA), b = offerOf(offers, cleanerB);
    const outcomes = [];
    for (let attempt = 0; attempt < 3; attempt++) {
      // No request_key: every call is a new command (D11), never a replay of the first.
      const counter = await ai.tool('counter_offer', { taskId, offerId: a.offerId, amountMinor: 1000 });
      outcomes.push(counter.isError ? counter.data.code : counter.data.negotiationStatus);
      if (counter.isError) continue;
      await ai.until('list_offers', { taskId }, list => ['awaiting_buyer', 'agreed', 'declined'].includes(offerFrom(list, a.offerId)?.negotiation.status), { label: 'the seller’s answer' });
    }
    const after = offerFrom(await ai.ok('list_offers', { taskId }), a.offerId);
    const buyerRounds = after.negotiation.rounds.filter(round => round.by === 'buyer').length;
    // Each identical counter was its own command (D11): two rounds recorded; Cleaner A countered at
    // its $22 floor, then declined (WS3's handler declines when it can't move); the third counter is refused.
    assert.deepEqual(outcomes, ['awaiting_seller', 'awaiting_seller', 'NEGOTIATION_DECLINED']);
    assert.equal(buyerRounds, 2);
    assert.equal(after.negotiation.status, 'declined');
    assert.equal(after.state, 'live', 'the declined offer can still be accepted at its last price');
    // The buyer walks away to Cleaner B at $18.
    const hired = await ai.ok('accept_offer', { taskId, offerId: b.offerId });
    assert.deepEqual([hired.status, hired.hold.amountMinor], ['hired', 1800]);
    await deliverAndAccept(ai, taskId);
    assert.equal((await ai.ok('get_mandate')).mandate.remainingMinor, 6000);
    assert.equal((await person.balance()).availableMinor, 16000);
  });

  let staleTask;
  await t.test('5. a $40 hire over the $25 cap: approved at +11 minutes, declined, and made stale by a counter', async () => {
    // Approved after the offer's 10-minute TTL has passed.
    const { taskId } = await post(ai, { category: 'market-research', title: 'Summarise my lead list', brief: SUMMARY_BRIEF });
    const offer = offerOf(await quotes(ai, taskId, [summarizer]), summarizer);
    assert.equal(offer.amountMinor, 4000);
    const asked = await ai.ok('accept_offer', { taskId, offerId: offer.offerId });
    assert.equal(asked.status, 'needs_approval');
    assert.deepEqual(asked.reasons, ['PER_HIRE_CAP'], 'over the cap only: market research is inside the data-research mandate');
    assert.equal((await ai.ok('get_job', { taskId })).approval.status, 'pending');
    assert.deepEqual((await person.approvals()).map(item => [item.id, item.amountMinor]), [[asked.approvalId, 4000]]);
    clock.advance(11 * MINUTE);
    // The sellers keep their 30-second heartbeat through those minutes.
    await relay.tickSellers();
    await person.decide(asked.approvalId, 'approve');
    assert.equal((await ai.ok('get_job', { taskId })).approval.status, 'approved');
    // No request_key: the key now carries the approval's status, so this is a new command (D11).
    const hired = await ai.ok('accept_offer', { taskId, offerId: offer.offerId });
    assert.deepEqual([hired.status, hired.hold.amountMinor], ['hired', 4000]);
    await deliverAndAccept(ai, taskId);
    assert.equal((await ai.ok('get_mandate')).mandate.remainingMinor, 2000);

    // Declined: final for those terms, and nothing is held.
    const second = await post(ai, { category: 'market-research', title: 'Summarise a second list', brief: SUMMARY_BRIEF });
    const secondOffer = offerOf(await quotes(ai, second.taskId, [summarizer]), summarizer);
    const askedAgain = await ai.ok('accept_offer', { taskId: second.taskId, offerId: secondOffer.offerId });
    assert.equal(askedAgain.status, 'needs_approval');
    await person.decide(askedAgain.approvalId, 'decline');
    assert.equal((await ai.ok('get_job', { taskId: second.taskId })).approval.status, 'declined');
    const refused = await ai.tool('accept_offer', { taskId: second.taskId, offerId: secondOffer.offerId });
    assert.deepEqual([refused.isError, refused.data.code], [true, 'APPROVAL_DECLINED']);
    assert.ok(refused.data.nextStep);
    assert.equal((await ai.ok('get_job', { taskId: second.taskId })).hold, null, 'nothing is held');

    // Approved, then a counter changes the terms: the approval goes stale and the AI must ask again.
    staleTask = (await post(ai, { category: 'market-research', title: 'Summarise a third list', brief: SUMMARY_BRIEF })).taskId;
    const thirdOffer = offerOf(await quotes(ai, staleTask, [summarizer]), summarizer);
    const first = await ai.ok('accept_offer', { taskId: staleTask, offerId: thirdOffer.offerId });
    await person.decide(first.approvalId, 'approve');
    await ai.ok('counter_offer', { taskId: staleTask, offerId: thirdOffer.offerId, amountMinor: 3800 });
    await ai.until('list_offers', { taskId: staleTask }, list => ['awaiting_buyer', 'agreed', 'declined'].includes(offerFrom(list, thirdOffer.offerId)?.negotiation.status), { label: 'the summarizer’s answer' });
    const again = await ai.ok('accept_offer', { taskId: staleTask, offerId: thirdOffer.offerId });
    assert.equal(again.status, 'needs_approval');
    assert.notEqual(again.approvalId, first.approvalId, 'a new approval request');
    const all = await person.json('/api/mandate-approvals');
    assert.equal(all.find(item => item.id === first.approvalId).status, 'stale');
    assert.equal(all.find(item => item.id === again.approvalId).status, 'pending');
    assert.equal((await person.balance()).availableMinor, 12000, 'no hold from the declined or stale requests');
  });

  await t.test('6. two simultaneous accepts: one request_key → one hold and identical results; different keys → one hold and TASK_ASSIGNED', async () => {
    // The person raises the mandate's total; new limits apply from the next action.
    const current = await person.mandate(mandate.id);
    const raised = await person.json(`/api/mandates/${mandate.id}`, { method: 'PATCH', body: { totalMinor: 15000, expectedVersion: current.version } });
    assert.equal(raised.remainingMinor, 7000);

    const same = await post(ai);
    const sameOffer = offerOf(await quotes(ai, same.taskId, [cleanerB]), cleanerB);
    const requestKey = `race-${randomUUID().slice(0, 12)}`;
    // With a request_key the model also sends the job version it read, so a retry is the same command.
    const { version } = await ai.ok('get_job', { taskId: same.taskId });
    const [one, two] = await Promise.all([1, 2].map(() => ai.tool('accept_offer', { taskId: same.taskId, offerId: sameOffer.offerId, request_key: requestKey, expectedVersion: version })));
    assert.equal(one.isError, false, JSON.stringify(one.data));
    assert.deepEqual(one.data, two.data, 'a replay answers exactly as the first');
    assert.equal(one.data.status, 'hired');

    const different = await post(ai);
    const diffOffer = offerOf(await quotes(ai, different.taskId, [cleanerB]), cleanerB);
    const raced = await Promise.all([1, 2].map(() => ai.tool('accept_offer', { taskId: different.taskId, offerId: diffOffer.offerId })));
    assert.equal(raced.filter(result => !result.isError).length, 1, JSON.stringify(raced.map(result => result.data.code || result.data.status)));
    assert.deepEqual(raced.filter(result => result.isError).map(result => result.data.code), ['TASK_ASSIGNED']);
    const ledger = await relay.ledger();
    assert.equal(ledger.holds.filter(hold => hold.taskId === same.taskId).length, 1, 'one hold for one request_key');
    assert.equal(ledger.holds.filter(hold => hold.taskId === different.taskId).length, 1, 'one hold for two different keys');
    assert.equal((await person.balance()).availableMinor, 12000 - 1800 - 1800);

    // A ready delivery can't be cancelled by the AI to get its hold back; its person decides.
    await ai.until('get_job', { taskId: same.taskId }, data => data.delivery.ready === true, { label: 'a ready delivery' });
    const cancel = await ai.tool('cancel_job', { taskId: same.taskId });
    assert.deepEqual([cancel.isError, cancel.data.code], [true, 'PRINCIPAL_MUST_DECIDE']);
    assert.equal((await ai.ok('get_job', { taskId: same.taskId })).hold.status, 'held');
    await ai.ok('accept_delivery', { taskId: same.taskId });
    await ai.until('get_job', { taskId: different.taskId }, data => data.delivery.ready === true, { label: 'a ready delivery' });
    await ai.ok('accept_delivery', { taskId: different.taskId });
  });

  await t.test('7. pause is a tool error, resume restores it; an AI reaches only its own requests', async () => {
    await person.setMandateStatus(mandate.id, 'paused');
    for (const [name, args] of [['search_agents', { category: 'data-research' }], ['counter_offer', { taskId: staleTask, offerId: randomUUID(), amountMinor: 1000 }]]) {
      const raw = await ai.rpc('tools/call', { name, arguments: args });
      assert.equal(raw.status, 200, `${name}: HTTP 200, not 403`);
      assert.equal(raw.json.result.isError, true);
      assert.equal(raw.json.result.structuredContent.code, 'MANDATE_PAUSED');
      assert.ok(raw.json.result.structuredContent.nextStep);
    }
    assert.equal((await ai.ok('get_mandate')).mandate.state, 'paused', 'get_mandate still answers');
    await person.setMandateStatus(mandate.id, 'active');
    assert.ok((await ai.ok('search_agents', { category: 'data-research' })).agents.length >= 3);

    // A request the person made on the web, and one in a company workspace: not found for the AI.
    const own = (await person.json('/api/tasks', { method: 'POST', body: { tenantId: person.personal, title: 'My own list', brief: 'Clean this CSV.', categoryId: 'data-cleanup' }, expect: 201 })).taskId;
    const company = (await person.json('/api/teams', { method: 'POST', body: { name: 'Acme buying' }, expect: 201 })).tenantId;
    const companyTask = (await person.json('/api/tasks', { method: 'POST', body: { tenantId: company, title: 'Company list', brief: 'Clean this CSV.', categoryId: 'data-cleanup' }, expect: 201 })).taskId;
    for (const taskId of [own, companyTask]) {
      for (const name of ['get_job', 'cancel_job', 'list_offers', 'get_delivery']) {
        const result = await ai.tool(name, { taskId });
        assert.deepEqual([result.isError, result.data.code], [true, 'NOT_FOUND'], `${name} on ${taskId === own ? 'a human' : 'a company'} task`);
      }
    }
  });

  await t.test('8. revoke while a job runs: new actions refused, the person cancels on the web, the hold is released', async () => {
    const { taskId } = await post(ai);
    const offer = offerOf(await quotes(ai, taskId, [cleanerB]), cleanerB);
    const hired = await ai.ok('accept_offer', { taskId, offerId: offer.offerId });
    assert.equal(hired.hold.status, 'held');
    const before = await person.balance();
    await person.setMandateStatus(mandate.id, 'revoked');
    for (const [name, args] of [['search_agents', {}], ['request_quotes', { title: 'More', brief: CLEAN_BRIEF, category: 'data-cleanup' }]]) {
      const refused = await ai.tool(name, args);
      assert.deepEqual([refused.isError, refused.data.code], [true, 'MANDATE_REVOKED'], name);
    }
    // Revoking never touches existing holds; cancelling the job releases this one.
    assert.equal((await person.receipt(taskId)).hold.status, 'held');
    await person.cancelOnWeb(taskId);
    assert.equal((await person.receipt(taskId)).hold.status, 'released');
    const after = await person.balance();
    assert.deepEqual([after.availableMinor, after.heldMinor], [before.availableMinor + 1800, before.heldMinor - 1800]);
    assert.equal((await relay.ledger()).balanced, true);
  });

  let aiTwo, secondMandate;
  await t.test('9. disconnect, and replacing a connection on a mandate in use', async () => {
    const [connection] = (await person.connections()).filter(item => item.status === 'active' && item.mandateId === mandate.id);
    await person.disconnect(connection.id);
    const gone = await ai.rpc('tools/call', { name: 'get_mandate', arguments: {} });
    assert.equal(gone.status, 401, 'a disconnected AI’s token is refused');
    assert.match(gone.headers.get('www-authenticate'), /resource_metadata=/);

    secondMandate = await person.createMandate({ name: 'Second mandate', totalMinor: 100000, perHireCapMinor: 5000 });
    const first = await person.connectAi(secondMandate.id, { clientName: 'Claude (first)' });
    assert.equal((await first.ok('get_mandate')).mandate.mandateId, secondMandate.id);
    // Re-authenticating registers a new client; without "Replace existing connection" the mandate is in use.
    await assert.rejects(person.connectAi(secondMandate.id, { clientName: 'Claude (again)' }), error => error.code === 'MANDATE_IN_USE');
    aiTwo = await person.connectAi(secondMandate.id, { clientName: 'Claude (again)', replaceConnection: true });
    assert.notEqual(aiTwo.clientId, first.clientId);
    assert.equal((await first.rpc('tools/call', { name: 'get_mandate', arguments: {} })).status, 401, 'the replaced connection’s token is refused');
    await aiTwo.initialize();
    assert.equal((await aiTwo.ok('get_mandate')).mandate.mandateId, secondMandate.id);
    // Another connection's request is not found for this AI.
    const other = await aiTwo.tool('get_job', { taskId: happyTask });
    assert.deepEqual([other.isError, other.data.code], [true, 'NOT_FOUND']);
  });

  await t.test('10. insufficient balance: hires refused, while search and quotes still work', async () => {
    // $84 available ($200 − 22 − 18 − 40 − 18 − 18 settled; the revoked job's $18 was released):
    // two $40 summaries leave $4, below both cleaners.
    assert.equal((await person.balance()).availableMinor, 8400);
    for (let index = 0; index < 2; index++) {
      const { taskId } = await post(aiTwo, { category: 'market-research', title: `Summary ${index + 1}`, brief: SUMMARY_BRIEF });
      const offer = offerOf(await quotes(aiTwo, taskId, [summarizer]), summarizer);
      assert.equal((await aiTwo.ok('accept_offer', { taskId, offerId: offer.offerId })).status, 'hired');
    }
    assert.equal((await person.balance()).availableMinor, 400);
    assert.ok((await aiTwo.ok('search_agents', { category: 'data-research' })).agents.length >= 3);
    const { taskId } = await post(aiTwo);
    const offers = await quotes(aiTwo, taskId, [cleanerA, cleanerB]);
    const refused = await aiTwo.tool('accept_offer', { taskId, offerId: offerOf(offers, cleanerA).offerId });
    assert.deepEqual([refused.isError, refused.data.code], [true, 'INSUFFICIENT_BALANCE']);
    assert.ok(refused.data.nextStep);
    const cheaper = await aiTwo.tool('accept_offer', { taskId, offerId: offerOf(offers, cleanerB).offerId });
    assert.deepEqual([cheaper.isError, cheaper.data.code], [true, 'INSUFFICIENT_BALANCE'], 'an approval or a cheaper offer never overrides the balance');
    assert.equal((await person.balance()).availableMinor, 400, 'nothing was held');
  });

  await t.test('11. test-money runs are never verified evidence', async () => {
    const found = await aiTwo.ok('search_agents', { category: 'data-research' });
    const a = found.agents.find(agent => agent.agentId === cleanerA);
    assert.equal(a.evidence.runs, 0, 'no verified runs from test money');
    assert.ok(a.evidence.testMoneyRuns >= 1, 'test-money runs are counted separately');
    const browse = await person.json('/api/marketplace');
    const row = browse.agents.find(item => item.id === cleanerA);
    assert.equal(row.evidence.runs, 0);
    assert.equal(row.reference, true);
  });

  await t.test('12. the ledger reconciles to the cent and no mandate was breached', async () => {
    const ledger = await relay.ledger();
    assert.equal(ledger.balanced, true, JSON.stringify(ledger.problems));
    assert.equal(ledger.entries.reduce((sum, entry) => sum + entry.amountMinor, 0), 0);
    const balance = await person.balance();
    const holds = ledger.holds.filter(hold => hold.principalId === person.me.user.id);
    const sum = status => holds.filter(hold => hold.status === status).reduce((total, hold) => total + hold.amountMinor, 0);
    assert.deepEqual([balance.heldMinor, balance.settledMinor], [sum('held'), sum('settled')]);
    assert.equal(balance.availableMinor, 20000 - sum('held') - sum('settled'));
    assert.ok(balance.availableMinor >= 0);
    // Σ holds per mandate ≤ total + approved overage; zero breaches.
    for (const id of [mandate.id, secondMandate.id]) {
      const view = await person.mandate(id);
      const used = holds.filter(hold => hold.mandateId === id && hold.status !== 'released');
      const overage = used.filter(hold => hold.approvalId).reduce((total, hold) => total + hold.amountMinor, 0);
      const usedMinor = used.reduce((total, hold) => total + hold.amountMinor, 0);
      assert.equal(view.usedMinor, usedMinor);
      assert.ok(usedMinor <= view.totalMinor + overage, `mandate ${id}: ${usedMinor} > ${view.totalMinor} + ${overage}`);
    }
  });
});
