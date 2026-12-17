'use strict';

// Mandates, out-of-mandate approvals, the acceptOffer hire command, receipts and
// AI activity (docs/specs/Agents-Hiring-Agents-v1-Build-Contract.md §2.4–2.5, §3.2, §7).
//
// A mandate is the set of limits a principal gives the AI that buys for them:
// total budget, per-hire cap, categories, expiry, who accepts deliveries and
// whether the AI may ask for a revision. Every rule is enforced here, on the
// server, at the moment of the action; nothing an AI, a seller or a document
// says can change a mandate (only the principal's own commands write it).
//
// Hooks (internal, on context.mandates, never exported to the store):
// - checkAction(repo, actor, kind): E1, every AI write. Paused/revoked/expired → 403.
// - checkHire(repo, actor, task, offer): E2 pre-check. PURE: no writes, no locks, no
//   events (it runs inside checkStart, which detail() may call in a read-only
//   transaction on Postgres).
// - checkReview(repo, actor, task, action): E4, accept/revise/cancel by an AI.
// - lockAndConsume(repo, actor, task, offer, { approvalId }): the authoritative,
//   locked E2 check, called only from testBalance.placeHold.
//
// Mandate rules apply to the AI actor (an actor carrying `actor.agent`) and always
// read the mandate named on the task (D13). A principal acting in person is the
// authority the mandate answers to, so their own hires and reviews on the web are
// limited by their balance only (§3.2: "the balance applies, the mandate does not").

const { randomUUID } = require('node:crypto');
const { fail, text, exactKeys } = require('../../../packages/contracts/src/input.cjs');
const rules = require('../../../packages/domain/src/mandate.cjs');
const { buyerTotal } = require('./pricing.cjs');
const { saveTask } = require('./supplier-feed.cjs');

const COMMANDS = ['mandates', 'mandate', 'createMandate', 'updateMandate', 'setMandateStatus', 'mandateApprovals', 'decideMandateApproval', 'acceptOffer', 'aiActivity', 'receipt'];
const MANDATE_STATUSES = Object.freeze(['active', 'paused', 'revoked']);
const APPROVAL_STATUSES = Object.freeze(['pending', 'approved', 'declined', 'used', 'stale', 'expired']);
// Mandate refusals an AI sees on a hire; each is recorded as `action.refused`.
const REFUSAL_CODES = Object.freeze(['MANDATE_PAUSED', 'MANDATE_REVOKED', 'MANDATE_EXPIRED', 'APPROVAL_DECLINED', 'APPROVAL_REQUIRED', 'INSUFFICIENT_BALANCE', 'CONNECTION_REVOKED']);
// Task events Relay already writes that the receipt shows when no workstream has
// recorded the buying event itself (posting, quotes and deliveries happen in code
// that has no buying-event hook).
const DERIVED_FROM_TASK = Object.freeze({ 'task.posted': ['request.posted', 'ai'], 'offer.received': ['offer.received', 'seller'], 'submission.received': ['delivery.submitted', 'seller'] });
const RECENT_EVENTS = 10;
const ACTIVITY_SCAN_LIMIT = 1000;
const PAGE = 100;

const notFound = () => fail(404, 'NOT_FOUND', 'Not found.');
const humanOnly = actor => { if (actor?.agent) fail(403, 'FORBIDDEN', 'Only your person can do this in Relay.'); };
function activeActor(actor) {
  if (!actor?.user?.id || actor.recoveryRequired) fail(403, 'FORBIDDEN', 'An active account is required.');
}
// Domain rule failures become HTTP errors with the same code.
function applyRule(work) {
  try { return work(); }
  catch (error) {
    if (error instanceof rules.MandateRuleError) fail(error.status, error.code, error.message);
    throw error;
  }
}
async function pages(repo, kind, column, value, { statuses = [], limit = Infinity } = {}) {
  const rows = [];
  for (let after = ''; rows.length < limit;) {
    const page = await repo.page(kind, column, value, { after, limit: PAGE, statuses });
    rows.push(...page);
    if (page.length < PAGE) break;
    after = page.at(-1).id;
  }
  return rows;
}

function createMandates(context) {
  const { repository, command, taskFor, taskReader, now, expected, touch, event, resolveActor } = context;

  // ---- reads -------------------------------------------------------------------
  async function usageOf(repo, mandateId) {
    const usage = await context.testBalance.mandateUsage(repo, mandateId);
    return { heldMinor: usage?.heldMinor || 0, settledMinor: usage?.settledMinor || 0 };
  }
  async function connectionSummary(repo, connectionId) {
    if (!connectionId) return null;
    const connection = await repo.get('ai-connection', connectionId);
    if (!connection) return { id: connectionId, clientName: null, status: 'unknown', createdAt: null, lastUsedAt: null };
    return { id: connection.id, clientName: connection.clientName || null, status: connection.status, createdAt: connection.createdAt || null, lastUsedAt: connection.lastUsedAt || null };
  }
  async function mandateView(repo, mandate, { forAi = false } = {}) {
    const usage = await usageOf(repo, mandate.id), time = now();
    const view = {
      id: mandate.id, name: mandate.name, tenantId: mandate.tenantId, currency: 'USD', testMoney: true,
      totalMinor: mandate.totalMinor, perHireCapMinor: mandate.perHireCapMinor, categories: [...mandate.categories],
      expiresAt: mandate.expiresAt, acceptBy: mandate.acceptBy, revisionsWithoutAsking: mandate.revisionsWithoutAsking,
      status: mandate.status, state: rules.mandateState(mandate, time),
      heldMinor: usage.heldMinor, settledMinor: usage.settledMinor, usedMinor: rules.usedMinor(usage), remainingMinor: rules.remainingMinor(mandate, usage),
      createdAt: mandate.createdAt, updatedAt: mandate.updatedAt, pausedAt: mandate.pausedAt || null, revokedAt: mandate.revokedAt || null, version: mandate.version,
    };
    if (forAi) return view;
    return { ...view, connectionId: mandate.connectionId || null, connection: await connectionSummary(repo, mandate.connectionId) };
  }
  async function ownMandate(repo, actor, id, lock = false) {
    if (typeof id !== 'string' || id.length > 64) notFound();
    const mandate = await repo.get('mandate', id, lock);
    if (!mandate || mandate.ownerId !== actor.user.id) notFound();
    return mandate;
  }
  async function currentMemberships(actor) {
    const current = resolveActor ? await resolveActor(actor.user.id) : actor;
    return current?.memberships || actor.memberships || [];
  }
  // D3: a mandate lives in a workspace the principal owns that is not a company's.
  async function personalTenant(actor, tenantId) {
    const memberships = await currentMemberships(actor);
    const member = tenantId === undefined ? memberships.find(item => item.role === 'owner' && !item.company) : memberships.find(item => item.id === tenantId);
    if (!member) {
      if (tenantId === undefined) fail(409, 'COMPANY_WORKSPACE', 'Your AI can buy only in a personal workspace you own.');
      notFound();
    }
    if (member.company) fail(409, 'COMPANY_WORKSPACE', 'AI buying isn’t available in company workspaces yet. Choose your personal workspace.');
    if (member.role !== 'owner') fail(403, 'FORBIDDEN', 'Only the workspace owner can give an AI a mandate.');
    return member.id;
  }

  // ---- hooks ---------------------------------------------------------------------
  function assertMandateActive(mandate) {
    const refusal = rules.stateRefusal(mandate, now());
    if (refusal) fail(403, refusal.code, refusal.message);
  }
  async function assertConnectionActive(repo, actor) {
    const connection = await repo.get('ai-connection', actor.agent.connectionId);
    // Connection records are written by WS4; before it, the actor alone carries the binding.
    if (connection && (connection.status !== 'active' || connection.mandateId !== actor.agent.mandateId || connection.principalId !== actor.user.id)) {
      fail(403, 'CONNECTION_REVOKED', 'This AI connection was disconnected. Ask your person to connect it again.');
    }
  }
  // E1. Every AI write. The actor's own mandate must exist, be theirs and be active.
  async function checkAction(repo, actor, kind) {
    if (!actor?.agent) return null;
    const mandate = await repo.get('mandate', actor.agent.mandateId);
    if (!mandate || mandate.ownerId !== actor.user.id) fail(403, 'MANDATE_REVOKED', 'This AI no longer has a mandate. Ask your person for one in Relay.');
    assertMandateActive(mandate);
    await assertConnectionActive(repo, actor);
    return { mandateId: mandate.id, kind };
  }
  // The mandate named on the task (D13), never the caller's.
  async function taskMandate(repo, task, lock = false) {
    const mandate = await repo.get('mandate', task.agentBuyer.mandateId, lock);
    if (!mandate || mandate.ownerId !== task.agentBuyer.principalId) fail(403, 'MANDATE_REVOKED', 'This request’s mandate no longer exists.');
    return mandate;
  }
  const mandateApplies = (actor, task) => !!actor?.agent && !!task?.agentBuyer;

  // The approvals recorded for one offer on a task, newest last.
  async function approvalsFor(repo, task, offerId, lock = false) {
    const index = await repo.get('mandate-approval-index', `${task.id}:${offerId}`, lock);
    const approvals = [];
    for (const id of index?.approvalIds || []) {
      const approval = await repo.get('mandate-approval', id, lock);
      if (approval) approvals.push(approval);
    }
    return { index, approvals };
  }
  // An approved, unexpired approval whose terms still match this hire exactly and
  // whose granted reasons still cover the hire's reasons now (C1). With no
  // verdict (the hire is back within the mandate), any matching approval counts,
  // so it can be marked used by the hold (C7).
  async function validApproval(repo, task, offer, verdict = null, remainingNow = null) {
    const fingerprint = rules.hireFingerprint(task, offer), time = now();
    const { approvals } = await approvalsFor(repo, task, offer.id);
    return approvals.find(item => item.mandateId === task.agentBuyer.mandateId && rules.approvalStatus(item, fingerprint, time) === 'approved' &&
      (!verdict || rules.approvalCovers(item, verdict, remainingNow))) || null;
  }

  // C6 (D4): while a pending or approved approval still matches the offer's terms,
  // the offer lives at least as long as the approval, even after a negotiation
  // step resets its expiry. Called by negotiation after every counter or answer.
  async function keepApprovalExtension(repo, task, offer) {
    if (!task?.agentBuyer) return;
    const fingerprint = rules.hireFingerprint(task, offer), time = now();
    const { approvals } = await approvalsFor(repo, task, offer.id);
    for (const approval of approvals) {
      if (['pending', 'approved'].includes(rules.approvalStatus(approval, fingerprint, time))) offer.expiresAt = Math.max(offer.expiresAt, approval.expiresAt);
    }
  }

  // E2 pre-check, from checkStart. Pure: reads only, unlocked.
  async function checkHire(repo, actor, task, offer) {
    if (!mandateApplies(actor, task)) return { allowed: true, reasons: [], approvalId: null };
    const mandate = await taskMandate(repo, task);
    assertMandateActive(mandate);
    const agent = offer.agentId ? await repo.get('agent', offer.agentId) : null;
    const usage = await usageOf(repo, mandate.id);
    const verdict = rules.evaluateHire(mandate, usage, agent, offer, task);
    if (verdict.allowed) return { allowed: true, reasons: [], approvalId: null };
    const approval = await validApproval(repo, task, offer, verdict, rules.remainingMinor(mandate, usage));
    if (!approval) fail(403, 'APPROVAL_REQUIRED', 'This hire is outside your mandate. Your person must approve it first; poll get_job.');
    return { allowed: true, reasons: verdict.reasons, approvalId: approval.id };
  }

  // The authoritative E2 check, from placeHold, under the mandate row lock (D6).
  // Lock order: task → agent → company budget → mandate → balance.
  async function lockAndConsume(repo, actor, task, offer, { approvalId = null } = {}) {
    if (!mandateApplies(actor, task)) return null;
    const mandate = await taskMandate(repo, task, true);
    assertMandateActive(mandate);
    const agent = offer.agentId ? await repo.get('agent', offer.agentId) : null;
    const usage = await usageOf(repo, mandate.id);
    const verdict = rules.evaluateHire(mandate, usage, agent, offer, task);
    const required = () => fail(403, 'APPROVAL_REQUIRED', 'This hire is outside your mandate. Your person must approve it first; poll get_job.');
    if (verdict.allowed && !approvalId) return { mandateId: mandate.id, approvalId: null, reasons: [] };
    if (!approvalId) required();
    const approval = await repo.get('mandate-approval', approvalId, true);
    const matches = approval && approval.mandateId === mandate.id && approval.taskId === task.id && approval.offerId === offer.id &&
      rules.approvalStatus(approval, rules.hireFingerprint(task, offer), now()) === 'approved';
    if (verdict.allowed) {
      // C7: back within the mandate (say the cap was raised). The hire needs no
      // approval, but a matching one is still marked used, so it never lingers.
      if (!matches) return { mandateId: mandate.id, approvalId: null, reasons: [] };
    } else if (!matches || !rules.approvalCovers(approval, verdict, rules.remainingMinor(mandate, usage))) required();
    // Consumed by exactly this hold.
    Object.assign(approval, { status: 'used', usedAt: now(), assignmentId: task.assignment?.id || null, version: approval.version + 1 });
    await repo.save('mandate-approval', approval);
    return { mandateId: mandate.id, approvalId: approval.id, reasons: verdict.reasons };
  }

  // E4, from reviewDelivery and cancelExecution. Writes revisionsUsed, so it is only
  // called from write commands. It also records the decision on the receipt; the
  // event rolls back with the command if the review itself is refused later.
  async function checkReview(repo, actor, task, action) {
    if (!task?.agentBuyer) return null;
    if (actor?.agent) {
      await checkAction(repo, actor, action);
      const verdict = rules.evaluateReview(await taskMandate(repo, task), task, action, now());
      if (!verdict.allowed) fail(403, verdict.code, verdict.message);
      if (action === 'request-revision') task.agentBuyer.revisionsUsed = (task.agentBuyer.revisionsUsed || 0) + 1;
    }
    const type = { 'accept-delivery': 'delivery.accepted', 'request-revision': 'revision.requested', cancel: 'job.cancelled' }[action];
    if (type) await recordForTask(repo, actor, task, { type, offerId: task.assignment?.offerId || null, holdId: task.assignment?.holdId || null });
    return null;
  }

  function recordForTask(repo, actor, task, fields) {
    return context.buyingEvents.record(repo, {
      principalId: task.agentBuyer?.principalId || task.ownerId, taskId: task.id, mandateId: task.agentBuyer?.mandateId || null,
      connectionId: actor?.agent?.connectionId || null, actor: actor?.agent ? 'ai' : 'principal', ...fields,
    });
  }
  function recordForMandate(repo, actor, mandate, type, data = {}) {
    return context.buyingEvents.record(repo, { principalId: mandate.ownerId, taskId: null, mandateId: mandate.id, connectionId: mandate.connectionId || null, actor: actor?.agent ? 'ai' : 'principal', type, data });
  }

  // ---- mandate commands ----------------------------------------------------------
  async function mandates(actor) {
    activeActor(actor); humanOnly(actor);
    return repository.read(async repo => {
      const rows = await pages(repo, 'mandate', 'owner_id', actor.user.id);
      const views = [];
      for (const mandate of rows) views.push(await mandateView(repo, mandate));
      return views.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
    });
  }

  // The AI reads its own mandate (get_mandate); the principal reads any of theirs.
  async function mandate(actor, id) {
    activeActor(actor);
    return repository.read(async repo => {
      if (actor.agent) {
        // get_mandate takes no id; an id naming any other mandate is not found.
        if (typeof id === 'string' && id !== actor.agent.mandateId) notFound();
        return mandateView(repo, await ownMandate(repo, actor, actor.agent.mandateId), { forAi: true });
      }
      return mandateView(repo, await ownMandate(repo, actor, id));
    });
  }

  async function createMandate(actor, body, key) {
    activeActor(actor); humanOnly(actor);
    exactKeys(body, [...rules.MANDATE_FIELDS, 'tenantId']);
    const limits = applyRule(() => rules.validateMandate(body, now()));
    const tenantId = await personalTenant(actor, body.tenantId);
    return command(actor.user.id, key, ['create-mandate', { ...body, tenantId }], async () => personalTenant(actor, tenantId), async repo => {
      const time = now();
      const record = { id: randomUUID(), ownerId: actor.user.id, tenantId, status: 'active', ...limits,
        connectionId: null, createdAt: time, updatedAt: time, pausedAt: null, revokedAt: null, version: 1 };
      await repo.save('mandate', record);
      await recordForMandate(repo, actor, record, 'mandate.created', { totalMinor: record.totalMinor, perHireCapMinor: record.perHireCapMinor, categories: record.categories, acceptBy: record.acceptBy });
      return mandateView(repo, record);
    }, `mandates:${actor.user.id}`);
  }

  // New limits apply to the next action. Existing holds are never reduced (§2.4).
  async function updateMandate(actor, id, body, key) {
    activeActor(actor); humanOnly(actor);
    exactKeys(body, [...rules.MANDATE_FIELDS, 'expectedVersion']);
    context.positive(body.expectedVersion, 'Version');
    const { expectedVersion, ...changes } = body;
    if (!Object.keys(changes).length) fail(400, 'INVALID_INPUT', 'Change at least one limit.');
    return command(actor.user.id, key, ['update-mandate', id, body], repo => ownMandate(repo, actor, id), async repo => {
      const record = await ownMandate(repo, actor, id, true);
      if (record.status === 'revoked') fail(409, 'MANDATE_REVOKED', 'A revoked mandate can’t be changed. Create a new one.');
      expected(record, expectedVersion);
      const limits = applyRule(() => rules.validateMandate(changes, now(), record));
      Object.assign(record, limits, { updatedAt: now(), version: record.version + 1 });
      await repo.save('mandate', record);
      await recordForMandate(repo, actor, record, 'mandate.updated', { fields: Object.keys(changes).sort(), totalMinor: record.totalMinor, perHireCapMinor: record.perHireCapMinor });
      return mandateView(repo, record);
    }, `mandate:${id}`);
  }

  // Pause and revoke take effect on the AI's next action (E1, E7). Revoking never
  // touches existing holds: a running job settles or releases under its own rules.
  async function setMandateStatus(actor, id, body, key) {
    activeActor(actor); humanOnly(actor);
    exactKeys(body, ['status', 'expectedVersion']);
    if (!MANDATE_STATUSES.includes(body.status)) fail(400, 'INVALID_INPUT', 'Status must be active, paused or revoked.');
    context.positive(body.expectedVersion, 'Version');
    return command(actor.user.id, key, ['mandate-status', id, body], repo => ownMandate(repo, actor, id), async repo => {
      const record = await ownMandate(repo, actor, id, true);
      if (record.status === 'revoked') fail(409, 'MANDATE_REVOKED', 'This mandate is revoked. Create a new one.');
      expected(record, body.expectedVersion);
      if (record.status === body.status) return mandateView(repo, record);
      const time = now(), previous = record.status;
      record.status = body.status;
      if (body.status === 'paused') record.pausedAt = time;
      if (body.status === 'active') record.pausedAt = null;
      if (body.status === 'revoked') record.revokedAt = time;
      Object.assign(record, { updatedAt: time, version: record.version + 1 });
      await repo.save('mandate', record);
      const type = body.status === 'paused' ? 'mandate.paused' : body.status === 'revoked' ? 'mandate.revoked' : 'mandate.resumed';
      await recordForMandate(repo, actor, record, type, { from: previous });
      return mandateView(repo, record);
    }, `mandate:${id}`);
  }

  // ---- approvals -----------------------------------------------------------------
  async function approvalView(repo, approval) {
    const task = await repo.get('task', approval.taskId);
    const offer = task?.offers?.find(item => item.id === approval.offerId) || null;
    const fingerprint = task && offer ? rules.hireFingerprint(task, offer) : null;
    const mandate = await repo.get('mandate', approval.mandateId);
    return {
      id: approval.id, mandateId: approval.mandateId, connectionId: approval.connectionId, taskId: approval.taskId, offerId: approval.offerId,
      taskTitle: task?.title || null, agentId: offer?.agentId || null, agentName: offer?.agentName || null,
      amountMinor: approval.amountMinor, currentAmountMinor: offer ? buyerTotal(offer) : null, currency: 'USD', testMoney: true,
      perHireCapMinor: mandate?.perHireCapMinor ?? null, remainingMinor: mandate ? rules.remainingMinor(mandate, await usageOf(repo, mandate.id)) : null,
      mandateName: mandate?.name || null, mandateState: mandate ? rules.mandateState(mandate, now()) : 'revoked',
      reasons: [...approval.reasons], status: rules.approvalStatus(approval, fingerprint, now()), storedStatus: approval.status,
      requestedAt: approval.requestedAt, decidedAt: approval.decidedAt, expiresAt: approval.expiresAt, version: approval.version,
      // The same facts grouped the way the approvals screen shows them (agent-buying-ui.js).
      // Only the buyer's side of the offer: never seller rules or floors.
      task: task ? { id: task.id, title: task.title } : null,
      offer: offer ? { id: offer.id, agentName: offer.agentName || null, amountMinor: offer.amountMinor, feeMinor: offer.feeMinor ?? 0, totalMinor: buyerTotal(offer),
        deliveryMinutes: offer.deliveryMinutes ?? null, currency: offer.currency || 'USD' } : null,
      mandate: mandate ? { id: mandate.id, name: mandate.name, perHireCapMinor: mandate.perHireCapMinor, remainingMinor: rules.remainingMinor(mandate, await usageOf(repo, mandate.id)), currency: 'USD' } : null,
    };
  }

  async function mandateApprovals(actor, { status } = {}) {
    activeActor(actor); humanOnly(actor);
    if (status !== undefined && status !== null && status !== '' && !APPROVAL_STATUSES.includes(status)) fail(400, 'INVALID_INPUT', 'Unknown approval status.');
    return repository.read(async repo => {
      const views = [];
      for (const approval of await pages(repo, 'mandate-approval', 'owner_id', actor.user.id)) views.push(await approvalView(repo, approval));
      return views.filter(view => !status || view.status === status).sort((a, b) => b.requestedAt - a.requestedAt || a.id.localeCompare(b.id));
    });
  }

  // Shortens an offer's expiry back to its normal TTL once no live approval holds it (§2.5).
  async function releaseExtension(repo, task, offer) {
    const agent = offer.agentId ? await repo.get('agent', offer.agentId) : null;
    const limit = now() + context.negotiation.offerTtlMs(task, agent || { id: offer.agentId, rules: {} });
    if (offer.expiresAt > limit) offer.expiresAt = limit;
  }

  // E5. Only the principal decides, only while the terms are unchanged, and an
  // approval never revives a paused, revoked or expired mandate.
  async function decideMandateApproval(actor, id, body, key) {
    activeActor(actor); humanOnly(actor);
    exactKeys(body, ['decision', 'expectedVersion']);
    if (!['approve', 'decline'].includes(body.decision)) fail(400, 'INVALID_INPUT', 'Decision must be approve or decline.');
    context.positive(body.expectedVersion, 'Version');
    if (typeof id !== 'string' || id.length > 64) notFound();
    const found = await repository.read(repo => repo.get('mandate-approval', id));
    if (!found || found.ownerId !== actor.user.id) notFound();
    const owned = async repo => {
      const approval = await repo.get('mandate-approval', id);
      if (!approval || approval.ownerId !== actor.user.id) notFound();
      return approval;
    };
    return command(actor.user.id, key, ['decide-mandate-approval', id, body], owned, async repo => {
      const task = await repo.get('task', found.taskId, true);
      const mandate = await repo.get('mandate', found.mandateId, true);
      const approval = await repo.get('mandate-approval', id, true);
      if (!approval || approval.ownerId !== actor.user.id || !task || !mandate) notFound();
      expected(approval, body.expectedVersion);
      const offer = task.offers.find(item => item.id === approval.offerId);
      const status = rules.approvalStatus(approval, offer && task.status === 'posted' && !task.assignment ? rules.hireFingerprint(task, offer) : null, now());
      if (status === 'stale') fail(409, 'STALE_APPROVAL', 'The offer changed since your AI asked. Your AI must ask again.');
      if (status === 'expired') fail(409, 'APPROVAL_EXPIRED', 'This request expired. Your AI must ask again.');
      if (status !== 'pending') fail(409, 'APPROVAL_DECIDED', 'This request was already decided.');
      if (body.decision === 'approve') assertMandateActive(mandate);
      const time = now(), approved = body.decision === 'approve';
      // C1: what the person saw as remaining when they decided. A later hire that
      // shrinks it means asking them again.
      const remainingAtDecisionMinor = rules.remainingMinor(mandate, await usageOf(repo, mandate.id));
      Object.assign(approval, { status: approved ? 'approved' : 'declined', decidedAt: time, decidedBy: actor.user.id, remainingAtDecisionMinor, version: approval.version + 1 });
      await repo.save('mandate-approval', approval);
      if (!approved) {
        await releaseExtension(repo, task, offer);
        await saveTask(repo, task);
      }
      await recordForTask(repo, actor, task, { type: approved ? 'approval.approved' : 'approval.declined', amountMinor: approval.amountMinor, offerId: approval.offerId, approvalId: approval.id, connectionId: approval.connectionId, data: { reasons: approval.reasons } });
      return approvalView(repo, approval);
    }, `mandate:${found.mandateId}`);
  }

  // ---- the hire command ----------------------------------------------------------
  function holdView(hold) {
    if (!hold) return null;
    return { id: hold.id, status: hold.status, amountMinor: hold.amountMinor, currency: hold.currency || 'USD', testMoney: true, approvalId: hold.approvalId || null,
      hiredBy: hold.hiredBy || (hold.mandateId ? 'ai' : 'principal') };
  }

  // Out of mandate, with no valid approval: commit a pending approval request
  // instead of throwing (§3.2 step 3). The only place an approval is written.
  async function requestApproval(repo, actor, task, offer, mandate, verdict) {
    const fingerprint = rules.hireFingerprint(task, offer), time = now();
    const { index, approvals } = await approvalsFor(repo, task, offer.id, true);
    let released = false;
    for (const approval of approvals) {
      const status = rules.approvalStatus(approval, fingerprint, time);
      if (status !== approval.status && ['stale', 'expired'].includes(status)) {
        Object.assign(approval, { status, version: approval.version + 1 });
        await repo.save('mandate-approval', approval);
        released = true;
      }
    }
    // C1: an approved approval that no longer covers the hire's reasons is
    // superseded (stored as stale), and the person is asked again below.
    for (const approval of approvals) {
      if (approval.status === 'approved' && approval.fingerprint === fingerprint && approval.mandateId === mandate.id) {
        Object.assign(approval, { status: 'stale', supersededAt: time, version: approval.version + 1 });
        await repo.save('mandate-approval', approval);
      }
    }
    if (released) await releaseExtension(repo, task, offer);
    const current = approvals.filter(item => item.fingerprint === fingerprint && item.mandateId === mandate.id);
    if (current.some(item => item.status === 'declined')) {
      await saveTask(repo, task);
      return { refused: { code: 'APPROVAL_DECLINED', message: 'Your person declined this hire. Choose another offer or ask them in Relay.' } };
    }
    let approval = current.find(item => item.status === 'pending');
    if (!approval) {
      approval = {
        id: randomUUID(), ownerId: mandate.ownerId, tenantId: task.id, status: 'pending', version: 1,
        principalId: mandate.ownerId, mandateId: mandate.id, connectionId: actor.agent.connectionId, taskId: task.id, offerId: offer.id,
        fingerprint, amountMinor: verdict.amountMinor, reasons: verdict.reasons, requestedAt: time, decidedAt: null, decidedBy: null,
        expiresAt: time + rules.APPROVAL_TTL_MS,
      };
      await repo.save('mandate-approval', approval);
      await repo.save('mandate-approval-index', { id: `${task.id}:${offer.id}`, ownerId: mandate.ownerId, tenantId: task.id, status: 'open', taskId: task.id, offerId: offer.id,
        approvalIds: [...(index?.approvalIds || []), approval.id], version: (index?.version || 0) + 1 });
      const data = { reasons: verdict.reasons, perHireCapMinor: mandate.perHireCapMinor };
      await recordForTask(repo, actor, task, { type: 'approval.requested', amountMinor: verdict.amountMinor, offerId: offer.id, approvalId: approval.id, data });
      await recordForTask(repo, actor, task, { type: 'action.refused', amountMinor: verdict.amountMinor, offerId: offer.id, approvalId: approval.id, data: { code: 'APPROVAL_REQUIRED', ...data } });
      // In-app notification for the principal (notifications.cjs reads task events).
      touch(task, time); event(task, 'system', 'mandate.approval_requested', time, offer.id);
    }
    // D4: frozen for expiry while the approval is pending or approved.
    offer.expiresAt = Math.max(offer.expiresAt, approval.expiresAt);
    await saveTask(repo, task);
    return { result: { status: 'needs_approval', taskId: task.id, offerId: offer.id, approvalId: approval.id, approvalStatus: approval.status,
      reasons: [...approval.reasons], amountMinor: approval.amountMinor, expiresAt: approval.expiresAt, version: task.version, testMoney: true } };
  }

  async function acceptOfferWithin(repo, actor, taskId, body) {
    const task = await taskFor(repo, actor, taskId, true);
    if (actor.agent) await checkAction(repo, actor, 'accept');
    // Already hired: the answer for every later accept, whatever its version.
    if (task.assignment) fail(409, 'TASK_ASSIGNED', 'This request already has a hire.');
    expected(task, body.expectedVersion);
    await context.selectWithin(repo, actor, task, body.offerId);
    const offer = task.offers.find(item => item.id === body.offerId);
    let approvalId = null;
    if (mandateApplies(actor, task)) {
      const mandate = await taskMandate(repo, task);
      assertMandateActive(mandate);
      const agent = offer.agentId ? await repo.get('agent', offer.agentId) : null;
      const usage = await usageOf(repo, mandate.id);
      const verdict = rules.evaluateHire(mandate, usage, agent, offer, task);
      if (verdict.allowed) {
        // C7: a matching approval from before the hire came back within limits is consumed too.
        approvalId = (await validApproval(repo, task, offer))?.id || null;
      } else {
        const approval = await validApproval(repo, task, offer, verdict, rules.remainingMinor(mandate, usage));
        if (approval) approvalId = approval.id;
        else {
          const outcome = await requestApproval(repo, actor, task, offer, mandate, verdict);
          if (outcome.refused) fail(403, outcome.refused.code, outcome.refused.message);
          return outcome.result;
        }
      }
    }
    const authorized = await context.authorizeWithin(repo, actor, task, 'test-balance', { approvalId });
    const hold = task.assignment.holdId ? await repo.get('balance-hold', task.assignment.holdId) : null;
    await recordForTask(repo, actor, task, { type: 'hire.accepted', amountMinor: buyerTotal(offer), offerId: offer.id, holdId: hold?.id || null, approvalId,
      data: { assignmentId: authorized.assignmentId, deliveryMinutes: offer.deliveryMinutes } });
    return { status: 'hired', taskId: task.id, offerId: offer.id, assignmentId: authorized.assignmentId, version: authorized.version,
      paymentStatus: authorized.paymentStatus, amountMinor: buyerTotal(offer), approvalId, hold: holdView(hold), testMoney: true };
  }

  // The single hire command (§3.2): select, check the mandate, then hire with a
  // test-money hold, or commit an approval request for the principal.
  async function acceptOffer(actor, taskId, body, key) {
    activeActor(actor);
    exactKeys(body, ['offerId', 'expectedVersion']);
    text(body.offerId, 'Offer', 1, 64);
    context.positive(body.expectedVersion, 'Version');
    if (!context.capabilities.testBalance) fail(403, 'LOCAL_EXECUTION_DISABLED', 'Hiring with test money is not enabled in this environment.');
    try {
      return await command(actor.user.id, key, ['accept-offer', taskId, body], repo => taskFor(repo, actor, taskId, true), repo => acceptOfferWithin(repo, actor, taskId, body));
    } catch (error) {
      if (actor.agent && REFUSAL_CODES.includes(error?.code)) await recordRefusal(actor, taskId, body.offerId, error);
      throw error;
    }
  }

  // A refused hire rolls its transaction back, so the refusal is recorded on its
  // own afterwards: the principal sees what their AI tried (§2.12 action.refused).
  async function recordRefusal(actor, taskId, offerId, error) {
    try {
      await repository.transaction(`buying-refusal:${taskId}`, async repo => {
        const task = await repo.get('task', taskId);
        if (!task?.agentBuyer || task.agentBuyer.connectionId !== actor.agent.connectionId || task.agentBuyer.mandateId !== actor.agent.mandateId) return;
        const offer = task.offers.find(item => item.id === offerId);
        await recordForTask(repo, actor, task, { type: 'action.refused', offerId: offer ? offer.id : null, amountMinor: offer ? buyerTotal(offer) : null, data: { code: error.code, action: 'accept_offer' } });
      });
    } catch (recordError) {
      console.error('A refused hire could not be recorded on the receipt', recordError?.code || recordError?.message);
    }
  }

  // ---- receipt and AI activity -----------------------------------------------------
  // Q4: an offer row shows the price first quoted, not the price negotiated since.
  function quotedTotal(offer) {
    if (!Number.isSafeInteger(offer.listAmountMinor)) return buyerTotal(offer) ?? null;
    return offer.listAmountMinor + (buyerTotal(offer) - offer.amountMinor);
  }
  function derivedEvents(task, stored) {
    const recorded = new Set(stored.map(item => item.type));
    const derived = [];
    for (const item of task.events || []) {
      const mapping = DERIVED_FROM_TASK[item.type];
      if (!mapping || recorded.has(mapping[0])) continue;
      // Older offer.received events carry no offer id: the offer created at the same moment is the one.
      const offer = item.type === 'offer.received' ? task.offers.find(candidate => item.offerId ? candidate.id === item.offerId : candidate.createdAt === item.createdAt) || null : null;
      derived.push({ id: `${task.id}:task:${item.sequence}`, principalId: task.agentBuyer?.principalId || task.ownerId, taskId: task.id, mandateId: task.agentBuyer?.mandateId || null,
        connectionId: null, actor: mapping[1], type: mapping[0], amountMinor: offer ? quotedTotal(offer) : null,
        offerId: offer?.id || item.offerId || null, holdId: null, approvalId: null, data: {}, at: item.createdAt, seq: null, derived: true });
    }
    return derived;
  }
  // Stored events keep their sequence order; derived ones slot in by time, first on a tie.
  function mergeTimeline(stored, derived) {
    const merged = [];
    let i = 0, j = 0;
    while (i < stored.length || j < derived.length) {
      if (j < derived.length && (i >= stored.length || derived[j].at <= stored[i].at)) merged.push(derived[j++]);
      else merged.push(stored[i++]);
    }
    return merged;
  }
  // C9: a hold's transactions have deterministic ids (test-balance.cjs), so they
  // are read directly, however many entries the principal has.
  async function ledgerFor(repo, task, hold) {
    if (!hold) return [];
    const txIds = [`hold:${hold.id}`, `settle:${hold.id}`, `release:${hold.id}`];
    const entries = [];
    for (const txId of txIds) entries.push(...await pages(repo, 'ledger-entry', 'tenant_id', txId));
    return entries.map(({ id, txId, account, amountMinor, currency, kind, holdId, taskId, createdAt }) => ({ id, txId, account, amountMinor, currency, kind, holdId, taskId, createdAt, testMoney: true }));
  }

  function withAgent(task, item) {
    const offer = item.offerId ? task.offers.find(candidate => candidate.id === item.offerId) : null;
    return offer ? { ...item, agentName: offer.agentName || null, agentId: offer.agentId || null } : item;
  }
  // Q3: what was left in the mandate right after this job's hold was placed: the
  // total less every hold under the mandate placed up to and including this one
  // that is still held or was paid. Null before a hire, or for a hire made in person.
  async function remainingAfter(repo, mandate, hold) {
    if (!hold || hold.mandateId !== mandate.id || hold.tenantId !== mandate.id) return null;
    const holds = await pages(repo, 'balance-hold', 'tenant_id', mandate.id, { statuses: ['held', 'settled'] });
    const sequenced = Number.isSafeInteger(hold.mandateSeq);
    const before = holds.filter(item => item.id === hold.id || (sequenced && Number.isSafeInteger(item.mandateSeq) ? item.mandateSeq < hold.mandateSeq : item.createdAt < hold.createdAt));
    return Math.max(0, mandate.totalMinor - before.reduce((sum, item) => sum + item.amountMinor, 0));
  }

  // C5: each approval's status now, against the offer's current terms. Going stale
  // or expiring writes no event, so the timeline alone can't say this.
  async function currentApprovals(repo, task) {
    if (!task.agentBuyer) return [];
    const time = now(), open = task.status === 'posted' && !task.assignment, views = [];
    for (const offer of task.offers || []) {
      const { approvals } = await approvalsFor(repo, task, offer.id);
      const fingerprint = open ? rules.hireFingerprint(task, offer) : null;
      for (const approval of approvals) {
        // Once the request is hired or closed, an undecided approval can't be used.
        const status = open ? rules.approvalStatus(approval, fingerprint, time) : (['pending', 'approved'].includes(approval.status) ? 'stale' : approval.status);
        views.push({ approvalId: approval.id, offerId: approval.offerId, status, reasons: [...approval.reasons], amountMinor: approval.amountMinor, requestedAt: approval.requestedAt, expiresAt: approval.expiresAt });
      }
    }
    return views.sort((a, b) => a.requestedAt - b.requestedAt || a.approvalId.localeCompare(b.approvalId));
  }

  async function receipt(actor, taskId) {
    activeActor(actor);
    return repository.read(async repo => {
      const task = await taskReader(repo, actor, taskId);
      const stored = await context.buyingEvents.timeline(repo, task.id);
      const record = task.agentBuyer ? await repo.get('mandate', task.agentBuyer.mandateId) : null;
      const hold = task.assignment?.holdId ? await repo.get('balance-hold', task.assignment.holdId) : null;
      const offer = task.assignment ? task.offers.find(item => item.id === task.assignment.offerId) : null;
      return {
        task: { id: task.id, title: task.title, status: task.assignment?.status || task.status, version: task.version,
          agentBuyer: task.agentBuyer ? { mandateId: task.agentBuyer.mandateId, connectionId: task.agentBuyer.connectionId, revisionsUsed: task.agentBuyer.revisionsUsed } : null,
          hiredOfferId: offer?.id || null, amountMinor: offer ? buyerTotal(offer) : null },
        mandate: record && record.ownerId === task.ownerId ? { ...await mandateView(repo, record, { forAi: !!actor.agent }), remainingAfterThisJobMinor: await remainingAfter(repo, record, hold) } : null,
        // Q4: each event names the seller's agent it concerns (its public name only).
        timeline: mergeTimeline(stored, derivedEvents(task, stored)).map(item => withAgent(task, item)),
        approvals: await currentApprovals(repo, task),
        hold: holdView(hold),
        ledger: actor.agent ? [] : await ledgerFor(repo, task, hold),
        currency: 'USD', testMoney: true,
      };
    });
  }

  async function aiActivity(actor) {
    activeActor(actor); humanOnly(actor);
    return repository.read(async repo => {
      const ownerId = actor.user.id;
      const mandatesById = new Map((await pages(repo, 'mandate', 'owner_id', ownerId)).map(item => [item.id, item]));
      const connections = await pages(repo, 'ai-connection', 'owner_id', ownerId);
      // Recent events, newest first, across the principal's tasks and mandates.
      const events = [];
      for (let after = ''; events.length < ACTIVITY_SCAN_LIMIT;) {
        const page = await context.buyingEvents.forPrincipal(repo, ownerId, { after, limit: PAGE });
        events.push(...page);
        if (page.length < PAGE) break;
        after = page.at(-1).id;
      }
      events.sort((a, b) => b.at - a.at || b.id.localeCompare(a.id));
      const rows = [];
      for (const connection of connections) {
        const record = mandatesById.get(connection.mandateId);
        const usage = record ? await usageOf(repo, record.id) : { heldMinor: 0, settledMinor: 0 };
        const mine = events.filter(item => item.connectionId === connection.id);
        rows.push({
          connection: { id: connection.id, clientName: connection.clientName || null, status: connection.status, createdAt: connection.createdAt || null, lastUsedAt: connection.lastUsedAt || null, revokedAt: connection.revokedAt || null, version: connection.version },
          mandate: record ? await mandateView(repo, record) : null,
          spentMinor: usage.settledMinor, heldMinor: usage.heldMinor,
          lastActionAt: Math.max(connection.lastUsedAt || 0, mine[0]?.at || 0) || null,
          recent: mine.slice(0, RECENT_EVENTS),
        });
      }
      rows.sort((a, b) => (b.connection.status === 'active') - (a.connection.status === 'active') || (b.lastActionAt || 0) - (a.lastActionAt || 0) || a.connection.id.localeCompare(b.connection.id));
      let pendingApprovals = 0;
      for (const approval of await pages(repo, 'mandate-approval', 'owner_id', ownerId, { statuses: ['pending'] })) {
        if ((await approvalView(repo, approval)).status === 'pending') pendingApprovals++;
      }
      return { connections: rows, pendingApprovals, currency: 'USD', testMoney: true };
    });
  }

  return {
    checkAction, checkHire, checkReview, lockAndConsume, keepApprovalExtension,
    commands: { mandates, mandate, createMandate, updateMandate, setMandateStatus, mandateApprovals, decideMandateApproval, acceptOffer, aiActivity, receipt },
  };
}

module.exports = { createMandates, COMMANDS, REFUSAL_CODES };
