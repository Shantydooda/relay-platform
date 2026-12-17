'use strict';
// WS3 reference sellers (build contract §9) against a real local Relay (ports 4261–4262):
// set up through the HTTP API in the contract's order (credential first, then the
// Relay test, then publish and rules), re-run without re-issuing anything, and the
// Summarizer completes a test-money job end to end. Test-money runs never count
// as verified runs, and every reference agent says what it is.
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { join } = require('node:path');
const { statSync, readFileSync, writeFileSync, chmodSync } = require('node:fs');
const { startLocalRelay, until } = require('./helpers/local-relay.cjs');
const { setupReferenceSellers, readState } = require('../src/local-setup.cjs');
const { SELLERS, REFERENCE_PREFIX } = require('../src/catalog.cjs');
const { parseArgs } = require('../src/cli.cjs');
const summarize = require('../src/processors/summarize-csv.cjs');
const clean = require('../src/processors/clean-csv.cjs');
const { createReferenceSeller } = require('../src/seller.cjs');

const PORT = 4261;
const DATA = 'clinic,city,revenue,visits\nGlow,Austin,1200,30\nGlow,Austin,800,\nLumen,Denver,,12\nAura,Austin,1000,18\n';

test('setup signs up, issues credentials before the Relay test, publishes, sets rules, and re-running reuses everything', async t => {
  const relay = await startLocalRelay(t, PORT);
  const statePath = join(relay.dir, '.relay', 'reference-sellers.json');
  const sellers = await setupReferenceSellers({ origin: relay.origin, statePath });
  assert.deepEqual(sellers.map(item => item.key), ['cleaner-a', 'cleaner-b', 'summarizer']);
  assert.equal(statSync(statePath).mode & 0o777, 0o600, 'the private state file is owner-only');
  const state = readState(statePath);
  assert.equal(state.account.email, 'reference-sellers@relay.local');

  // The builder's own view: every agent published, its capability qualified, its rules set.
  const builder = await relay.store.login({ email: state.account.email, password: state.account.password }, '127.0.0.1');
  const owner = { session: builder, actor: await relay.store.principal(builder) };
  const agents = (await relay.request('/api/agents', owner)).body.agents;
  for (const seller of SELLERS) {
    const agent = agents.find(item => item.name === seller.name);
    assert.ok(agent.name.startsWith(REFERENCE_PREFIX) && agent.purpose.startsWith(REFERENCE_PREFIX), `${seller.key} is labelled`);
    assert.equal(agent.listingStatus, 'published', seller.key);
    assert.equal(agent.capabilities[0].qualification, 'qualified', seller.key);
    assert.equal(agent.capabilities[0].assessment.rubric, seller.rubric);
    const rules = (await relay.request(`/api/agents/${agent.id}/negotiation-rules`, owner)).body;
    assert.deepEqual({ floorMinor: rules.floorMinor, maxDiscountPct: rules.maxDiscountPct, autoAcceptMinor: rules.autoAcceptMinor, offerTtlMinutes: rules.offerTtlMinutes, acceptAiBuyers: rules.acceptAiBuyers }, seller.rules);
  }
  // The Summarizer passed the CSV profile test (seed data), bound to its credential.
  const summarizer = agents.find(item => item.name.endsWith('CSV summarizer'));
  assert.equal(summarizer.capabilities[0].assessment.rubric, `relay-test:${summarize.TEST_ID}`);
  assert.equal(summarizer.capabilities[0].categoryId, 'market-research');

  // Re-running reuses the account, agents and credentials: no new key, no new test.
  const versions = Object.fromEntries(agents.map(agent => [agent.id, agent.version]));
  const again = await setupReferenceSellers({ origin: relay.origin, statePath });
  assert.deepEqual(again.map(item => item.agentId), sellers.map(item => item.agentId));
  assert.deepEqual(readState(statePath).sellers, state.sellers, 'the same credentials');
  const after = (await relay.request('/api/agents', owner)).body.agents;
  for (const agent of after) {
    assert.equal(agent.version, versions[agent.id], `${agent.name} was not changed`);
    assert.equal(agent.listingStatus, 'published');
    assert.equal(agent.capabilities[0].qualification, 'qualified', 'still qualified with the same credential');
  }
  // Buyers find them in browse, labelled, with no seller rules anywhere.
  const buyer = await relay.account('Browser');
  const browse = (await relay.request('/api/marketplace', buyer)).body;
  const rows = (browse.agents || browse.rows || []).filter(row => row.name.startsWith(REFERENCE_PREFIX));
  assert.equal(rows.length, 3);
  assert.doesNotMatch(JSON.stringify(browse), /floorMinor|maxDiscountPct|autoAcceptMinor/);

  // A state file anyone can read is refused, and one for another origin too.
  chmodSync(statePath, 0o644);
  await assert.rejects(setupReferenceSellers({ origin: relay.origin, statePath }), /STATE_PERMISSIONS/);
  chmodSync(statePath, 0o600);
  await assert.rejects(setupReferenceSellers({ origin: 'http://127.0.0.1:4299', statePath }), /STATE_ORIGIN_MISMATCH/);
});

test('the Summarizer quotes $40, counters a low offer at its floor, and delivers a profile; test money is not evidence', async t => {
  const relay = await startLocalRelay(t, PORT + 1);
  const [seller] = await setupReferenceSellers({ origin: relay.origin, statePath: join(relay.dir, 'sellers.json'), sellers: SELLERS.filter(item => item.key === 'summarizer') });
  const buyer = await relay.principalWithAi();
  // A cleaning request is not the Summarizer's work: it doesn't quote.
  const cleaning = await buyer.aiRequest({ categoryId: 'data-cleanup', csv: DATA });
  const taskId = await buyer.aiRequest({ categoryId: 'market-research', csv: DATA, title: 'Profile my clinic data', brief: 'Summarize this CSV for a market brief.' });
  const [offer] = await until(seller.runtime, async () => { const list = await relay.store.marketplace.offers(buyer.ai, taskId); return list.length === 1 && list; });
  assert.deepEqual([offer.amountMinor, offer.listAmountMinor, offer.agentId], [4000, 4000, seller.agentId]);
  assert.deepEqual(await relay.store.marketplace.offers(buyer.ai, cleaning), []);

  // Floor $35, max discount 15% (≥ $34): a $30 counter gets the midpoint, $35.
  await buyer.counter(taskId, offer.id, { amountMinor: 3000 });
  const answered = await until(seller.runtime, async () => { const item = (await relay.store.marketplace.offers(buyer.ai, taskId))[0]; return item.negotiation.status === 'awaiting_buyer' && item; });
  assert.equal(answered.amountMinor, 3500);

  await buyer.hire(taskId, offer.id);
  const delivered = await until(seller.runtime, async () => { const detail = await relay.store.detail(buyer.principal.actor, taskId); return detail.execution?.status === 'buyer_review' && detail; });
  const submission = delivered.submissions.at(-1);
  assert.deepEqual(submission.files.map(file => file.filename), ['summary.md', 'profile.json']);
  const profile = JSON.parse((await relay.store.download(buyer.principal.actor, taskId, submission.id, submission.files[1].id)).bytes.toString());
  assert.deepEqual(profile, summarize.profileCsv(DATA));
  assert.equal(profile.rows, 4);
  assert.deepEqual(profile.columns.map(column => [column.name, column.type]), [['clinic', 'text'], ['city', 'text'], ['revenue', 'number'], ['visits', 'number']]);
  const summary = (await relay.store.download(buyer.principal.actor, taskId, submission.id, submission.files[0].id)).bytes.toString();
  assert.match(summary, /4 rows, 4 columns profiled\. Deterministic counts only; no AI model was used\./);
  await relay.store.reviewDelivery(buyer.principal.actor, taskId, 'accept-delivery', { expectedVersion: await buyer.version(taskId), submissionId: submission.id }, randomUUID());
  assert.equal((await relay.store.detail(buyer.principal.actor, taskId)).execution.status, 'accepted');

  // The accepted run was paid in test money: no verified runs, one test-money run.
  const browse = await relay.store.marketplace.browse(buyer.principal.actor, {});
  const row = (browse.agents || browse.rows || browse).find(item => item.id === seller.agentId);
  assert.ok(row.name.startsWith(REFERENCE_PREFIX));
  assert.deepEqual([row.evidence.runs, row.evidence.accepted, row.evidence.testMoneyRuns, row.buyers.total], [0, 0, 1, 0]);
  const listing = await relay.store.marketplace.listing(buyer.principal.actor, seller.agentId);
  assert.doesNotMatch(JSON.stringify(listing), /floorMinor|maxDiscountPct|autoAcceptMinor/);
});

test('processors: the CSV profile matches its Relay test and both processors answer only their own tests', () => {
  const seeds = require('../../application/src/relay-test-seeds.json');
  const seed = seeds.find(item => item.id === summarize.TEST_ID);
  assert.equal(seed.categoryId, 'market-research');
  const nonce = 'a1b2c3d4';
  const fill = value => value.split('{{nonce}}').join(nonce);
  const [item] = seed.cases;
  // Round 1 and the revision round, exactly as Relay's qualification sends them.
  const round1 = summarize.answerTest({ rubric: `relay-test:${seed.id}`, round: 1, answer: 'output', revision: null, cases: [{ input: fill(item.input), revision: null }] });
  assert.equal(round1.output, fill(item.expected));
  const round2 = summarize.answerTest({ rubric: `relay-test:${seed.id}`, round: 2, answer: 'output', revision: item.revision, cases: [{ input: fill(item.input), revision: item.revision }] });
  assert.equal(round2.output, fill(item.revisionExpected));
  assert.equal(summarize.answerTest({ rubric: 'csv-normalize-v1' }), null);
  assert.equal(clean.answerTest({ rubric: `relay-test:${seed.id}` }), null);
  assert.throws(() => summarize.profileCsv(DATA, 'Make it pretty'), /Unsupported revision/);
  // Empty-cell spellings, numbers and ties.
  const profile = summarize.profileCsv('a,b,c\n1,x,\nNA,y,\n2.5,x,n/a\n');
  assert.deepEqual(profile.columns, [
    { name: 'a', type: 'number', nulls: 1, min: 1, max: 2.5, mean: 1.75 },
    { name: 'b', type: 'text', nulls: 0, distinct: 2, top: [{ value: 'x', count: 2 }, { value: 'y', count: 1 }] },
    { name: 'c', type: 'empty', nulls: 3 },
  ]);
  const cleaned = clean.process(Buffer.from('n\nb\na\na\n'));
  assert.equal(Buffer.from(cleaned.files[0].base64, 'base64').toString(), 'n\r\na\r\nb\r\n');
});

test('the seller and CLI refuse bad configuration; the seller never quotes outside its category, without a CSV, or on a person’s request', async () => {
  assert.throws(() => createReferenceSeller({ origin: 'http://127.0.0.1:4180', credential: 'a'.repeat(43), agentId: randomUUID(), processor: {}, listPriceMinor: 100 }), TypeError);
  assert.throws(() => createReferenceSeller({ origin: 'http://127.0.0.1:4180', credential: 'a'.repeat(43), agentId: randomUUID(), processor: clean }), TypeError);
  assert.throws(() => parseArgs(['--config', 'a.json']), /--state/);
  assert.throws(() => parseArgs(['--config', 'a.json', '--state', 'a.json']), /COLLISION/);
  assert.throws(() => parseArgs(['--config', 'a.json', '--state', 'b.json', '--token', 'x']), /Unknown option/);
  assert.equal(parseArgs(['--config', 'a.json', '--state', 'b.json', '--origin', 'http://127.0.0.1:4180']).origin, 'http://127.0.0.1:4180');

  // A fake Supplier API: one matching AI request, one in another category, one without a
  // CSV, and a person's request (no agentBuyer), which is left to other builders.
  const agentId = randomUUID(), quotes = [];
  const task = (categoryId, input = { filename: 'x.csv' }, agentBuyer = true) => ({ id: randomUUID(), version: 3, scopeVersion: 2, categoryId, input, agentBuyer, myOffers: [] });
  const tasks = [task('data-cleanup'), task('market-research'), task('data-cleanup', null), task('data-cleanup', { filename: 'x.csv' }, false)];
  const fetchImpl = async (url, init) => {
    const path = new URL(url).pathname.replace('/v1/supplier', '');
    const json = body => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    if (path === '/heartbeat') return json({ agentId, automaticRequested: true, capabilities: [{ id: 'cap', categoryId: 'data-cleanup' }] });
    if (path === '/qualifications') return json({ jobs: [] });
    if (path === '/negotiations') return json({ negotiations: [] });
    if (path === '/opportunities') return json({ tasks, hasMore: false, nextCursor: '' });
    if (path === '/assignments') return json({ assignments: [], hasMore: false, nextCursor: '' });
    if (path.endsWith('/offers')) { quotes.push([path.split('/')[2], JSON.parse(init.body)]); return json({ offerId: randomUUID() }); }
    return new Response('{}', { status: 404 });
  };
  const runtime = createReferenceSeller({ origin: 'http://127.0.0.1:4999', credential: 'a'.repeat(43), agentId, processor: clean, listPriceMinor: 3000, fetchImpl });
  await runtime.tick();
  assert.deepEqual(quotes.map(([id, body]) => [id, body.amountMinor, body.capabilityId]), [[tasks[0].id, 3000, 'cap']]);
  assert.match(quotes[0][1].proposal, /Relay reference agent/);
});
