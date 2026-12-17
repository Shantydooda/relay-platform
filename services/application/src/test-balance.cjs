'use strict';

// Test balance, holds and ledger (docs/specs/Agents-Hiring-Agents-v1-Build-Contract.md
// §2.1–2.3, §3.1). Test money only: an internal ledger, no provider, no Stripe, and
// nothing here ever calls paymentProvider.
//
// - A principal's `buyer-balance` is opened lazily with a one-time signup grant.
// - Hiring under `test-balance` places a `balance-hold` for the buyer's all-in total,
//   in the same transaction that creates the assignment (placeHold).
// - saveTask settles the hold when the assignment is accepted and releases it when the
//   assignment is cancelled or fails (including "end as unmet" and the sweeper), so every
//   terminal path is covered once (syncHold).
// - Every change to a cached total is justified by `ledger-entry` postings written in the
//   same transaction (packages/domain/src/ledger.cjs).
//
// Lock order: task → agent → company budget → mandate → balance.

const { randomUUID } = require('node:crypto');
const { fail, exactKeys } = require('../../../packages/contracts/src/input.cjs');
const ledger = require('../../../packages/domain/src/ledger.cjs');
const { buyerTotal } = require('./pricing.cjs');

const { TEST_BALANCE_GRANT_MINOR, CURRENCY, postings, availableMinor } = ledger;
const PAGE = 100;

const balanceLock = userId => `balance:${userId}`;

function balanceView(balance) {
  const { currency, grantedMinor, heldMinor, settledMinor, version } = balance;
  return { testMoney: true, currency, grantedMinor, heldMinor, settledMinor, availableMinor: availableMinor(balance), version };
}
// What an unopened balance looks like: the grant it will be opened with.
const virtualBalance = () => ({ currency: CURRENCY, grantedMinor: TEST_BALANCE_GRANT_MINOR, heldMinor: 0, settledMinor: 0, version: 0 });

function holdView(hold) {
  if (!hold) return null;
  const { id, status, amountMinor, payoutMinor, feeMinor, currency, taskId, offerId, mandateId, createdAt, settledAt, releasedAt, reason } = hold;
  return { id, status, amountMinor, payoutMinor, feeMinor, currency, testMoney: true, taskId, offerId, mandateId, hiredBy: hold.hiredBy || (mandateId ? 'ai' : 'principal'), createdAt, settledAt, releasedAt, reason };
}

// The hold amount is the buyer's all-in total; the builder gets their quote and the
// rest is Relay's fee (pricing.cjs). Offers made before fees existed cost the quote.
function holdSplit(offer) {
  if ((offer.currency || CURRENCY) !== CURRENCY) fail(409, 'CURRENCY_UNSUPPORTED', 'The test balance is in USD. Ask for a USD offer.');
  const amountMinor = buyerTotal(offer), payoutMinor = offer.amountMinor, feeMinor = amountMinor - payoutMinor;
  if (!Number.isSafeInteger(amountMinor) || amountMinor < 1 || feeMinor < 0 || (offer.feeMinor != null && offer.feeMinor !== feeMinor))
    throw new Error('The offer’s price doesn’t split into payout and fee.');
  return { amountMinor, payoutMinor, feeMinor };
}

// Entries are immutable: a posting id is written exactly once.
async function post(repo, entries) {
  for (const entry of entries) {
    if (await repo.get('ledger-entry', entry.id)) throw new Error(`Ledger entry ${entry.id} already exists.`);
    await repo.save('ledger-entry', entry);
  }
}

// Opens the principal's balance once, with the signup grant, under the balance lock.
// Returns the locked balance. Safe to call on every hold.
async function openBalance(repo, userId, at) {
  await repo.lockResource(balanceLock(userId));
  const existing = await repo.get('buyer-balance', userId, true);
  if (existing) return existing;
  const txId = `grant:signup:${userId}`;
  await post(repo, postings('grant', { txId, principalId: userId, amountMinor: TEST_BALANCE_GRANT_MINOR, createdAt: at }));
  const balance = { id: userId, ownerId: userId, tenantId: userId, status: 'open', currency: CURRENCY, testMoney: true,
    grantedMinor: TEST_BALANCE_GRANT_MINOR, heldMinor: 0, settledMinor: 0, version: 1, createdAt: at, updatedAt: at };
  await repo.save('buyer-balance', balance);
  return balance;
}

// What happens to a hold when its assignment reaches a terminal state.
function holdOutcome(assignment) {
  if (assignment.status === 'accepted') return 'settle';
  if (['cancelled', 'failed'].includes(assignment.status)) return 'release';
  return null;
}
function releaseReason(assignment) {
  if (assignment.status === 'cancelled') return 'cancelled';
  if (assignment.error === 'BUYER_ENDED_UNMET') return 'ended_unmet';
  return assignment.error ? `failed:${assignment.error}` : 'failed';
}

// syncHold records its events through the buying-event store (WS2). It runs from
// saveTask, which has no application context, so it builds the recorder with the
// task's own write time as its clock.
async function recordEvent(repo, at, event) {
  const events = require('./buying-events.cjs').createBuyingEvents({ now: () => at });
  await events.record(repo, { ...event, at });
}

// Called from supplier-feed.cjs#saveTask on every task write: settles or releases
// a test-balance hold when the assignment reaches a terminal state. Idempotent:
// a settled or released hold never changes again.
async function syncHold(repo, task) {
  const assignment = task.assignment;
  if (!assignment?.holdId || assignment.mode !== 'test-balance') return null;
  const outcome = holdOutcome(assignment);
  if (!outcome) return null;
  const hold = await repo.get('balance-hold', assignment.holdId, true);
  if (!hold) throw new Error(`Test-balance hold ${assignment.holdId} is missing.`);
  if (hold.status !== 'held') { assignment.holdStatus = hold.status; return hold; }
  const at = task.updatedAt;
  await repo.lockResource(balanceLock(hold.principalId));
  const balance = await repo.get('buyer-balance', hold.principalId, true);
  if (!balance || balance.heldMinor < hold.amountMinor) throw new Error(`Test balance for hold ${hold.id} is inconsistent.`);
  const common = { principalId: hold.principalId, amountMinor: hold.amountMinor, holdId: hold.id, taskId: hold.taskId, mandateId: hold.mandateId, currency: hold.currency, createdAt: at };
  if (outcome === 'settle') {
    await post(repo, postings('settle', { ...common, txId: `settle:${hold.id}`, operatorId: hold.operatorId, payoutMinor: hold.payoutMinor, feeMinor: hold.feeMinor }));
    balance.settledMinor += hold.amountMinor;
    Object.assign(hold, { status: 'settled', settledAt: at, reason: 'accepted' });
  } else {
    await post(repo, postings('release', { ...common, txId: `release:${hold.id}` }));
    Object.assign(hold, { status: 'released', releasedAt: at, reason: releaseReason(assignment) });
  }
  balance.heldMinor -= hold.amountMinor;
  balance.version++; balance.updatedAt = at;
  hold.version++;
  await repo.save('buyer-balance', balance);
  await repo.save('balance-hold', hold);
  assignment.holdStatus = hold.status;
  await recordEvent(repo, at, {
    principalId: hold.principalId, taskId: hold.taskId, mandateId: hold.mandateId, connectionId: hold.connectionId, actor: 'system',
    type: outcome === 'settle' ? 'hold.settled' : 'hold.released', amountMinor: hold.amountMinor, offerId: hold.offerId, holdId: hold.id,
    approvalId: hold.approvalId, data: outcome === 'settle' ? { payoutMinor: hold.payoutMinor, feeMinor: hold.feeMinor } : { reason: hold.reason },
  });
  return hold;
}

// The payment status shown for a test-balance assignment: held, settled or released.
function paymentStatus(task) {
  const assignment = task.assignment;
  if (assignment?.mode !== 'test-balance') return 'not_applicable_local_unpaid';
  return assignment.holdStatus || 'held';
}

function activeActor(actor) {
  if (!actor?.user?.id || actor.recoveryRequired) fail(403, 'FORBIDDEN', 'An active account is required.');
}

async function pages(read) {
  const rows = [];
  for (let after = ''; ;) {
    const page = await read(after);
    rows.push(...page);
    if (page.length < PAGE) return rows;
    after = page.at(-1).id;
  }
}

function createTestBalance(context) {
  const { repository, command, now } = context;

  // E3 pre-check (execution.cjs#checkStart). Read-only: detail() runs it in a read-only
  // transaction. The authoritative check is placeHold's, under the balance lock.
  async function checkFunds(repo, actor, task, offer) {
    const principalId = task.agentBuyer?.principalId || actor.user.id;
    const balance = await repo.get('buyer-balance', principalId) || virtualBalance();
    const { amountMinor } = holdSplit(offer);
    if (availableMinor(balance) < amountMinor) fail(409, 'INSUFFICIENT_BALANCE', 'Your test balance doesn’t cover this offer. Nothing was held.');
    return null;
  }

  // Places the hold inside authorizeWithin, after requireApproval and before saveTask.
  // The mandate check and approval consumption come first (lock order: mandate → balance).
  async function placeHold(repo, actor, task, offer, { approvalId = null } = {}) {
    const assignment = task.assignment;
    if (assignment?.mode !== 'test-balance') throw new Error('placeHold needs a test-balance assignment.');
    if (assignment.holdId) fail(409, 'TASK_ASSIGNED', 'This task is already authorized.');
    const consumed = await context.mandates.lockAndConsume(repo, actor, task, offer, { approvalId });
    // The approval the mandate check actually consumed (C7), if any.
    if (consumed) approvalId = consumed.approvalId;
    const at = now(), principalId = task.agentBuyer?.principalId || actor.user.id;
    const balance = await openBalance(repo, principalId, at);
    const { amountMinor, payoutMinor, feeMinor } = holdSplit(offer);
    if (availableMinor(balance) < amountMinor) fail(409, 'INSUFFICIENT_BALANCE', 'Your test balance doesn’t cover this offer. Nothing was held.');
    // C8: only the AI's own hires count against its mandate. A person hiring in
    // person on a request their AI posted is outside the mandate (§3.2), so the
    // hold is filed under the person and shown as "hired by you".
    const byAi = !!actor.agent && !!task.agentBuyer;
    const mandateId = byAi ? task.agentBuyer.mandateId : null, connectionId = task.agentBuyer?.connectionId || null;
    // The hold's place in its mandate's order, counted under the mandate lock (Q3: "left after this job").
    const mandateSeq = mandateId ? (await pages(after => repo.page('balance-hold', 'tenant_id', mandateId, { after, limit: PAGE, statuses: ['held', 'settled', 'released'] }))).length + 1 : null;
    const hold = { id: randomUUID(), ownerId: principalId, tenantId: mandateId || `principal:${principalId}`, status: 'held', hiredBy: byAi ? 'ai' : 'principal', mandateSeq,
      principalId, mandateId, connectionId, taskId: task.id, assignmentId: assignment.id, offerId: offer.id, agentId: offer.agentId, operatorId: offer.operatorId,
      amountMinor, payoutMinor, feeMinor, currency: offer.currency || CURRENCY, testMoney: true,
      approvalId, createdAt: at, settledAt: null, releasedAt: null, reason: null, version: 1 };
    await post(repo, postings('hold', { txId: `hold:${hold.id}`, principalId, amountMinor, holdId: hold.id, taskId: task.id, mandateId, currency: hold.currency, createdAt: at }));
    balance.heldMinor += amountMinor;
    balance.version++; balance.updatedAt = at;
    await repo.save('buyer-balance', balance);
    await repo.save('balance-hold', hold);
    assignment.holdId = hold.id;
    assignment.holdStatus = 'held';
    await context.buyingEvents.record(repo, {
      principalId, taskId: task.id, mandateId, connectionId, actor: actor.agent ? 'ai' : 'principal', type: 'hold.placed',
      amountMinor, offerId: offer.id, holdId: hold.id, approvalId, data: { payoutMinor, feeMinor },
    });
    return holdView(hold);
  }

  // Σ of a mandate's live and settled holds (D6). Read-only.
  async function mandateUsage(repo, mandateId) {
    const holds = await pages(after => repo.page('balance-hold', 'tenant_id', mandateId, { after, limit: PAGE, statuses: ['held', 'settled'] }));
    const usage = { heldMinor: 0, settledMinor: 0 };
    for (const hold of holds) usage[hold.status === 'held' ? 'heldMinor' : 'settledMinor'] += hold.amountMinor;
    return usage;
  }

  // The whole ledger against every balance and hold. For tests and operators.
  async function ledgerCheck(repo) {
    const check = async reader => {
      const scan = kind => pages(after => reader.scan(kind, { after, limit: PAGE }));
      return ledger.reconcile(await scan('ledger-entry'), await scan('buyer-balance'), await scan('balance-hold'));
    };
    return repo ? check(repo) : repository.read(check);
  }

  async function hold(repo, holdId) { return holdId ? holdView(await repo.get('balance-hold', holdId)) : null; }

  async function balance(actor) {
    activeActor(actor);
    return repository.read(async repo => balanceView(await repo.get('buyer-balance', actor.user.id) || virtualBalance()));
  }

  async function openTestBalance(actor, body, key) {
    activeActor(actor);
    exactKeys(body, []);
    if (actor.agent) fail(403, 'FORBIDDEN', 'Only your person can open the test balance.');
    const userId = actor.user.id;
    return command(userId, key, ['open-test-balance'], async () => null,
      async repo => balanceView(await openBalance(repo, userId, now())), balanceLock(userId));
  }

  return {
    checkFunds, placeHold, syncHold, mandateUsage, ledgerCheck, paymentStatus, hold,
    commands: { balance, openTestBalance },
  };
}

module.exports = { createTestBalance, syncHold, paymentStatus, holdView, TEST_BALANCE_GRANT_MINOR };
