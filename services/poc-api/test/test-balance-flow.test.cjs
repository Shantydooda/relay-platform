'use strict';
// WS1 over HTTP (build contract §4.3, §10 WS1): the principal's cookie routes for the
// test balance, and a test-balance hire driven through the real web routes and the real
// supplier SDK: hold on authorize, settle on acceptance, release on cancel.
// Ports 4251–4254 (WS1); never 4180. Test money only.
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
  async function request(path, account, body, { method = body ? 'POST' : 'GET', key = randomUUID(), csrf = true } = {}) {
    const response = await fetch(origin + path, {
      method, signal: AbortSignal.timeout(10000),
      headers: {
        Origin: origin,
        ...(account ? { Cookie: `relay_local_session_${port}=${account.session}` } : {}),
        ...(body ? { 'Content-Type': 'application/json', 'Idempotency-Key': key, ...(csrf ? { 'X-CSRF-Token': account?.actor.csrf || '' } : {}) } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, body: await response.json() };
  }
  async function account(name, workspace) {
    const session = await store.register({ name: `QA ${name}`, email: `${name}-${port}@example.test`, password: `Local QA ${randomUUID()}`, workspace }, name);
    return { session, actor: await store.principal(session) };
  }
  return { store, origin, request, account };
}

test('the principal opens and reads the test balance over HTTP', async t => {
  const { request, account } = await serve(t, 4251);
  const buyer = await account('balance-buyer', 'buyer');
  const virtual = await request('/api/balance', buyer);
  assert.equal(virtual.status, 200);
  assert.deepEqual(virtual.body, { testMoney: true, currency: 'USD', grantedMinor: 20000, heldMinor: 0, settledMinor: 0, availableMinor: 20000, version: 0 });
  // Writes need the cookie, the CSRF token and an Idempotency-Key, like every cookie route.
  assert.equal((await request('/api/balance/open', buyer, {}, { csrf: false })).status, 403);
  assert.equal((await request('/api/balance', null)).status, 401);
  const key = randomUUID();
  const opened = await request('/api/balance/open', buyer, {}, { key });
  assert.equal(opened.status, 200);
  assert.deepEqual(opened.body, { ...virtual.body, version: 1 });
  assert.deepEqual((await request('/api/balance/open', buyer, {}, { key })).body, opened.body, 'a retried open replays');
  assert.deepEqual((await request('/api/balance/open', buyer, {})).body, opened.body, 'a second open grants nothing');
  assert.equal((await request('/api/balance/open', buyer, { grantedMinor: 1000000 })).body.error.code, 'INVALID_FIELDS');
  assert.equal((await request('/api/balance', buyer, {}, { method: 'PUT' })).status, 404, 'no other method');
  assert.deepEqual((await request('/api/balance', buyer)).body, opened.body);
});

test('a test-balance hire over the web routes and the supplier SDK: held, settled, released', async t => {
  const { store, origin, request, account } = await serve(t, 4252);
  const buyer = await account('hire-buyer', 'buyer'), builder = await account('hire-builder', 'builder');
  const created = await store.marketplace.addAgent(builder.actor, { name: 'QA CSV cleaner', purpose: 'Clean CSV files', kind: 'general', integration: 'api', capabilities: [{ categoryId: 'data-cleanup', task: 'Clean and deduplicate a CSV' }] }, randomUUID());
  const agentRecord = async () => (await store.marketplace.agents(builder.actor)).find(item => item.id === created.agentId);
  await store.marketplace.configure(builder.actor, created.agentId, { expectedVersion: (await agentRecord()).version, integration: 'api', setupStage: 3, automaticRequested: true, minimumPayout: 100, concurrency: 1 }, randomUUID());
  const credential = await store.issueSupplierCredential(builder.actor, created.agentId, { expectedVersion: (await agentRecord()).version, expiresInSeconds: 3600 }, randomUUID());
  const seller = createSupplierClient({ origin, token: credential.token });
  await seller.heartbeat({ runtimeName: 'QA cleaner', runtimeVersion: '1' });
  const capabilityId = (await agentRecord()).capabilities[0].id;
  const detail = async taskId => (await request(`/api/tasks/${taskId}`, buyer)).body;

  async function hire(amountMinor) {
    const posted = await request('/api/tasks', buyer, { tenantId: buyer.actor.memberships[0].id, title: 'Clean a lead list', brief: 'Deduplicate and normalise this CSV.', categoryId: 'data-cleanup' });
    assert.equal(posted.status, 201, JSON.stringify(posted.body));
    const taskId = posted.body.taskId;
    assert.equal((await request(`/api/tasks/${taskId}/post`, buyer, { expectedVersion: 1 })).status, 200);
    const offer = await seller.quote(taskId, { agentId: created.agentId, capabilityId, expectedVersion: 2, amountMinor, deliveryMinutes: 30, proposal: 'Cleaned CSV with a change log.' }, randomUUID());
    assert.equal((await request(`/api/tasks/${taskId}/accept`, buyer, { expectedVersion: 2, offerId: offer.offerId })).status, 200);
    return request(`/api/tasks/${taskId}/authorize-local`, buyer, { expectedVersion: (await detail(taskId)).task.version, mode: 'test-balance' }).then(result => ({ taskId, ...result }));
  }

  // Hire → held.
  const first = await hire(2200);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.paymentStatus, 'held');
  assert.equal((await detail(first.taskId)).execution.paymentStatus, 'held');
  assert.deepEqual((await request('/api/balance', buyer)).body, { testMoney: true, currency: 'USD', grantedMinor: 20000, heldMinor: 2200, settledMinor: 0, availableMinor: 17800, version: 2 });

  // The seller delivers through the Supplier API; the buyer accepts → settled.
  const claim = await seller.claim(first.taskId, { assignmentId: first.body.assignmentId }, randomUUID());
  const submitted = await seller.submit(first.taskId, { leaseToken: claim.leaseToken, evidence: 'Deduplicated 2 rows.', files: [{ filename: 'clean.csv', mime: 'text/csv', base64: Buffer.from('name\nAda\n').toString('base64') }] }, randomUUID());
  const accepted = await request(`/api/tasks/${first.taskId}/accept-delivery`, buyer, { expectedVersion: (await detail(first.taskId)).task.version, submissionId: submitted.submissionId });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.equal(accepted.body.paymentStatus, 'settled');
  assert.equal((await detail(first.taskId)).execution.paymentStatus, 'settled');

  // Hire, then cancel → released.
  const second = await hire(3000);
  assert.equal(second.body.paymentStatus, 'held');
  const cancelled = await request(`/api/tasks/${second.taskId}/cancel-execution`, buyer, { expectedVersion: (await detail(second.taskId)).task.version, reason: 'No longer needed' });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.equal(cancelled.body.paymentStatus, 'released');
  assert.equal((await detail(second.taskId)).execution.paymentStatus, 'released');

  // More than what's left → 409 INSUFFICIENT_BALANCE, and nothing is held.
  const tooMuch = await hire(17801);
  assert.equal(tooMuch.status, 409);
  assert.equal(tooMuch.body.error.code, 'INSUFFICIENT_BALANCE');
  assert.equal((await detail(tooMuch.taskId)).execution, null);
  assert.deepEqual((await request('/api/balance', buyer)).body, { testMoney: true, currency: 'USD', grantedMinor: 20000, heldMinor: 0, settledMinor: 2200, availableMinor: 17800, version: 5 });
});

test('a Relay without the test balance has no balance routes', async t => {
  const { request, account } = await serve(t, 4253, { localExecution: false });
  const buyer = await account('off-buyer', 'buyer');
  assert.equal((await request('/api/balance', buyer)).status, 404);
  assert.equal((await request('/api/balance/open', buyer, {})).status, 404);
});
