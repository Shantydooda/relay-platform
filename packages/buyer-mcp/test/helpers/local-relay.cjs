'use strict';
// A real local Relay for WS5's package tests: in-memory SQLite, local identity,
// a signed-in person and an active mandate (a fixture until WS2's routes land).
// Listens on an OS-assigned loopback port, so it never collides with the fixed
// per-workstream ports.
const net = require('node:net');
const { randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { openDatabase } = require('../../../../services/poc-api/src/database.cjs');
const { createUnifiedLocalStore } = require('../../../../services/poc-api/src/unified-store.cjs');
const { createApp } = require('../../../../services/poc-api/src/app.cjs');
const { createSession } = require('../../src/client.cjs');

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
  });
}

async function startLocalRelay(t) {
  const port = await freePort();
  const authDb = openDatabase(':memory:'), applicationDb = new DatabaseSync(':memory:');
  const store = await createUnifiedLocalStore({ authDb, applicationDb, localExecution: true });
  const origin = `http://127.0.0.1:${port}`;
  const server = createApp({ store, origin, logger: { error: () => {} } });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); authDb.close(); applicationDb.close(); }));
  const session = createSession(origin);
  const me = await session.signUp({ name: 'Principal', email: `p-${randomUUID()}@example.test`, password: `Local QA ${randomUUID()}` });
  const personal = me.memberships.find(item => item.role === 'owner' && !item.company).id;
  const mandateId = randomUUID(), time = Date.now();
  await store.repository.transaction('fixture', repo => repo.save('mandate', { id: mandateId, ownerId: me.user.id, tenantId: personal, status: 'active', version: 1, name: 'Research help',
    totalMinor: 10000, perHireCapMinor: 2500, categories: ['data-research'], expiresAt: time + 86400000, acceptBy: 'ai', revisionsWithoutAsking: true, connectionId: null, createdAt: time, updatedAt: time }));
  return { store, origin, port, session, me, personal, mandateId };
}

module.exports = { startLocalRelay, freePort };
