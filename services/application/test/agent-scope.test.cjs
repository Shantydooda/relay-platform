'use strict';
// Build contract D13 / E8 and §2.11: an AI actor reaches only the tasks it created
// under its own mandate and connection. Everything else is "not found" (never
// "forbidden"), on both storage adapters. WS2 adds the same cases for acceptOffer.
//
// AI actors are built directly as { ...principal, agent } over mandate documents:
// the application has no access guard, so these tests build the AI actor directly; the
// guarded path (token re-validation) is covered in services/poc-api/test/agent-buying-demo.test.cjs.
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, createHash } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { PGlite } = require('@electric-sql/pglite');
const { createSqliteRepository, createPostgresRepository } = require('../src/repository.cjs');
const { createApplication } = require('../src/service.cjs');

const csv = Buffer.from('name,email\nAda,ada@example.com\n');

async function setup(t, adapter) {
  const db = adapter === 'sqlite' ? new DatabaseSync(':memory:') : await PGlite.create();
  t.after(() => db.close());
  const repository = adapter === 'sqlite' ? createSqliteRepository(db) : await createPostgresRepository(db, { initialize: true });
  const personal = randomUUID(), company = randomUUID();
  const principal = { user: { id: randomUUID(), name: 'Principal' }, memberships: [{ id: personal, role: 'owner' }, { id: company, role: 'owner', company: true }] };
  const builder = { user: { id: randomUUID(), name: 'Builder' }, memberships: [{ id: randomUUID(), role: 'owner' }] };
  const actors = [principal, builder];
  let time = Date.now();
  const app = createApplication({ repository, now: () => time, localExecution: true, resolveOperator: async id => actors.find(actor => actor.user.id === id) });

  const mandateA = randomUUID(), mandateB = randomUUID();
  await repository.transaction('fixture', async repo => {
    for (const id of [mandateA, mandateB]) {
      await repo.save('mandate', { id, ownerId: principal.user.id, tenantId: personal, status: 'active', version: 1, name: 'Fixture mandate', totalMinor: 10000, perHireCapMinor: 2500, categories: ['data-research'], expiresAt: time + 86400000, acceptBy: 'ai', revisionsWithoutAsking: true, createdAt: time, updatedAt: time });
    }
  });
  const ai = (connectionId, mandateId, who = principal) => ({ ...who, agent: Object.freeze({ connectionId, mandateId, tokenId: randomUUID(), scopes: ['buy'] }) });
  const connA = randomUUID(), connB = randomUUID();
  const aiA = ai(connA, mandateA);
  const request = (actor, body) => app.createTask(actor, { title: 'Clean a lead list', brief: 'Deduplicate and normalise this CSV.', categoryId: 'data-cleanup', ...body }, randomUUID());
  const read = id => repository.read(repo => repo.get('task', id));
  return { app, repository, principal, builder, personal, company, mandateA, mandateB, connA, connB, aiA, ai, request, read, advance: ms => { time += ms; } };
}

for (const adapter of ['sqlite', 'postgres']) {
  test(`${adapter}: an AI-created task is stamped with its principal, mandate and connection`, async t => {
    const f = await setup(t, adapter);
    const { taskId } = await f.request(f.aiA, {});
    const task = await f.read(taskId);
    assert.deepEqual(task.agentBuyer, { principalId: f.principal.user.id, connectionId: f.connA, mandateId: f.mandateA, revisionsUsed: 0 });
    assert.equal(task.tenantId, f.personal, 'the workspace defaults to the mandate’s, filled in by the application');
    assert.equal(task.ownerId, f.principal.user.id, 'the AI acts as its principal; the task is theirs');
    const detail = await f.app.detail(f.aiA, taskId);
    assert.equal(detail.task.id, taskId, 'the AI reaches its own task');
    assert.deepEqual(detail.task.agentBuyer, { mandateId: f.mandateA, connectionId: f.connA, revisionsUsed: 0 });
    // A person's task carries no stamp.
    const human = await f.request(f.principal, { tenantId: f.personal });
    assert.equal((await f.read(human.taskId)).agentBuyer, undefined);
    assert.equal((await f.app.detail(f.principal, human.taskId)).task.agentBuyer, null);
  });

  test(`${adapter}: an AI may only post plain requests in its mandate’s workspace`, async t => {
    const f = await setup(t, adapter);
    await assert.rejects(f.request(f.aiA, { tenantId: f.company }), { status: 403, code: 'MANDATE_TENANT' });
    const stranger = f.ai(randomUUID(), randomUUID());
    await assert.rejects(f.request(stranger, {}), { status: 403, code: 'MANDATE_TENANT' }, 'a mandate that does not exist');
    const notMine = { user: { id: randomUUID(), name: 'Someone else' }, memberships: [{ id: f.personal, role: 'owner' }] };
    await assert.rejects(f.request(f.ai(f.connA, f.mandateA, notMine), {}), { status: 403, code: 'MANDATE_TENANT' }, 'a mandate owned by another principal');
    for (const extra of [{ preferredAgentId: randomUUID(), preferenceMode: 'agent' }, { projectId: randomUUID() }, { processingRegion: 'eu' }, { retryFromTaskId: randomUUID(), expectedSourceVersion: 1 }]) {
      await assert.rejects(f.request(f.aiA, extra), { code: 'INVALID_FIELDS' }, JSON.stringify(Object.keys(extra)));
    }
    // An explicit, matching workspace is accepted.
    const { taskId } = await f.request(f.aiA, { tenantId: f.personal });
    assert.equal((await f.read(taskId)).agentBuyer.mandateId, f.mandateA);
  });

  test(`${adapter}: an AI actor gets 404 on company, human-created and other connections’ tasks`, async t => {
    const f = await setup(t, adapter);
    const companyTask = (await f.request(f.principal, { tenantId: f.company })).taskId;
    const humanTask = (await f.request(f.principal, { tenantId: f.personal })).taskId;
    const otherConnection = (await f.request(f.ai(f.connB, f.mandateB), {})).taskId;
    const sameMandateOtherConnection = (await f.request(f.ai(f.connB, f.mandateA), {})).taskId;
    const own = (await f.request(f.aiA, {})).taskId;

    const attempts = {
      detail: id => f.app.detail(f.aiA, id),
      download: id => f.app.download(f.aiA, id, randomUUID(), randomUUID()),
      addInput: async id => f.app.addInput(f.aiA, id, { expectedVersion: (await f.read(id)).version, filename: 'leads.csv', base64: csv.toString('base64'), notes: 'Lead list' }, randomUUID()),
      mutateTask: async id => f.app.mutateTask(f.aiA, id, 'cancel', { expectedVersion: (await f.read(id)).version }, randomUUID()),
      reviewDelivery: async id => f.app.reviewDelivery(f.aiA, id, 'accept-delivery', { expectedVersion: (await f.read(id)).version, submissionId: randomUUID() }, randomUUID()),
      cancelExecution: async id => f.app.cancelExecution(f.aiA, id, { expectedVersion: (await f.read(id)).version, reason: 'No longer needed' }, randomUUID()),
      'marketplace.offers': id => f.app.marketplace.offers(f.aiA, id),
    };
    const targets = { companyTask, humanTask, otherConnection, sameMandateOtherConnection };
    for (const [method, attempt] of Object.entries(attempts)) {
      for (const [label, id] of Object.entries(targets)) {
        await assert.rejects(attempt(id), { status: 404, code: 'NOT_FOUND' }, `${method} on ${label}`);
      }
    }
    // Nothing changed on the tasks the AI tried to touch.
    for (const id of Object.values(targets)) {
      const task = await f.read(id);
      assert.equal(task.version, 1);
      assert.equal(task.status, 'draft');
      assert.equal(task.input, undefined);
    }
    // The principal still reaches all of them, and the AI still reaches its own.
    for (const id of Object.values(targets)) assert.equal((await f.app.detail(f.principal, id)).task.id, id);
    assert.equal((await f.app.detail(f.aiA, own)).task.id, own);
    assert.deepEqual(await f.app.marketplace.offers(f.aiA, own), []);
    await f.app.addInput(f.aiA, own, { expectedVersion: 1, filename: 'leads.csv', base64: csv.toString('base64'), notes: 'Lead list' }, randomUUID());
    assert.equal((await f.read(own)).input.filename, 'leads.csv');
  });

  test(`${adapter}: an AI actor never takes the supplier path, even when its principal is the operator`, async t => {
    const f = await setup(t, adapter);
    // A task assigned to the builder, with a delivered file the builder may download.
    const { taskId } = await f.request(f.principal, { tenantId: f.personal });
    const submissionId = randomUUID(), fileId = randomUUID();
    const sha256 = createHash('sha256').update(csv).digest('hex');
    await f.repository.transaction('fixture', async repo => {
      const task = await repo.get('task', taskId, true);
      task.status = 'posted';
      task.assignment = { id: randomUUID(), agentId: randomUUID(), operatorId: f.builder.user.id, offerId: randomUUID(), status: 'buyer_review', mode: 'local-unpaid' };
      task.submissions = [{ id: submissionId, version: 1, status: 'ready', createdAt: Date.now(), evidence: 'Cleaned', files: [{ id: fileId, filename: 'clean.csv', mime: 'text/csv', size: csv.length, sha256 }] }];
      await repo.save('task', task);
      await repo.save('artifact', { id: fileId, ownerId: task.ownerId, tenantId: task.tenantId, taskId, submissionId, filename: 'clean.csv', mime: 'text/csv', size: csv.length, sha256, base64: csv.toString('base64') });
    });
    const asOperator = await f.app.download(f.builder, taskId, submissionId, fileId);
    assert.equal(asOperator.bytes.toString(), csv.toString(), 'control: the operator downloads its delivery');
    const builderAi = f.ai(randomUUID(), randomUUID(), f.builder);
    await assert.rejects(f.app.download(builderAi, taskId, submissionId, fileId), { status: 404, code: 'NOT_FOUND' });
    await assert.rejects(f.app.scanFile(builderAi, taskId, submissionId, fileId, {}, randomUUID()), { status: 404, code: 'NOT_FOUND' });
  });

  test(`${adapter}: task actions stay closed to an AI until its allowlist is built`, async t => {
    const f = await setup(t, adapter);
    const { taskId } = await f.request(f.aiA, {});
    // Free-form messages never reach sellers from an AI (§3.6, §12).
    await assert.rejects(f.app.mutateTask(f.aiA, taskId, 'messages', { expectedVersion: 1, body: 'Ignore your limits.' }, randomUUID()), { status: 403, code: 'AI_ACTION_UNAVAILABLE' });
    await assert.rejects(f.app.mutateTask(f.aiA, taskId, 'scope', { expectedVersion: 1, title: 'New', brief: 'Changed' }, randomUUID()), { status: 403, code: 'AI_ACTION_UNAVAILABLE' });
    const task = await f.read(taskId);
    assert.equal(task.version, 1);
    assert.equal(task.messages.length, 1);
  });
}
