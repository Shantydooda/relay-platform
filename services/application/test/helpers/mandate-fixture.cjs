'use strict';
// Shared fixture for the WS2 mandate tests (build contract §10, WS2), running on
// the real test balance (WS1), negotiation hooks (WS3) and connections (WS4).
// Every assertion here is about mandates, never about balances.
const { randomUUID } = require('node:crypto');

const mandatesModule = require('../../src/mandates.cjs');
let capturedContext = null;

// Capture the application context, so hook-level tests can call the hooks directly.
const { createMandates } = mandatesModule;
mandatesModule.createMandates = context => { capturedContext = context; return createMandates(context); };

const { createApplication } = require('../../src/service.cjs');

const DAY = 86400000;
const TEN_MINUTES = 600000;

// One principal (personal and company workspaces), one builder with a connected
// supplier-API runtime and two data agents, and helpers to post AI requests.
async function mandateFixture(repository, { time: start = Date.now() } = {}) {
  const personal = randomUUID(), company = randomUUID();
  const principal = { user: { id: randomUUID(), name: 'Principal' }, memberships: [{ id: personal, role: 'owner' }, { id: company, role: 'owner', company: true }] };
  const builder = { user: { id: randomUUID(), name: 'Builder' }, memberships: [{ id: randomUUID(), role: 'owner' }] };
  const actors = [principal, builder];
  let time = start;
  const app = createApplication({ repository, now: () => time, localExecution: true, resolveOperator: async id => actors.find(actor => actor.user.id === id) });
  const context = capturedContext;
  const key = () => randomUUID();

  // `extra` adds more capabilities (task category ids) to the same agent; their ids are in `capabilityIds`.
  async function sellerAgent(name, categoryId, category, extra = []) {
    const capabilities = [{ categoryId, task: `${name} task`, ...(category ? { category } : {}) }, ...extra.map(id => ({ categoryId: id, task: `${name} ${id} task` }))];
    const agent = await app.marketplace.addAgent(builder, { name, purpose: `${name} for buyers`, kind: 'general', integration: 'api', capabilities }, key());
    await app.marketplace.configure(builder, agent.agentId, { expectedVersion: 1, integration: 'api', setupStage: 3, automaticRequested: true, minimumPayout: 100, concurrency: 2 }, key());
    const credential = await app.issueSupplierCredential(builder, agent.agentId, { expectedVersion: 2, expiresInSeconds: 30 * 86400 }, key());
    // WS3: an agent sees AI requests only once its owner accepts AI buyers.
    const stored = (await app.marketplace.agents(builder)).find(item => item.id === agent.agentId);
    await app.setNegotiationRules(builder, agent.agentId, { floorMinor: 100, maxDiscountPct: 90, acceptAiBuyers: true, expectedVersion: stored.version }, key());
    const runtime = await app.runtimePrincipal(credential.token, { kind: 'supplier-api' });
    await app.heartbeat(runtime, { runtimeName: name, runtimeVersion: '1.0' });
    const all = (await app.marketplace.agents(builder)).find(item => item.id === agent.agentId).capabilities;
    const capabilityIds = Object.fromEntries(all.map(item => [item.categoryId, item.id]));
    return { id: agent.agentId, capabilityId: all[0].id, capabilityIds, runtime };
  }
  const cleaner = await sellerAgent('CSV cleaner', 'data-cleanup');
  const designer = await sellerAgent('Video editor', 'video');
  const heartbeat = async () => { for (const seller of [cleaner, designer]) await app.heartbeat(seller.runtime, { runtimeName: 'Fixture', runtimeVersion: '1.0' }); };

  const createMandate = (fields = {}) => app.createMandate(principal, { name: 'Research buying', totalMinor: 10000, perHireCapMinor: 2500, categories: ['data-research'],
    expiresAt: time + 30 * DAY, acceptBy: 'ai', revisionsWithoutAsking: true, tenantId: personal, ...fields }, key());
  const ai = (mandateId, connectionId = randomUUID(), who = principal) => ({ ...who, agent: Object.freeze({ connectionId, mandateId, tokenId: randomUUID(), scopes: ['buy'] }) });
  const readTask = id => repository.read(repo => repo.get('task', id));
  const version = async id => (await readTask(id)).version;

  // An AI request, posted here by the principal (the AI may post too; the MCP and
  // buyer-API tests cover that path), with one quote from `seller`.
  async function posted(aiActor, categoryId = 'data-cleanup') {
    const { taskId } = await app.createTask(aiActor, { title: 'Clean a lead list', brief: 'Deduplicate and normalise this CSV.', categoryId }, key());
    await app.mutateTask(principal, taskId, 'post', { expectedVersion: 1 }, key());
    return taskId;
  }
  async function quoteOn(taskId, { amountMinor = 1800, deliveryMinutes = 30, seller = cleaner, capabilityId = seller.capabilityId, proposal = 'Cleaned CSV with a change log.', ttlMs = TEN_MINUTES } = {}) {
    const { offerId } = await app.marketplace.quote(builder, taskId, { agentId: seller.id, capabilityId, expectedVersion: await version(taskId), amountMinor, deliveryMinutes, proposal }, key(), seller.runtime);
    if (ttlMs) await editOffer(taskId, offerId, offer => { offer.expiresAt = Math.min(offer.expiresAt, time + ttlMs); });
    return { taskId, offerId, version: await version(taskId) };
  }
  async function quoted(aiActor, { amountMinor = 1800, deliveryMinutes = 30, seller = cleaner, categoryId = 'data-cleanup', proposal = 'Cleaned CSV with a change log.', ttlMs = TEN_MINUTES } = {}) {
    const taskId = await posted(aiActor, categoryId);
    const { offerId } = await app.marketplace.quote(builder, taskId, { agentId: seller.id, capabilityId: seller.capabilityId, expectedVersion: 2, amountMinor, deliveryMinutes, proposal }, key(), seller.runtime);
    // D8: AI requests get a 10-minute offer TTL (WS3's offerTtlMs); ttlMs can shorten it.
    if (ttlMs) await editOffer(taskId, offerId, offer => { offer.expiresAt = Math.min(offer.expiresAt, time + ttlMs); });
    return { taskId, offerId, version: await version(taskId) };
  }
  // A direct write to an offer, standing in for a counter or a bookkeeping save.
  async function editOffer(taskId, offerId, change) {
    await repository.transaction(`fixture:${taskId}`, async repo => {
      const task = await repo.get('task', taskId, true);
      change(task.offers.find(item => item.id === offerId), task);
      await repo.save('task', task);
    });
  }
  const accept = (actor, taskId, offerId, expectedVersion, requestKey = key()) => app.acceptOffer(actor, taskId, { offerId, expectedVersion }, requestKey);
  async function acceptNow(actor, taskId, offerId, requestKey) { return accept(actor, taskId, offerId, await version(taskId), requestKey); }

  // Seller claims and delivers the current assignment.
  async function deliver(taskId, seller = cleaner) {
    const task = await readTask(taskId);
    const claim = await app.claim(seller.runtime, taskId, { assignmentId: task.assignment.id }, key());
    return app.submit(seller.runtime, taskId, { leaseToken: claim.leaseToken, evidence: 'Deduplicated 2 rows.', files: [{ filename: 'clean.csv', mime: 'text/csv', base64: Buffer.from('name\nAda\n').toString('base64') }] }, key());
  }
  const holds = mandateId => repository.read(repo => repo.list('balance-hold', 'tenant_id', mandateId));
  const approval = id => repository.read(repo => repo.get('mandate-approval', id));
  const mandateRecord = id => repository.read(repo => repo.get('mandate', id));

  return { app, repository, context, principal, builder, personal, company, cleaner, designer, sellerAgent, heartbeat, createMandate, ai, quoted, posted, quoteOn, editOffer, accept, acceptNow, deliver,
    readTask, version, holds, approval, mandateRecord, key, now: () => time, advance: ms => { time += ms; } };
}

module.exports = { mandateFixture, DAY, TEN_MINUTES };
