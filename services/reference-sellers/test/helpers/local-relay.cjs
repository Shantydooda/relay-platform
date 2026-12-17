'use strict';
// A disposable local Relay on a real 127.0.0.1 port (in-memory SQLite, local
// identity), plus a principal whose AI buys under a mandate. Until WS4 lands, the
// AI actor is built directly as { ...principal, agent } over a mandate document
// (build contract WS2 "Stubs"); the principal posts the AI's request.
const { randomUUID } = require('node:crypto');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { openDatabase } = require('../../../poc-api/src/database.cjs');
const { createUnifiedLocalStore } = require('../../../poc-api/src/unified-store.cjs');
const { createApp } = require('../../../poc-api/src/app.cjs');

async function startLocalRelay(t, port) {
  const authDb = openDatabase(':memory:');
  const applicationDb = new DatabaseSync(':memory:');
  const store = await createUnifiedLocalStore({ authDb, applicationDb, localExecution: true });
  const origin = `http://127.0.0.1:${port}`;
  const server = createApp({ store, origin });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  const dir = mkdtempSync(join(tmpdir(), 'relay-ws3-'));
  t.after(async () => {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    authDb.close(); applicationDb.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function request(path, account, body, method = body ? 'POST' : 'GET') {
    const response = await fetch(`${origin}${path}`, { method, signal: AbortSignal.timeout(10000),
      headers: { Origin: origin, ...(account ? { Cookie: `relay_local_session_${port}=${account.session}` } : {}),
        ...(body ? { 'Content-Type': 'application/json', 'X-CSRF-Token': account?.actor.csrf || '', 'Idempotency-Key': randomUUID() } : {}) },
      body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, body: await response.json() };
  }
  async function account(name, workspace = 'buyer') {
    const session = await store.register({ name, email: `${name.toLowerCase().replace(/\W+/g, '-')}-${randomUUID().slice(0, 6)}@example.test`, password: `Local QA ${randomUUID()}`, workspace }, '127.0.0.1');
    return { session, actor: await store.principal(session) };
  }
  // A principal with a mandate, and their AI.
  async function principalWithAi({ perHireCapMinor = 2500, totalMinor = 10000 } = {}) {
    const principal = await account('Principal');
    const tenantId = principal.actor.memberships[0].id;
    const mandateId = randomUUID(), connectionId = randomUUID(), now = Date.now();
    await store.repository.transaction('fixture-mandate', repo => repo.save('mandate', { id: mandateId, ownerId: principal.actor.user.id, tenantId, status: 'active', version: 1,
      name: 'Demo mandate', totalMinor, perHireCapMinor, categories: ['data-research'], expiresAt: now + 30 * 86400000, acceptBy: 'ai', revisionsWithoutAsking: true,
      connectionId, createdAt: now, updatedAt: now, pausedAt: null, revokedAt: null }));
    const ai = { ...principal.actor, agent: Object.freeze({ connectionId, mandateId, tokenId: randomUUID(), scopes: ['buy'] }) };
    const version = async taskId => (await store.detail(principal.actor, taskId)).task.version;
    // The AI posts a request with a CSV; the principal posts it (WS4 lets the AI post itself).
    async function aiRequest({ categoryId, csv, title = 'Clean my clinic list', brief = 'Deduplicate and tidy this CSV for a market brief.' }) {
      const { taskId } = await store.createTask(ai, { title, brief, categoryId }, randomUUID());
      await store.addInput(ai, taskId, { expectedVersion: 1, filename: 'clinics.csv', base64: Buffer.from(csv).toString('base64'), notes: 'Sample data' }, randomUUID());
      const posted = await request(`/api/tasks/${taskId}/post`, principal, { expectedVersion: 2 });
      if (posted.status !== 200) throw new Error(`post failed: ${JSON.stringify(posted.body)}`);
      return taskId;
    }
    const counter = async (taskId, offerId, body, key = randomUUID()) => store.counterOffer(ai, taskId, offerId, { expectedVersion: await version(taskId), ...body }, key);
    // Hire at the current price: select, then start with test money (what acceptOffer does, WS2).
    async function hire(taskId, offerId) {
      const selected = await request(`/api/tasks/${taskId}/select`, principal, { expectedVersion: await version(taskId), offerId });
      if (selected.status !== 200) return selected;
      return store.authorizeLocal(principal.actor, taskId, { expectedVersion: await version(taskId), mode: 'test-balance' }, randomUUID());
    }
    return { principal, ai, tenantId, mandateId, connectionId, aiRequest, counter, hire, version };
  }
  return { store, origin, port, dir, request, account, principalWithAi };
}

// Ticks runtimes until `done()` is true (each tick is a real HTTP round trip).
async function until(runtimes, done, { attempts = 30, pauseMs = 50 } = {}) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const value = await done();
    if (value) return value;
    for (const runtime of [].concat(runtimes)) await runtime.tick();
    await new Promise(resolve => setTimeout(resolve, pauseMs));
  }
  throw new Error('Timed out waiting for the reference sellers.');
}

module.exports = { startLocalRelay, until };
