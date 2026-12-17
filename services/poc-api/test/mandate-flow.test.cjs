'use strict';
// WS2 cookie routes (build contract §4.3): mandates, approvals, AI activity,
// receipts and the web hire, on a real localhost server with local identity and
// in-memory SQLite. Ports 4255–4258 (WS2); never 4180.
//
// The AI actor is a real connection (helpers/ai-connection.cjs) calling the
// store directly; the MCP and /v1/buyer paths are covered elsewhere.
const { connectAi } = require('../../application/test/helpers/ai-connection.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { openDatabase } = require('../src/database.cjs');
const { createUnifiedLocalStore } = require('../src/unified-store.cjs');
const { createApp } = require('../src/app.cjs');
const { createSupplierClient } = require('../../../packages/supplier-sdk/src/index.cjs');

async function serve(t, port, { localExecution = true } = {}) {
  const authDb = openDatabase(':memory:'), applicationDb = new DatabaseSync(':memory:');
  const store = await createUnifiedLocalStore({ authDb, applicationDb, localExecution });
  const origin = `http://127.0.0.1:${port}`;
  const server = createApp({ store, origin, logger: { error: () => {} } });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); authDb.close(); applicationDb.close(); }));
  async function request(path, account, body, method = body ? 'POST' : 'GET', { csrf = true } = {}) {
    const response = await fetch(origin + path, {
      method, signal: AbortSignal.timeout(10000),
      headers: { Origin: origin, ...(account ? { Cookie: `relay_local_session_${port}=${account.session}` } : {}),
        ...(body ? { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf ? account?.actor.csrf || '' : '', 'Idempotency-Key': randomUUID() } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, body: await response.json() };
  }
  async function account(name) {
    const session = await store.register({ name: `QA ${name}`, email: `${name}-${randomUUID().slice(0, 8)}@example.test`, password: `Local QA ${randomUUID()}`, workspace: name === 'builder' ? 'builder' : 'buyer' }, name);
    return { session, actor: await store.principal(session) };
  }
  return { store, origin, request, account };
}

// A builder with one connected data-cleanup agent quoting over the Supplier API.
async function seller(server) {
  const { store, origin } = server;
  const builder = await server.account('builder');
  const { agentId } = await store.marketplace.addAgent(builder.actor, { name: 'QA cleaner', purpose: 'Clean CSV files', kind: 'general', integration: 'api', capabilities: [{ categoryId: 'data-cleanup', task: 'Clean CSV' }] }, randomUUID());
  const agent = async () => (await store.marketplace.agents(builder.actor)).find(item => item.id === agentId);
  await store.marketplace.configure(builder.actor, agentId, { expectedVersion: (await agent()).version, integration: 'api', setupStage: 3, automaticRequested: true, minimumPayout: 100, concurrency: 2 }, randomUUID());
  const credential = await store.issueSupplierCredential(builder.actor, agentId, { expectedVersion: (await agent()).version, expiresInSeconds: 3600 }, randomUUID());
  const client = createSupplierClient({ origin, token: credential.token });
  await client.heartbeat({ runtimeName: 'QA cleaner', runtimeVersion: '1' });
  await store.setNegotiationRules(builder.actor, agentId, { floorMinor: 100, maxDiscountPct: 90, acceptAiBuyers: true, expectedVersion: (await agent()).version }, randomUUID());
  const capabilityId = (await agent()).capabilities[0].id;
  const quote = (taskId, amountMinor, expectedVersion = 2) => client.quote(taskId, { agentId, capabilityId, expectedVersion, amountMinor, deliveryMinutes: 30, proposal: 'Cleaned CSV.' }, randomUUID());
  return { builder, quote };
}

test('principal routes: mandates, approval decision, receipt, AI activity and the web hire', async t => {
  const server = await serve(t, 4255);
  const { request, store } = server;
  const principal = await server.account('principal');
  const { quote } = await seller(server);

  // Mandates.
  const body = { name: 'Research buying', totalMinor: 10000, perHireCapMinor: 2500, categories: ['data-research'], expiresAt: Date.now() + 7 * 86400000, acceptBy: 'ai', revisionsWithoutAsking: true };
  assert.equal((await request('/api/mandates', principal, body, 'POST', { csrf: false })).status, 403, 'CSRF is required');
  const created = await request('/api/mandates', principal, body);
  assert.equal(created.status, 201);
  const mandate = created.body;
  assert.equal(mandate.remainingMinor, 10000);
  assert.equal(mandate.testMoney, true);
  assert.deepEqual((await request('/api/mandates', principal)).body.map(item => item.id), [mandate.id]);
  assert.equal((await request(`/api/mandates/${mandate.id}`, principal)).body.version, 1);
  const edited = await request(`/api/mandates/${mandate.id}`, principal, { name: 'Data buying', expectedVersion: 1 }, 'PATCH');
  assert.equal(edited.status, 200);
  assert.equal(edited.body.name, 'Data buying');
  const invalid = await request('/api/mandates', principal, { ...body, perHireCapMinor: 20000 });
  assert.deepEqual([invalid.status, invalid.body.error.code], [400, 'INVALID_INPUT']);
  const stranger = await server.account('stranger');
  assert.equal((await request(`/api/mandates/${mandate.id}`, stranger)).status, 404);

  // The AI asks for a $40 hire; the principal approves on the web; the AI hires.
  const { actor: ai } = await connectAi(store, principal.actor, mandate.id);
  const { taskId } = await store.createTask(ai, { title: 'Summarize a CSV', brief: 'Profile this data.', categoryId: 'data-cleanup' }, randomUUID());
  await store.mutateTask(principal.actor, taskId, 'post', { expectedVersion: 1 }, randomUUID());
  const { offerId } = await quote(taskId, 4000);
  const version = async () => (await store.detail(principal.actor, taskId)).task.version;
  const asked = await store.acceptOffer(ai, taskId, { offerId, expectedVersion: await version() }, randomUUID());
  assert.equal(asked.status, 'needs_approval');
  const approvals = await request('/api/mandate-approvals?status=pending', principal);
  assert.equal(approvals.status, 200);
  assert.deepEqual(approvals.body.map(item => [item.id, item.amountMinor, item.reasons]), [[asked.approvalId, 4000, ['PER_HIRE_CAP']]]);
  // The screen's grouped view (agent-buying-ui.js approvalRow): task, offer and mandate, never seller rules.
  const [card] = approvals.body;
  assert.deepEqual([card.task.title, card.offer.agentName, card.offer.totalMinor, card.offer.deliveryMinutes, card.mandate.name, card.mandate.perHireCapMinor],
    ['Summarize a CSV', 'QA cleaner', 4000, 30, 'Data buying', 2500]);
  assert.doesNotMatch(JSON.stringify(approvals.body), /floorMinor|maxDiscountPct|autoAcceptMinor/);
  assert.equal((await request('/api/mandate-approvals?status=nope', principal)).status, 400);
  assert.equal((await request(`/api/mandate-approvals/${asked.approvalId}`, stranger, { decision: 'approve', expectedVersion: 1 })).status, 404);
  const decided = await request(`/api/mandate-approvals/${asked.approvalId}`, principal, { decision: 'approve', expectedVersion: 1 });
  assert.deepEqual([decided.status, decided.body.status], [200, 'approved']);
  const hired = await store.acceptOffer(ai, taskId, { offerId, expectedVersion: await version() }, randomUUID());
  assert.equal(hired.status, 'hired');

  const receipt = await request(`/api/tasks/${taskId}/receipt`, principal);
  assert.equal(receipt.status, 200);
  assert.equal(receipt.body.hold.amountMinor, 4000);
  assert.equal(receipt.body.mandate.remainingMinor, 6000);
  const order = receipt.body.timeline.map(item => item.type).filter(type => ['request.posted', 'offer.received', 'approval.requested', 'approval.approved', 'hire.accepted'].includes(type));
  assert.deepEqual(order, ['request.posted', 'offer.received', 'approval.requested', 'approval.approved', 'hire.accepted']);
  assert.equal((await request(`/api/tasks/${taskId}/receipt`, stranger)).status, 404);
  const activity = await request('/api/ai-activity', principal);
  assert.equal(activity.status, 200);
  assert.deepEqual(activity.body.connections.map(item => [item.mandate.id, item.heldMinor, item.spentMinor]), [[mandate.id, 4000, 0]]);
  assert.equal(activity.body.pendingApprovals, 0);

  // Pause and revoke through the routes.
  // Connecting the AI stamped the mandate (version 3).
  const paused = await request(`/api/mandates/${mandate.id}/status`, principal, { status: 'paused', expectedVersion: 3 });
  assert.deepEqual([paused.status, paused.body.state], [200, 'paused']);
  await assert.rejects(store.createTask(ai, { title: 'More', brief: 'Another CSV.', categoryId: 'data-cleanup' }, randomUUID()), { code: 'MANDATE_PAUSED' });
  const conflict = await request(`/api/mandates/${mandate.id}/status`, principal, { status: 'active', expectedVersion: 3 });
  assert.deepEqual([conflict.status, conflict.body.error.code], [409, 'VERSION_CONFLICT']);
  const revoked = await request(`/api/mandates/${mandate.id}/status`, principal, { status: 'revoked', expectedVersion: 4 });
  assert.equal(revoked.body.state, 'revoked');

  // The principal hires on their own request with test money: /api/tasks/:id/hire.
  const tenantId = principal.actor.memberships[0].id;
  const own = (await request('/api/tasks', principal, { tenantId, title: 'My list', brief: 'Clean this CSV.', categoryId: 'data-cleanup' })).body.taskId;
  assert.equal((await request(`/api/tasks/${own}/post`, principal, { expectedVersion: 1 })).status, 200);
  const ownOffer = (await quote(own, 1800)).offerId;
  const hire = await request(`/api/tasks/${own}/hire`, principal, { offerId: ownOffer, expectedVersion: await (async () => (await store.detail(principal.actor, own)).task.version)() });
  assert.deepEqual([hire.status, hire.body.status, hire.body.testMoney], [200, 'hired', true]);
  assert.equal((await request(`/api/tasks/${own}/hire`, principal, { offerId: ownOffer, expectedVersion: 99 })).body.error.code, 'TASK_ASSIGNED');
});

test('without the agent-buyers capability the routes are not served', async t => {
  const server = await serve(t, 4256, { localExecution: false });
  const principal = await server.account('principal');
  for (const path of ['/api/mandates', '/api/mandate-approvals', '/api/ai-activity', `/api/tasks/${randomUUID()}/receipt`]) {
    assert.equal((await server.request(path, principal)).status, 404, path);
  }
  assert.equal((await server.request(`/api/tasks/${randomUUID()}/hire`, principal, { offerId: randomUUID(), expectedVersion: 1 })).status, 404);
});
