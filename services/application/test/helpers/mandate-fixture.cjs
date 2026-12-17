'use strict';
// Shared fixture for the WS2 mandate tests (build contract §10, WS2).
//
// Until WS1 lands, test-balance.cjs is the WS0 stub: no holds, zero usage, and
// placeHold never calls lockAndConsume. These tests need the hold path the
// contract fixes (§3.1: placeHold → mandates.lockAndConsume first, a
// `balance-hold` per assignment with tenantId = mandateId, usage = Σ held and
// settled holds), so while the stub is in place they install a minimal stand-in
// with exactly that shape. Once WS1's real module replaces the stub, the
// stand-in switches itself off and the same tests run against WS1's code.
// Every assertion here is about mandates, never about balances.
const { randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');

const testBalanceModule = require('../../src/test-balance.cjs');
const mandatesModule = require('../../src/mandates.cjs');
const { buyerTotal } = require('../../src/pricing.cjs');

const usingStandIn = readFileSync(require.resolve('../../src/test-balance.cjs'), 'utf8').includes('WS0 stub');
let capturedContext = null;

if (usingStandIn) {
  const original = testBalanceModule.createTestBalance;
  testBalanceModule.createTestBalance = context => {
    const stub = original(context);
    async function mandateUsage(repo, mandateId) {
      const usage = { heldMinor: 0, settledMinor: 0 };
      for (let after = ''; ;) {
        const page = await repo.page('balance-hold', 'tenant_id', mandateId, { after, limit: 100, statuses: ['held', 'settled'] });
        for (const hold of page) usage[hold.status === 'held' ? 'heldMinor' : 'settledMinor'] += hold.amountMinor;
        if (page.length < 100) return usage;
        after = page.at(-1).id;
      }
    }
    async function placeHold(repo, actor, task, offer, { approvalId = null } = {}) {
      const consumed = await context.mandates.lockAndConsume(repo, actor, task, offer, { approvalId });
      const mandateId = task.agentBuyer?.mandateId || null, id = randomUUID();
      await repo.save('balance-hold', { id, ownerId: task.ownerId, tenantId: mandateId || `principal:${task.ownerId}`, status: 'held', version: 1,
        principalId: task.ownerId, mandateId, connectionId: task.agentBuyer?.connectionId || null, taskId: task.id, assignmentId: task.assignment.id,
        offerId: offer.id, agentId: offer.agentId, operatorId: offer.operatorId, amountMinor: buyerTotal(offer), payoutMinor: buyerTotal(offer), feeMinor: 0,
        currency: 'USD', testMoney: true, approvalId: consumed?.approvalId || null, createdAt: context.now(), settledAt: null, releasedAt: null, reason: null });
      task.assignment.holdId = id;
      return { id };
    }
    return { ...stub, mandateUsage, placeHold, paymentStatus: () => 'held' };
  };
  testBalanceModule.syncHold = async (repo, task) => {
    const holdId = task.assignment?.holdId;
    if (!holdId) return null;
    const hold = await repo.get('balance-hold', holdId, true);
    if (hold?.status !== 'held') return null;
    const status = task.assignment.status === 'accepted' ? 'settled' : ['cancelled', 'failed'].includes(task.assignment.status) ? 'released' : null;
    if (status) await repo.save('balance-hold', { ...hold, status, version: hold.version + 1 });
    return null;
  };
}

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

  async function sellerAgent(name, categoryId, category) {
    const agent = await app.marketplace.addAgent(builder, { name, purpose: `${name} for buyers`, kind: 'general', integration: 'api', capabilities: [{ categoryId, task: `${name} task`, ...(category ? { category } : {}) }] }, key());
    await app.marketplace.configure(builder, agent.agentId, { expectedVersion: 1, integration: 'api', setupStage: 3, automaticRequested: true, minimumPayout: 100, concurrency: 2 }, key());
    const credential = await app.issueSupplierCredential(builder, agent.agentId, { expectedVersion: 2, expiresInSeconds: 30 * 86400 }, key());
    const runtime = await app.runtimePrincipal(credential.token, { kind: 'supplier-api' });
    await app.heartbeat(runtime, { runtimeName: name, runtimeVersion: '1.0' });
    const capability = (await app.marketplace.agents(builder)).find(item => item.id === agent.agentId).capabilities[0];
    return { id: agent.agentId, capabilityId: capability.id, runtime };
  }
  const cleaner = await sellerAgent('CSV cleaner', 'data-cleanup');
  const designer = await sellerAgent('Video editor', 'video');
  const heartbeat = async () => { for (const seller of [cleaner, designer]) await app.heartbeat(seller.runtime, { runtimeName: 'Fixture', runtimeVersion: '1.0' }); };

  const createMandate = (fields = {}) => app.createMandate(principal, { name: 'Research buying', totalMinor: 10000, perHireCapMinor: 2500, categories: ['data-research'],
    expiresAt: time + 30 * DAY, acceptBy: 'ai', revisionsWithoutAsking: true, tenantId: personal, ...fields }, key());
  const ai = (mandateId, connectionId = randomUUID(), who = principal) => ({ ...who, agent: Object.freeze({ connectionId, mandateId, tokenId: randomUUID(), scopes: ['buy'] }) });
  const readTask = id => repository.read(repo => repo.get('task', id));
  const version = async id => (await readTask(id)).version;

  // An AI request, posted by the principal until WS4's allowlist lets the AI post
  // (assertAiAction is still the fail-closed stub), with one quote from `seller`.
  async function quoted(aiActor, { amountMinor = 1800, deliveryMinutes = 30, seller = cleaner, categoryId = 'data-cleanup', proposal = 'Cleaned CSV with a change log.', ttlMs = TEN_MINUTES } = {}) {
    const { taskId } = await app.createTask(aiActor, { title: 'Clean a lead list', brief: 'Deduplicate and normalise this CSV.', categoryId }, key());
    await app.mutateTask(principal, taskId, 'post', { expectedVersion: 1 }, key());
    const { offerId } = await app.marketplace.quote(builder, taskId, { agentId: seller.id, capabilityId: seller.capabilityId, expectedVersion: 2, amountMinor, deliveryMinutes, proposal }, key(), seller.runtime);
    // D8: AI requests get a 10-minute offer TTL (WS3's offerTtlMs). Applied here
    // while negotiation.cjs is still the stub, so expiry is exercised either way.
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

  return { app, repository, context, principal, builder, personal, company, cleaner, designer, sellerAgent, heartbeat, createMandate, ai, quoted, editOffer, accept, acceptNow, deliver,
    readTask, version, holds, approval, mandateRecord, key, now: () => time, advance: ms => { time += ms; } };
}

module.exports = { mandateFixture, usingStandIn, DAY, TEN_MINUTES };
