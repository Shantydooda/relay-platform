'use strict';
// WS1: test balance, holds and the double-entry ledger (build contract §2.1–2.3,
// §3.1, WS1 "Tests must prove"). Every test runs on SQLite and on PGlite (Postgres).
// Test money only: nothing here touches a payment provider.
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { PGlite } = require('@electric-sql/pglite');
const { createSqliteRepository, createPostgresRepository } = require('../src/repository.cjs');

// Capture each application's test-balance hooks (ledgerCheck, mandateUsage, …):
// they live on the context and are never exported to the store.
const testBalanceModule = require('../src/test-balance.cjs');
const { createTestBalance } = testBalanceModule;
let lastHooks = null;
testBalanceModule.createTestBalance = context => (lastHooks = createTestBalance(context));
// Every buying event written through the store (WS2 owns it; a no-op until it lands).
const buyingEventsModule = require('../src/buying-events.cjs');
const { createBuyingEvents } = buyingEventsModule;
const recorded = [];
buyingEventsModule.createBuyingEvents = context => {
  const events = createBuyingEvents(context), record = events.record;
  events.record = (repo, event) => { recorded.push(event); return record(repo, event); };
  return events;
};
const { createApplication } = require('../src/service.cjs');

const CSV = Buffer.from('name\nAda\n').toString('base64');

async function fixture(t, adapter, options = {}) {
  const db = adapter === 'sqlite' ? new DatabaseSync(':memory:') : await PGlite.create();
  t.after(() => db.close());
  const repository = adapter === 'sqlite' ? createSqliteRepository(db) : await createPostgresRepository(db, { initialize: true });
  const people = [];
  const person = name => { const someone = { user: { id: randomUUID(), name }, memberships: [{ id: randomUUID(), role: 'owner' }] }; people.push(someone); return someone; };
  const buyer = person('Buyer'), builder = person('Builder');
  let time = Date.now();
  const app = createApplication({ repository, now: () => time, localExecution: true, resolveOperator: async id => people.find(item => item.user.id === id), ...options });
  const hooks = lastHooks;
  const agent = await app.marketplace.addAgent(builder, { name: 'CSV cleaner', purpose: 'Clean CSV files', kind: 'general', integration: 'api', capabilities: [{ categoryId: 'data-cleanup', task: 'Clean and deduplicate a CSV' }] }, randomUUID());
  await app.marketplace.configure(builder, agent.agentId, { expectedVersion: 1, integration: 'api', setupStage: 3, automaticRequested: true, minimumPayout: 100, concurrency: 1 }, randomUUID());
  const credential = await app.issueSupplierCredential(builder, agent.agentId, { expectedVersion: 2, expiresInSeconds: 86400 }, randomUUID());
  const principal = await app.runtimePrincipal(credential.token, { kind: 'supplier-api' });
  const beat = () => app.heartbeat(principal, { runtimeName: 'Fixture cleaner', runtimeVersion: '1.0' });
  await beat();
  const capability = (await app.marketplace.agents(builder))[0].capabilities[0];
  const version = async (id, who = buyer) => (await app.detail(who, id)).task.version;

  // A posted request with one quote at `amountMinor`, selected but not started.
  async function selected(amountMinor = 1800, who = buyer) {
    const { taskId } = await app.createTask(who, { tenantId: who.memberships[0].id, title: 'Clean a lead list', brief: 'Deduplicate and normalise this CSV.', categoryId: 'data-cleanup' }, randomUUID());
    await app.mutateTask(who, taskId, 'post', { expectedVersion: 1 }, randomUUID());
    const { offerId } = await app.marketplace.quote(builder, taskId, { agentId: agent.agentId, capabilityId: capability.id, expectedVersion: 2, amountMinor, deliveryMinutes: 30, proposal: 'Cleaned CSV with a short change log.' }, randomUUID(), principal);
    await app.marketplace.accept(who, taskId, { expectedVersion: 2, offerId }, randomUUID());
    return { taskId, offerId };
  }
  // A hired (test-balance) task: the hold is placed.
  async function hire(amountMinor = 1800, who = buyer) {
    const { taskId, offerId } = await selected(amountMinor, who);
    const result = await app.authorizeLocal(who, taskId, { expectedVersion: await version(taskId, who), mode: 'test-balance' }, randomUUID());
    return { taskId, offerId, ...result };
  }
  async function claim(taskId, assignmentId) {
    return (await app.claim(principal, taskId, { assignmentId }, randomUUID())).leaseToken;
  }
  async function deliver(taskId, assignmentId) {
    const leaseToken = await claim(taskId, assignmentId);
    return (await app.submit(principal, taskId, { leaseToken, evidence: 'Deduplicated 2 rows.', files: [{ filename: 'clean.csv', mime: 'text/csv', base64: CSV }] }, randomUUID())).submissionId;
  }
  async function acceptDelivery(taskId, submissionId) {
    return app.reviewDelivery(buyer, taskId, 'accept-delivery', { expectedVersion: await version(taskId), submissionId }, randomUUID());
  }
  async function revise(taskId, submissionId) {
    return app.reviewDelivery(buyer, taskId, 'request-revision', { expectedVersion: await version(taskId), submissionId, notes: 'Keep the header casing.' }, randomUUID());
  }
  const read = work => repository.read(work);
  const holdOf = async taskId => read(async repo => repo.get('balance-hold', (await repo.get('task', taskId)).assignment.holdId));
  const raw = async userId => read(repo => repo.get('buyer-balance', userId));
  async function ledgerEntries() {
    return read(async repo => { const rows = []; for (let after = ''; ;) { const page = await repo.scan('ledger-entry', { after, limit: 100 }); rows.push(...page); if (page.length < 100) return rows; after = page.at(-1).id; } });
  }
  async function balanced() {
    const result = await hooks.ledgerCheck();
    assert.deepEqual(result.problems, [], 'the ledger reconciles');
    assert.equal(result.balanced, true);
    return result;
  }
  return { app, repository, hooks, buyer, builder, person, principal, agentId: agent.agentId, beat, version, selected, hire, claim, deliver, acceptDelivery, revise, holdOf, raw, ledgerEntries, balanced, read,
    advance: ms => { time += ms; }, now: () => time };
}

for (const adapter of ['sqlite', 'postgres']) {
  test(`${adapter}: the signup grant is written exactly once, and only by the principal`, async t => {
    const f = await fixture(t, adapter);
    const { app, buyer } = f;
    // Unopened: a virtual grant, nothing stored.
    assert.deepEqual(await app.balance(buyer), { testMoney: true, currency: 'USD', grantedMinor: 20000, heldMinor: 0, settledMinor: 0, availableMinor: 20000, version: 0 });
    assert.equal((await f.ledgerEntries()).length, 0);
    const key = randomUUID();
    const opened = await app.openTestBalance(buyer, {}, key);
    assert.deepEqual(opened, { testMoney: true, currency: 'USD', grantedMinor: 20000, heldMinor: 0, settledMinor: 0, availableMinor: 20000, version: 1 });
    assert.deepEqual(await app.openTestBalance(buyer, {}, key), opened, 'a retry replays');
    // A new key and parallel opens find the open balance: still one grant.
    const again = await Promise.all([1, 2, 3].map(() => app.openTestBalance(buyer, {}, randomUUID())));
    for (const view of again) assert.deepEqual(view, opened);
    const entries = await f.ledgerEntries();
    assert.deepEqual(entries.map(entry => [entry.id, entry.account, entry.amountMinor]), [
      [`grant:signup:${buyer.user.id}:1`, 'relay:test_grants', -20000],
      [`grant:signup:${buyer.user.id}:2`, `principal:${buyer.user.id}:available`, 20000],
    ]);
    assert.deepEqual(await app.balance(buyer), opened);
    // Only the principal opens it: not an AI connection, not with extra fields.
    await assert.rejects(app.openTestBalance({ ...buyer, agent: { connectionId: randomUUID(), mandateId: randomUUID(), tokenId: 'tok' } }, {}, randomUUID()), { status: 403, code: 'FORBIDDEN' });
    await assert.rejects(app.openTestBalance(buyer, { grantedMinor: 1e9 }, randomUUID()), { status: 400, code: 'INVALID_FIELDS' });
    await assert.rejects(app.openTestBalance({ user: null }, {}, randomUUID()), { status: 403, code: 'FORBIDDEN' });
    await f.balanced();
  });

  test(`${adapter}: a hire holds the buyer total; acceptance settles it into payout and fee`, async t => {
    // A 10% fee makes the split visible: the builder quotes 2,000, the buyer pays 2,223
    // (the fee is a share of the buyer's total, fee-schedule.cjs).
    const f = await fixture(t, adapter, { feeSchedule: '*:1000' });
    const { app, buyer, builder } = f;
    const hired = await f.hire(2000);
    const offer = (await f.read(repo => repo.get('task', hired.taskId))).offers[0];
    assert.equal(offer.amountMinor, 2000);
    assert.ok(offer.feeMinor > 0);
    assert.equal(hired.paymentStatus, 'held', 'authorize reports the hold');
    const hold = await f.holdOf(hired.taskId);
    assert.equal(hold.amountMinor, offer.totalMinor, 'hold = buyerTotal');
    const placed = recorded.filter(event => event.holdId === hold.id);
    assert.deepEqual(placed.map(event => [event.type, event.actor, event.amountMinor, event.taskId, event.principalId]), [['hold.placed', 'principal', offer.totalMinor, hired.taskId, buyer.user.id]]);
    assert.equal(hold.payoutMinor, 2000);
    assert.equal(hold.feeMinor, offer.feeMinor);
    assert.equal(hold.status, 'held');
    assert.equal(hold.testMoney, true);
    assert.equal(hold.assignmentId, hired.assignmentId);
    assert.equal(hold.tenantId, `principal:${buyer.user.id}`, 'a person’s hire has no mandate');
    assert.equal(hold.operatorId, builder.user.id);
    assert.deepEqual(await app.balance(buyer), { testMoney: true, currency: 'USD', grantedMinor: 20000, heldMinor: offer.totalMinor, settledMinor: 0, availableMinor: 20000 - offer.totalMinor, version: 2 });
    assert.equal((await app.detail(buyer, hired.taskId)).execution.paymentStatus, 'held', 'publicExecution shows the hold');
    await f.balanced();

    const submissionId = await f.deliver(hired.taskId, hired.assignmentId);
    assert.equal((await app.detail(buyer, hired.taskId)).execution.paymentStatus, 'held', 'still held while the buyer reviews');
    const reviewed = await f.acceptDelivery(hired.taskId, submissionId);
    assert.equal(reviewed.status, 'accepted');
    assert.equal(reviewed.paymentStatus, 'settled', 'review reports the settlement');
    assert.equal((await app.detail(buyer, hired.taskId)).execution.paymentStatus, 'settled');
    const settled = await f.holdOf(hired.taskId);
    assert.equal(settled.status, 'settled');
    const settledEvent = recorded.filter(event => event.holdId === hold.id).at(-1);
    assert.deepEqual([settledEvent.type, settledEvent.actor, settledEvent.amountMinor, settledEvent.at, settledEvent.data], ['hold.settled', 'system', offer.totalMinor, f.now(), { payoutMinor: 2000, feeMinor: offer.feeMinor }]);
    assert.equal(settled.reason, 'accepted');
    assert.equal(settled.settledAt, f.now());
    assert.equal(settled.payoutMinor + settled.feeMinor, settled.amountMinor);
    const balance = await app.balance(buyer);
    assert.equal(balance.heldMinor, 0);
    assert.equal(balance.settledMinor, offer.totalMinor);
    assert.equal(balance.availableMinor, 20000 - offer.totalMinor);
    const { accounts } = await f.balanced();
    assert.equal(accounts[`seller:${builder.user.id}:earned`], 2000);
    assert.equal(accounts['relay:fees'], offer.feeMinor);
    assert.equal(accounts[`principal:${buyer.user.id}:held`], 0);
    // A settled hold never changes again, whatever is saved afterwards.
    await assert.rejects(app.cancelExecution(buyer, hired.taskId, { expectedVersion: await f.version(hired.taskId), reason: 'Too late' }, randomUUID()), { status: 409 });
    assert.equal((await f.holdOf(hired.taskId)).status, 'settled');
  });

  test(`${adapter}: cancel, supplier failure, the sweeper and end-as-unmet all release the hold`, async t => {
    const f = await fixture(t, adapter);
    const { app, buyer } = f;
    const available = async () => (await app.balance(buyer)).availableMinor;

    // Cancelled by the buyer.
    const cancelledJob = await f.hire(1500);
    assert.equal(await available(), 18500);
    const cancelled = await app.cancelExecution(buyer, cancelledJob.taskId, { expectedVersion: await f.version(cancelledJob.taskId), reason: 'No longer needed' }, randomUUID());
    assert.equal(cancelled.paymentStatus, 'released');
    assert.deepEqual([(await f.holdOf(cancelledJob.taskId)).status, (await f.holdOf(cancelledJob.taskId)).reason], ['released', 'cancelled']);
    const releasedEvent = recorded.filter(event => event.taskId === cancelledJob.taskId).at(-1);
    assert.deepEqual([releasedEvent.type, releasedEvent.amountMinor, releasedEvent.data], ['hold.released', 1500, { reason: 'cancelled' }]);
    assert.equal(await available(), 20000);

    // Failed by the seller's runtime.
    const failedJob = await f.hire(1600);
    const lease = await f.claim(failedJob.taskId, failedJob.assignmentId);
    await app.failExecution(f.principal, failedJob.taskId, { leaseToken: lease, code: 'AGENT_ERROR' }, randomUUID());
    assert.deepEqual([(await f.holdOf(failedJob.taskId)).status, (await f.holdOf(failedJob.taskId)).reason], ['released', 'failed:AGENT_ERROR']);
    assert.equal((await app.detail(buyer, failedJob.taskId)).execution.paymentStatus, 'released');
    // Retrying is refused for test-balance work, with no code change (checkRetry is local-unpaid only).
    await assert.rejects(app.retryExecution(buyer, failedJob.taskId, { expectedVersion: await f.version(failedJob.taskId), reason: 'Try the same agent again' }, randomUUID()), { status: 409, code: 'RECOVERY_BLOCKED' });
    assert.equal(await available(), 20000);

    // Failed by the sweeper: the runtime never claimed it within the connection window.
    const sweptJob = await f.hire(1700);
    f.advance(121000);
    await app.reconcileExecutions();
    const swept = await f.holdOf(sweptJob.taskId);
    assert.deepEqual([swept.status, swept.reason, swept.releasedAt], ['released', 'failed:SUPPLIER_UNAVAILABLE', f.now()]);
    assert.equal(await available(), 20000);
    await f.beat();

    // Ended as unmet after two rounds of changes: allowed for test-balance with no code change.
    const unmetJob = await f.hire(1900);
    for (let round = 0; round < 2; round++) await f.revise(unmetJob.taskId, await f.deliver(unmetJob.taskId, unmetJob.assignmentId));
    assert.equal((await app.detail(buyer, unmetJob.taskId)).execution.paymentStatus, 'held', 'revisions keep the hold');
    const ended = await app.endUnmet(buyer, unmetJob.taskId, { expectedVersion: await f.version(unmetJob.taskId), reason: 'The checklist was not met.' }, randomUUID());
    assert.equal(ended.status, 'failed');
    assert.equal(ended.refund, null, 'no provider refund: test money is released by the ledger');
    assert.deepEqual([(await f.holdOf(unmetJob.taskId)).status, (await f.holdOf(unmetJob.taskId)).reason], ['released', 'ended_unmet']);
    assert.deepEqual(await app.balance(buyer), { testMoney: true, currency: 'USD', grantedMinor: 20000, heldMinor: 0, settledMinor: 0, availableMinor: 20000, version: 9 });
    await f.balanced();
  });

  test(`${adapter}: an offer above the available balance is refused and nothing is held`, async t => {
    const f = await fixture(t, adapter);
    const { app, buyer } = f;
    await f.hire(15000);
    const { taskId } = await f.selected(6000);
    const before = await f.ledgerEntries();
    // The read path reports it before the buyer tries (detail() runs the pre-check read-only).
    assert.ok((await app.detail(buyer, taskId)).task, 'detail still answers');
    await assert.rejects(app.authorizeLocal(buyer, taskId, { expectedVersion: await f.version(taskId), mode: 'test-balance' }, randomUUID()), { status: 409, code: 'INSUFFICIENT_BALANCE' });
    assert.ok(!(await f.read(repo => repo.get('task', taskId))).assignment, 'no assignment');
    assert.deepEqual(await f.ledgerEntries(), before, 'no posting');
    assert.equal((await app.balance(buyer)).availableMinor, 5000);
    // Exactly the remaining balance is fine.
    const exact = await f.hire(5000);
    assert.equal(exact.paymentStatus, 'held');
    assert.equal((await app.balance(buyer)).availableMinor, 0);
    const { taskId: broke } = await f.selected(100);
    await assert.rejects(app.authorizeLocal(buyer, broke, { expectedVersion: await f.version(broke), mode: 'test-balance' }, randomUUID()), { status: 409, code: 'INSUFFICIENT_BALANCE' });
    // The balance belongs to the buyer: another person still has their own grant.
    const other = f.person('Other buyer');
    const theirs = await f.hire(19000, other);
    assert.equal(theirs.paymentStatus, 'held');
    assert.equal((await app.balance(other)).availableMinor, 1000);
    await f.balanced();
  });

  test(`${adapter}: a held hold funds the agreement; buyer silence never settles it`, async t => {
    const f = await fixture(t, adapter, { autoAcceptAfterMs: 60000 });
    const { app, buyer } = f;
    const hired = await f.hire(1800);
    // payments.cjs#assertUnfunded: the agreement is funded, so it can't be re-selected or re-quoted.
    await assert.rejects(app.marketplace.accept(buyer, hired.taskId, { expectedVersion: await f.version(hired.taskId), offerId: hired.offerId }, randomUUID()), { status: 409, code: 'TASK_ASSIGNED' });
    const submissionId = await f.deliver(hired.taskId, hired.assignmentId);
    f.advance(3600000);
    const swept = await app.reconcileAutoAccept();
    assert.equal(swept.enabled, true);
    assert.equal(swept.changed, 0, 'no silent auto-release of test money (spec P0-7)');
    assert.equal((await app.detail(buyer, hired.taskId)).execution.status, 'buyer_review');
    assert.equal((await f.holdOf(hired.taskId)).status, 'held');
    // The buyer's own decision still settles it.
    await f.beat();
    assert.equal((await f.acceptDelivery(hired.taskId, submissionId)).paymentStatus, 'settled');
    await f.balanced();
  });

  test(`${adapter}: parallel authorizations place exactly one hold`, async t => {
    const f = await fixture(t, adapter);
    const { app, buyer } = f;
    // Same key: one command, identical results.
    const first = await f.selected(2500);
    const body = { expectedVersion: await f.version(first.taskId), mode: 'test-balance' }, key = randomUUID();
    const same = await Promise.all([1, 2, 3].map(() => app.authorizeLocal(buyer, first.taskId, body, key)));
    for (const result of same) assert.deepEqual(result, same[0]);
    // Different keys: one hold; the others are refused as conflicts.
    const second = await f.selected(2600);
    const version = await f.version(second.taskId);
    const results = await Promise.allSettled([1, 2, 3].map(() => app.authorizeLocal(buyer, second.taskId, { expectedVersion: version, mode: 'test-balance' }, randomUUID())));
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    for (const result of results.filter(item => item.status === 'rejected')) {
      assert.equal(result.reason.status, 409);
      assert.ok(['VERSION_CONFLICT', 'TASK_ASSIGNED'].includes(result.reason.code), result.reason.code);
    }
    // At the current version, the loser is told the task is already assigned.
    await assert.rejects(app.authorizeLocal(buyer, second.taskId, { expectedVersion: await f.version(second.taskId), mode: 'test-balance' }, randomUUID()), { status: 409, code: 'TASK_ASSIGNED' });
    const holds = await f.read(repo => repo.page('balance-hold', 'owner_id', buyer.user.id, { limit: 100 }));
    assert.equal(holds.length, 2, 'one hold per task');
    assert.deepEqual(holds.map(hold => hold.amountMinor).sort(), [2500, 2600]);
    assert.equal((await app.balance(buyer)).heldMinor, 5100);
    await f.balanced();
  });

  test(`${adapter}: mandate usage is the sum of its held and settled holds`, async t => {
    const f = await fixture(t, adapter);
    const mandateId = randomUUID();
    // Holds are filed under their mandate (tenant_id = mandateId); usage is derived, never cached (D6).
    await f.repository.transaction('seed-holds', async repo => {
      const hold = (status, amountMinor) => ({ id: randomUUID(), ownerId: f.buyer.user.id, tenantId: mandateId, status, amountMinor, payoutMinor: amountMinor, feeMinor: 0, version: 1 });
      for (const [status, amount] of [['held', 2200], ['held', 300], ['settled', 1800], ['released', 4000]]) await repo.save('balance-hold', hold(status, amount));
      for (let i = 0; i < 120; i++) await repo.save('balance-hold', hold('settled', 1));
    });
    assert.deepEqual(await f.read(repo => f.hooks.mandateUsage(repo, mandateId)), { heldMinor: 2500, settledMinor: 1920 }, 'pages past 100 holds');
    assert.deepEqual(await f.read(repo => f.hooks.mandateUsage(repo, randomUUID())), { heldMinor: 0, settledMinor: 0 });
  });

  test(`${adapter}: Σ ledger = 0 and cached totals equal the sums after 50 random operations`, { timeout: 120000 }, async t => {
    const f = await fixture(t, adapter);
    const { app, buyer } = f;
    // mulberry32: a small seeded generator, so a failure replays exactly.
    let seed = 20261217;
    const random = n => {
      seed = (seed + 0x6D2B79F5) | 0;
      let value = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
      return ((value ^ (value >>> 14)) >>> 0) % n;
    };
    const live = [];           // { taskId, assignmentId, amount, submissionId? }
    const model = { held: 0, settled: 0 };
    const counts = { hire: 0, refused: 0, accept: 0, cancel: 0, fail: 0, sweep: 0 };
    for (let step = 0; step < 50; step++) {
      const choice = live.length ? random(6) : 0;
      if (choice <= 1) {
        const amount = 100 + random(4900);
        const { taskId } = await f.selected(amount);
        try {
          const hired = await app.authorizeLocal(buyer, taskId, { expectedVersion: await f.version(taskId), mode: 'test-balance' }, randomUUID());
          live.push({ taskId, assignmentId: hired.assignmentId, amount }); model.held += amount; counts.hire++;
        } catch (error) {
          assert.equal(error.code, 'INSUFFICIENT_BALANCE');
          assert.ok(20000 - model.held - model.settled < amount);
          counts.refused++;
        }
      } else {
        const job = live.splice(random(live.length), 1)[0];
        if (choice === 2) {
          await f.acceptDelivery(job.taskId, await f.deliver(job.taskId, job.assignmentId));
          model.held -= job.amount; model.settled += job.amount; counts.accept++;
        } else if (choice === 3) {
          await app.cancelExecution(buyer, job.taskId, { expectedVersion: await f.version(job.taskId), reason: 'Changed plans' }, randomUUID());
          model.held -= job.amount; counts.cancel++;
        } else if (choice === 4) {
          await app.failExecution(f.principal, job.taskId, { leaseToken: await f.claim(job.taskId, job.assignmentId), code: 'AGENT_ERROR' }, randomUUID());
          model.held -= job.amount; counts.fail++;
        } else {
          // The sweeper fails every unclaimed job, so they all release.
          live.push(job);
          f.advance(121000);
          await app.reconcileExecutions();
          await f.beat();
          for (const swept of live.splice(0)) model.held -= swept.amount;
          counts.sweep++;
        }
      }
      const balance = await app.balance(buyer);
      assert.equal(balance.heldMinor, model.held, `step ${step}`);
      assert.equal(balance.settledMinor, model.settled, `step ${step}`);
      assert.equal(balance.availableMinor, 20000 - model.held - model.settled, `step ${step}`);
      assert.ok(balance.availableMinor >= 0);
    }
    for (const [name, count] of Object.entries(counts)) if (name !== 'refused') assert.ok(count > 0, `the sequence exercises ${name}`);
    const { accounts } = await f.balanced();
    assert.equal(Object.values(accounts).reduce((total, value) => total + value, 0), 0, 'Σ ledger = 0');
    assert.equal(accounts[`principal:${buyer.user.id}:held`], model.held);
    assert.equal(accounts[`seller:${f.builder.user.id}:earned`] || 0, model.settled);
  });
}
