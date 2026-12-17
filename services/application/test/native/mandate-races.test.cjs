'use strict';
// WS2 races on native Postgres (build contract §10 WS2, D6): two processes'
// worth of connections hiring at once. The mandate row lock taken in
// lockAndConsume (inside placeHold) must serialize hires under one mandate, and
// the task row lock must serialize two accepts on one task.
require('../helpers/mandate-fixture.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { readConfig, adminPool, migrateLocal } = require('../../scripts/local-postgres.cjs');
const { openLocalPostgres } = require('../../src/postgres.cjs');
const { mandateFixture } = require('../helpers/mandate-fixture.cjs');
const { createApplication } = require('../../src/service.cjs');

async function database(t) {
  const config = readConfig(), name = 'relay_mandate_qa_' + Date.now() + '_' + Math.floor(Math.random() * 1000), admin = adminPool(config);
  const opened = [];
  await admin.query(`CREATE DATABASE ${name} OWNER relay_migrator`);
  t.after(async () => { for (const item of opened) await item.close(); await admin.query(`DROP DATABASE ${name}`); await admin.end(); });
  await admin.query(`REVOKE ALL ON DATABASE ${name} FROM PUBLIC`);
  await admin.query(`GRANT CONNECT ON DATABASE ${name} TO relay_app`);
  const qa = { ...config, runtime: { ...config.runtime, database: name }, migrator: { ...config.migrator, database: name } };
  await migrateLocal(qa);
  const open = async () => { const connection = await openLocalPostgres(qa.runtime); opened.push(connection); return connection; };
  return { open };
}

// A second application on its own pool, sharing the fixture's clock and identities.
function twin(f, repository) {
  const actors = [f.principal, f.builder];
  return createApplication({ repository, now: f.now, localExecution: true, resolveOperator: async id => actors.find(actor => actor.user.id === id) });
}

test('native: two hires under one mandate whose sum exceeds what is left → exactly one hold', async t => {
  const db = await database(t);
  const first = await db.open(), second = await db.open();
  const f = await mandateFixture(first.repository);
  const other = twin(f, second.repository);
  const mandate = await f.createMandate({ totalMinor: 3000, perHireCapMinor: 2000 });
  // Two connections under one mandate, each with its own request and quote.
  const aiA = f.ai(mandate.id), aiB = f.ai(mandate.id);
  // Different sellers, so the agent row lock in checkStart can't serialize the two
  // hires: only the mandate row lock stands between them and a breach.
  const one = await f.quoted(aiA, { amountMinor: 2000 });
  const two = await f.quoted(aiB, { amountMinor: 2000, seller: await f.sellerAgent('Second cleaner', 'data-cleanup') });
  for (let round = 0; round < 3; round++) {
    const results = await Promise.allSettled([
      f.app.acceptOffer(aiA, one.taskId, { offerId: one.offerId, expectedVersion: one.version }, randomUUID()),
      other.acceptOffer(aiB, two.taskId, { offerId: two.offerId, expectedVersion: two.version }, randomUUID()),
    ]);
    const outcomes = results.map(item => item.status === 'fulfilled' ? item.value.status : item.reason.code);
    if (round === 0) {
      assert.equal(outcomes.filter(item => item === 'hired').length, 1, JSON.stringify(outcomes));
      assert.ok(outcomes.every(item => ['hired', 'needs_approval', 'APPROVAL_REQUIRED'].includes(item)), JSON.stringify(outcomes));
    } else {
      // Retries on the stale versions never add a hold.
      assert.ok(outcomes.every(item => item !== 'hired'), JSON.stringify(outcomes));
    }
  }
  const holds = await f.holds(mandate.id);
  assert.equal(holds.length, 1);
  assert.ok(holds.reduce((sum, hold) => sum + hold.amountMinor, 0) <= 3000, 'zero mandate breaches');
  assert.equal((await f.app.mandate(f.principal, mandate.id)).remainingMinor, 1000);
});

test('native: two simultaneous accepts on one task → one hold; same key → identical results; different keys → TASK_ASSIGNED', async t => {
  const db = await database(t);
  const first = await db.open(), second = await db.open();
  const f = await mandateFixture(first.repository);
  const other = twin(f, second.repository);
  const mandate = await f.createMandate();
  const ai = f.ai(mandate.id);

  const same = await f.quoted(ai);
  const requestKey = randomUUID();
  const body = { offerId: same.offerId, expectedVersion: same.version };
  const [a, b] = await Promise.all([f.app.acceptOffer(ai, same.taskId, body, requestKey), other.acceptOffer(ai, same.taskId, body, requestKey)]);
  assert.equal(a.status, 'hired');
  assert.deepEqual(a, b);

  const different = await f.quoted(ai);
  const results = await Promise.allSettled([
    f.app.acceptOffer(ai, different.taskId, { offerId: different.offerId, expectedVersion: different.version }, randomUUID()),
    other.acceptOffer(ai, different.taskId, { offerId: different.offerId, expectedVersion: different.version }, randomUUID()),
  ]);
  assert.equal(results.filter(item => item.status === 'fulfilled' && item.value.status === 'hired').length, 1);
  assert.equal(results.find(item => item.status === 'rejected')?.reason.code, 'TASK_ASSIGNED');
  const holds = await f.holds(mandate.id);
  assert.deepEqual(holds.map(hold => hold.taskId).sort(), [same.taskId, different.taskId].sort());

  // An approval is consumed by exactly one hold even when the approved hire is raced.
  const big = await f.quoted(ai, { amountMinor: 4000 });
  const asked = await f.app.acceptOffer(ai, big.taskId, { offerId: big.offerId, expectedVersion: big.version }, randomUUID());
  await f.app.decideMandateApproval(f.principal, asked.approvalId, { decision: 'approve', expectedVersion: 1 }, randomUUID());
  const version = await f.version(big.taskId);
  const raced = await Promise.allSettled([
    f.app.acceptOffer(ai, big.taskId, { offerId: big.offerId, expectedVersion: version }, randomUUID()),
    other.acceptOffer(ai, big.taskId, { offerId: big.offerId, expectedVersion: version }, randomUUID()),
  ]);
  assert.equal(raced.filter(item => item.status === 'fulfilled' && item.value.status === 'hired').length, 1);
  assert.equal((await f.approval(asked.approvalId)).status, 'used');
  assert.equal((await f.holds(mandate.id)).filter(hold => hold.taskId === big.taskId).length, 1);
});

test('native: checkHire runs in a read-only transaction; detail of a task with a pending approval succeeds', async t => {
  const db = await database(t);
  const f = await mandateFixture((await db.open()).repository);
  const mandate = await f.createMandate();
  const ai = f.ai(mandate.id);
  const job = await f.quoted(ai, { amountMinor: 4000 });
  assert.equal((await f.app.acceptOffer(ai, job.taskId, { offerId: job.offerId, expectedVersion: job.version }, randomUUID())).status, 'needs_approval');
  assert.equal((await f.app.detail(ai, job.taskId)).task.id, job.taskId);
  await assert.rejects(f.repository.read(async repo => {
    const task = await repo.get('task', job.taskId);
    return f.context.mandates.checkHire(repo, ai, task, task.offers[0]);
  }), { code: 'APPROVAL_REQUIRED' }, 'a domain refusal, not a write in a READ ONLY transaction');
});
