'use strict';
// WS1 on native PostgreSQL (build contract §10, WS1): holds race across two separate
// connections, so the balance lock is proven by Postgres, not by an in-process queue.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { readConfig, adminPool, migrateLocal } = require('../../scripts/local-postgres.cjs');
const { openLocalPostgres } = require('../../src/postgres.cjs');

const testBalanceModule = require('../../src/test-balance.cjs');
const { createTestBalance } = testBalanceModule;
let lastHooks = null;
testBalanceModule.createTestBalance = context => (lastHooks = createTestBalance(context));
const { createApplication } = require('../../src/service.cjs');

const person = name => ({ user: { id: randomUUID(), name }, memberships: [{ id: randomUUID(), role: 'owner' }] });

async function database(t) {
  const config = readConfig(), name = 'relay_balance_qa_' + Date.now(), admin = adminPool(config);
  const connections = [];
  await admin.query(`CREATE DATABASE ${name} OWNER relay_migrator`);
  t.after(async () => { for (const connection of connections) await connection.close(); await admin.query(`DROP DATABASE ${name}`); await admin.end(); });
  await admin.query(`REVOKE ALL ON DATABASE ${name} FROM PUBLIC`);
  await admin.query(`GRANT CONNECT ON DATABASE ${name} TO relay_app`);
  const qa = { ...config, runtime: { ...config.runtime, database: name }, migrator: { ...config.migrator, database: name } };
  await migrateLocal(qa);
  for (let i = 0; i < 2; i++) connections.push(await openLocalPostgres(qa.runtime));
  return connections;
}

async function fixture(t) {
  const [first, second] = await database(t);
  const people = [];
  const add = name => { const someone = person(name); people.push(someone); return someone; };
  const buyer = add('Buyer'), builder = add('Builder');
  const now = Date.now();
  const build = connection => {
    const app = createApplication({ repository: connection.repository, now: () => now, localExecution: true, resolveOperator: async id => people.find(item => item.user.id === id) });
    return { app, hooks: lastHooks };
  };
  const apps = [build(first), build(second)];
  const { app } = apps[0];
  // Two agents from two builders, so the only lock both hires share is the buyer's balance
  // (each hire also locks its own task and agent).
  const sellers = [];
  for (const name of ['Builder', 'Second builder']) {
    const owner = name === 'Builder' ? builder : add(name);
    const agent = await app.marketplace.addAgent(owner, { name: 'CSV cleaner', purpose: 'Clean CSV files', kind: 'general', integration: 'api', capabilities: [{ categoryId: 'data-cleanup', task: 'Clean and deduplicate a CSV' }] }, randomUUID());
    await app.marketplace.configure(owner, agent.agentId, { expectedVersion: 1, integration: 'api', setupStage: 3, automaticRequested: true, minimumPayout: 100, concurrency: 1 }, randomUUID());
    const credential = await app.issueSupplierCredential(owner, agent.agentId, { expectedVersion: 2, expiresInSeconds: 3600 }, randomUUID());
    const principal = await app.runtimePrincipal(credential.token, { kind: 'supplier-api' });
    await app.heartbeat(principal, { runtimeName: 'Fixture cleaner', runtimeVersion: '1.0' });
    const capability = (await app.marketplace.agents(owner))[0].capabilities[0];
    sellers.push({ owner, agentId: agent.agentId, principal, capabilityId: capability.id });
  }
  const version = async (id, who = buyer) => (await app.detail(who, id)).task.version;
  async function selected(amountMinor, who = buyer, seller = sellers[0]) {
    const { taskId } = await app.createTask(who, { tenantId: who.memberships[0].id, title: 'Clean a lead list', brief: 'Deduplicate and normalise this CSV.', categoryId: 'data-cleanup' }, randomUUID());
    await app.mutateTask(who, taskId, 'post', { expectedVersion: 1 }, randomUUID());
    const { offerId } = await app.marketplace.quote(seller.owner, taskId, { agentId: seller.agentId, capabilityId: seller.capabilityId, expectedVersion: 2, amountMinor, deliveryMinutes: 30, proposal: 'Cleaned CSV with a short change log.' }, randomUUID(), seller.principal);
    await app.marketplace.accept(who, taskId, { expectedVersion: 2, offerId }, randomUUID());
    return taskId;
  }
  async function balanced() {
    const result = await apps[1].hooks.ledgerCheck();
    assert.deepEqual(result.problems, []);
    assert.equal(result.balanced, true);
  }
  return { apps, buyer, add, sellers, selected, version, balanced };
}

const authorize = (app, who, taskId, expectedVersion, key = randomUUID()) =>
  app.authorizeLocal(who, taskId, { expectedVersion, mode: 'test-balance' }, key);

test('native PostgreSQL: two tasks racing for the last of the balance place exactly one hold', { timeout: 60000 }, async t => {
  const f = await fixture(t);
  const [{ app: one }, { app: two }] = f.apps;
  const drain = await f.selected(15000);
  await authorize(one, f.buyer, drain, await f.version(drain));
  assert.equal((await one.balance(f.buyer)).availableMinor, 5000);
  // Two tasks of 4,000 each; only one fits in the 5,000 left. Each goes through its own connection.
  for (let round = 0; round < 3; round++) {
    const left = (await one.balance(f.buyer)).availableMinor;
    const a = await f.selected(4000, f.buyer, f.sellers[0]), b = await f.selected(4000, f.buyer, f.sellers[1]);
    const [va, vb] = [await f.version(a), await f.version(b)];
    const results = await Promise.allSettled([authorize(one, f.buyer, a, va), authorize(two, f.buyer, b, vb)]);
    const won = results.filter(result => result.status === 'fulfilled');
    const lost = results.filter(result => result.status === 'rejected');
    if (left >= 8000) assert.equal(won.length, 2);
    else if (left >= 4000) {
      assert.equal(won.length, 1, `round ${round}: exactly one hold`);
      assert.equal(lost[0].reason.code, 'INSUFFICIENT_BALANCE');
    } else assert.equal(won.length, 0);
    const balance = await two.balance(f.buyer);
    assert.ok(balance.availableMinor >= 0, 'never overdrawn');
    assert.equal(balance.availableMinor, left - won.length * 4000);
  }
  assert.equal((await one.balance(f.buyer)).availableMinor, 1000);
  await f.balanced();
});

test('native PostgreSQL: the grant opens once and a retried hire holds once across connections', { timeout: 60000 }, async t => {
  const f = await fixture(t);
  const [{ app: one }, { app: two }] = f.apps;
  // A fresh principal opens the balance from both connections at once.
  const newcomer = f.add('Newcomer');
  const opened = await Promise.all([one, two, one, two].map(app => app.openTestBalance(newcomer, {}, randomUUID())));
  for (const view of opened) assert.deepEqual(view, opened[0]);
  assert.equal(opened[0].grantedMinor, 20000);
  // The same hire, retried with the same key on both connections: one command, one hold.
  const taskId = await f.selected(2500, newcomer);
  const expectedVersion = await f.version(taskId, newcomer), key = randomUUID();
  const same = await Promise.all([authorize(one, newcomer, taskId, expectedVersion, key), authorize(two, newcomer, taskId, expectedVersion, key)]);
  assert.deepEqual(same[0], same[1]);
  // Different keys on both connections: one hold, the other refused.
  const other = await f.selected(2600, newcomer, f.sellers[1]);
  const otherVersion = await f.version(other, newcomer);
  const raced = await Promise.allSettled([authorize(one, newcomer, other, otherVersion), authorize(two, newcomer, other, otherVersion)]);
  assert.equal(raced.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(raced.find(result => result.status === 'rejected').reason.status, 409);
  const balance = await two.balance(newcomer);
  assert.deepEqual([balance.grantedMinor, balance.heldMinor, balance.availableMinor], [20000, 5100, 14900]);
  await f.balanced();
});
