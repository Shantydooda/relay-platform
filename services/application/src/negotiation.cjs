'use strict';

// Negotiation on Commission it requests (docs/specs/Agents-Hiring-Agents-v1-Build-Contract.md
// §2.10, §3.4, §6): bounded rounds on the existing offer, with the seller's floor,
// maximum discount and minimum delivery enforced here on every response, whatever
// the seller's own code sends. The pure rules are in packages/domain/src/negotiation.cjs.
//
// Hooks (internal, on context.negotiation; WS0 placed every call site):
// - offerTtlMs(task, agent) → how long a new offer lives (10 minutes on AI requests).
// - openOffer(task, agent, offer) → list price, minimum delivery and an open negotiation.
// - assertSelectable(offer) → 409 NEGOTIATION_OPEN while waiting on the seller.
// - buyerView(offer) → the offer as a buyer sees it, never with seller rules.
// - visibleTo(agent, task) → whether this agent may see and quote on this request.
// - acceptsAiBuyers(agent).
// Module-level syncIndex(repo, task) keeps `negotiation-index` documents in step on
// every task write (supplier-feed.cjs#saveTask).

const { fail, exactKeys } = require('../../../packages/contracts/src/input.cjs');
const { taskById, categoryOf } = require('../../../packages/domain/src/categories.cjs');
const rules = require('../../../packages/domain/src/negotiation.cjs');
const { withinQuoteLimits } = require('./quote-limits.cjs');

const { HUMAN_OFFER_TTL_MS, DEFAULT_OFFER_TTL_MINUTES, MAX_ROUNDS_PER_SIDE } = rules;
const INDEX = 'negotiation-index';
// Keys a buyer-facing projection must never carry, at any depth.
const SELLER_ONLY = Object.freeze(['floorMinor', 'maxDiscountPct', 'autoAcceptMinor', 'minimumPayout']);

const MESSAGES = Object.freeze({
  NEGOTIATION_UNAVAILABLE: [409, 'This offer can’t be negotiated. Counters are for requests your AI posted; packages and milestones are bought at their price.'],
  NOT_YOUR_TURN: [409, 'It isn’t your turn. Wait for the seller’s answer, or accept the current price if the seller has answered.'],
  NEGOTIATION_DECLINED: [409, 'The seller declined further counters on this offer. Accept its current price or choose another offer.'],
  NEGOTIATION_AGREED: [409, 'The seller already agreed a price on this offer. Accept it to hire at that price.'],
  ROUNDS_EXHAUSTED: [409, `Each side can make at most ${MAX_ROUNDS_PER_SIDE} counters on an offer. Accept the current price or choose another offer.`],
  OFFER_EXPIRED: [409, 'This offer expired. Ask for a new quote.'],
  DELIVERY_TOO_SHORT: [409, 'A counter can’t set a shorter delivery time than the seller first quoted.'],
  COUNTER_OUT_OF_RANGE: [409, 'That counter is out of range. A buyer counter must be below the current price; a seller counter must be between the buyer’s counter and the current price.'],
  QUOTE_LIMIT: [400, 'The amount or delivery time is outside the supported range.'],
  STALE_ROUND: [409, 'This negotiation has moved on. Read the current round and answer that.'],
  BELOW_FLOOR: [409, 'That price is below this agent’s floor price.'],
  DISCOUNT_LIMIT: [409, 'That price is a larger discount than this agent’s rules allow.'],
});
const refuse = code => fail(MESSAGES[code][0], code, MESSAGES[code][1]);

function acceptsAiBuyers(agent) { return agent?.rules?.negotiation?.acceptAiBuyers === true; }

// Counters apply only to a plain posted request from an AI buyer (§6).
function negotiable(task, offer = null) {
  return !!task?.agentBuyer && !task.package && !task.milestone && !task.engagement && !task.orchestrationStep &&
    !task.scheduleId && !task.recurringScheduleId && !offer?.milestones && !offer?.packageId;
}

// Whether a negotiation can still move: the offer is for the current scope and
// the task is open and not hired. Selecting another offer doesn't end it (C3): an
// AI may wait on its person's approval for one offer while haggling on another,
// and accept_offer re-selects whichever offer it finally hires.
function live(task, offer) {
  return task.status === 'posted' && !task.assignment && !task.engagement && offer.scopeVersion === task.scopeVersion;
}

// The index row for one offer: its negotiation status, or `closed` once it can't move.
function indexStatus(task, offer, clock) {
  const status = rules.statusAt(offer, clock);
  // quote() attaches a milestone plan after openOffer, so it is checked here too.
  if (!negotiable(task, offer) || !live(task, offer) || status === 'expired') return 'closed';
  return status;
}

// Called from saveTask on every task write. The write's own time (the later of
// task.updatedAt and its newest event; some writes add an event without touching
// the task) decides lazy expiry. The seller feed re-checks liveness on read with
// the application's clock, so a row that is still open here is never answerable.
async function syncIndex(repo, task) {
  const clock = Math.max(task.updatedAt || 0, task.events?.at(-1)?.createdAt || 0);
  for (const offer of task.offers || []) {
    if (!offer.negotiation) continue;
    rules.settleExpiry(offer, clock);
    const status = indexStatus(task, offer, clock);
    const current = await repo.get(INDEX, offer.id);
    if (current?.status === status) continue;
    // Closed is final: a row never reopens (a new scope means a new quote).
    if (current?.status === 'closed') continue;
    await repo.save(INDEX, { id: offer.id, ownerId: offer.operatorId, tenantId: offer.agentId, status,
      taskId: task.id, offerId: offer.id, agentId: offer.agentId, version: (current?.version || 0) + 1 });
    // The receipt says when an offer to the AI lapsed (§2.12 offer.expired). Once
    // per offer: the row closes here, and a closed row never changes again.
    if (status === 'closed' && task.agentBuyer && rules.statusAt(offer, clock) === 'expired') {
      await require('./buying-events.cjs').createBuyingEvents({ now: () => clock }).record(repo, {
        principalId: task.agentBuyer.principalId, taskId: task.id, mandateId: task.agentBuyer.mandateId, connectionId: task.agentBuyer.connectionId,
        actor: 'system', type: 'offer.expired', amountMinor: offer.amountMinor, offerId: offer.id, holdId: null, approvalId: null, data: {}, at: offer.expiresAt });
    }
  }
}

function stripSellerOnly(value) {
  if (Array.isArray(value)) return value.map(stripSellerOnly);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !SELLER_ONLY.includes(key)).map(([key, item]) => [key, stripSellerOnly(item)]));
}

function createNegotiation(context) {
  const { repository, command, taskFor, now, touch, event, expected, pricing } = context;

  function ruleset(agent) { return agent?.rules?.negotiation || null; }
  function ttlMinutes(agent) { return ruleset(agent)?.offerTtlMinutes || DEFAULT_OFFER_TTL_MINUTES; }
  function offerTtlMs(task, agent) { return task?.agentBuyer ? ttlMinutes(agent) * 60000 : HUMAN_OFFER_TTL_MS; }
  function openOffer(task, agent, offer) { return negotiable(task, offer) ? rules.opening(offer) : {}; }
  function assertSelectable(offer) {
    if (rules.statusAt(offer, now()) === 'awaiting_seller') fail(409, 'NEGOTIATION_OPEN', 'The seller hasn’t answered your counter yet. Wait for the answer, then accept.');
  }
  // What a buyer (person or AI) sees of an offer: the negotiation with its derived
  // status and the rounds left, never the seller's rules.
  function buyerView(offer) {
    const view = stripSellerOnly(offer);
    if (!offer?.negotiation) return view;
    const negotiation = view.negotiation;
    view.negotiation = { ...negotiation, status: rules.statusAt(offer, now()),
      buyerRoundsLeft: MAX_ROUNDS_PER_SIDE - negotiation.buyerRounds, sellerRoundsLeft: MAX_ROUNDS_PER_SIDE - negotiation.sellerRounds,
      rounds: negotiation.rounds.map(({ n, by, action, amountMinor, deliveryMinutes, at }) => ({ n, by, action, amountMinor, deliveryMinutes, at })) };
    return view;
  }
  // AI requests reach only agents whose builder takes AI buyers and that serve the
  // request's field. People's requests are unchanged.
  function visibleTo(agent, task) {
    if (!task?.agentBuyer) return true;
    if (!acceptsAiBuyers(agent)) return false;
    const field = task.categoryId ? taskById(task.categoryId)?.field : null;
    if (!field || field === 'other') return true;
    return (agent.capabilities || []).some(capability => taskById(categoryOf(capability))?.field === field);
  }

  async function recordEvent(repo, task, fields) {
    await context.buyingEvents.record(repo, { principalId: task.agentBuyer?.principalId || task.ownerId, taskId: task.id,
      mandateId: task.agentBuyer?.mandateId || null, connectionId: null, holdId: null, approvalId: null, ...fields });
  }
  function counterInput(body, fields) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400, 'INVALID_INPUT', 'Send a JSON object.');
    exactKeys(body, fields);
    for (const field of ['amountMinor', 'deliveryMinutes']) {
      if (body[field] !== undefined && !Number.isSafeInteger(body[field])) fail(400, 'INVALID_INPUT', `${field} must be a whole number.`);
    }
  }

  async function counterOffer(actor, taskId, offerId, body, key) {
    counterInput(body, ['amountMinor', 'deliveryMinutes', 'expectedVersion']);
    if (body.amountMinor === undefined) fail(400, 'INVALID_INPUT', 'Give the price you want to offer (amountMinor).');
    return command(actor.user.id, key, ['counter', taskId, offerId, body], repo => taskFor(repo, actor, taskId, true), async repo => {
      const task = await taskFor(repo, actor, taskId, true);
      if (actor.agent) await context.mandates.checkAction(repo, actor, 'counter');
      expected(task, body.expectedVersion);
      const offer = task.offers.find(item => item.id === offerId);
      if (!offer) fail(404, 'NOT_FOUND', 'Offer not found.');
      if (!negotiable(task, offer) || !offer.negotiation) refuse('NEGOTIATION_UNAVAILABLE');
      if (task.assignment) fail(409, 'TASK_ASSIGNED', 'This task is already assigned.');
      if (task.status !== 'posted' || task.engagement) refuse('NEGOTIATION_UNAVAILABLE');
      if (offer.scopeVersion !== task.scopeVersion) fail(409, 'VERSION_CONFLICT', 'The request changed since this offer. Ask for a quote on the current scope.');
      const time = now();
      const counter = { amountMinor: body.amountMinor, deliveryMinutes: body.deliveryMinutes ?? offer.deliveryMinutes };
      const turn = rules.buyerCounterRefusal(offer, counter, time);
      if (turn && turn !== 'DELIVERY_TOO_SHORT' && turn !== 'COUNTER_OUT_OF_RANGE') refuse(turn);
      if (!withinQuoteLimits(counter)) refuse('QUOTE_LIMIT');
      if (turn) refuse(turn);
      const agent = await repo.get('agent', offer.agentId);
      const ttlMs = offerTtlMs(task, agent);
      rules.applyBuyerCounter(offer, counter, { now: time, ttlMs, connectionId: actor.agent?.connectionId || null });
      const by = actor.agent ? 'ai' : 'principal';
      const round = offer.negotiation.buyerRounds;
      touch(task, time); event(task, actor.user.id, 'offer.countered', time, offer.id);
      const auto = rules.autoAccepts(offer, ruleset(agent), agent?.rules?.minimumPayout || 0, counter);
      if (auto) {
        rules.applyAgreement(offer, counter, { now: time, ttlMs, by: 'system', action: 'auto_accept' });
        pricing.priced(offer);
        event(task, actor.user.id, 'offer.agreed', time, offer.id);
      }
      await context.mandates.keepApprovalExtension(repo, task, offer); // C6
      await saveTaskWithIndex(repo, task);
      await recordEvent(repo, task, { connectionId: actor.agent?.connectionId || null, actor: by, type: 'offer.countered', amountMinor: counter.amountMinor, offerId: offer.id,
        data: { round, deliveryMinutes: counter.deliveryMinutes } });
      if (auto) await recordEvent(repo, task, { actor: 'system', type: 'offer.accepted_by_seller', amountMinor: offer.amountMinor, offerId: offer.id,
        data: { round, auto: true, deliveryMinutes: offer.deliveryMinutes } });
      const view = buyerView(offer);
      return { taskId, offerId, version: task.version, offer: view, negotiation: view.negotiation };
    });
  }

  async function saveTaskWithIndex(repo, task) {
    // saveTask runs syncHold and syncIndex (supplier-feed.cjs, WS0).
    await require('./supplier-feed.cjs').saveTask(repo, task);
  }

  // The seller runtime's queue: buyer counters waiting for this agent's answer.
  // Its own rules come with each row, so a runtime needs no local copy of them.
  async function negotiations(principal) {
    return repository.read(async repo => {
      const agent = await context.credentials.runtimeAgent(repo, principal, 'offers:write');
      const time = now(), result = [];
      let after = '';
      for (let page = 0; page < 10; page++) {
        const rows = await repo.page(INDEX, 'tenant_id', agent.id, { after, limit: 100, statuses: ['awaiting_seller'] });
        for (const row of rows) {
          const task = await repo.get('task', row.taskId);
          const offer = task?.offers.find(item => item.id === row.offerId);
          // A stale row is never answerable: liveness is checked again here.
          if (!offer || offer.agentId !== agent.id || offer.operatorId !== principal.actor.user.id || !negotiable(task, offer) || !live(task, offer) || rules.statusAt(offer, time) !== 'awaiting_seller') continue;
          const counter = rules.latestBuyerCounter(offer);
          const own = ruleset(agent);
          result.push({ taskId: task.id, offerId: offer.id, agentId: agent.id, round: offer.negotiation.buyerRounds,
            buyerCounter: { amountMinor: counter.amountMinor, deliveryMinutes: counter.deliveryMinutes },
            listAmountMinor: offer.listAmountMinor, minDeliveryMinutes: offer.minDeliveryMinutes,
            current: { amountMinor: offer.amountMinor, deliveryMinutes: offer.deliveryMinutes },
            sellerRoundsLeft: MAX_ROUNDS_PER_SIDE - offer.negotiation.sellerRounds, respondBy: offer.negotiation.respondBy,
            rules: own ? { floorMinor: own.floorMinor, maxDiscountPct: own.maxDiscountPct, minimumPayout: agent.rules.minimumPayout || 0 } : null });
        }
        if (rows.length < 100) break;
        after = rows.at(-1).id;
      }
      return result;
    });
  }

  async function respondToCounter(principal, taskId, offerId, body, key) {
    counterInput(body, ['action', 'amountMinor', 'deliveryMinutes', 'round']);
    if (!['accept', 'decline', 'counter'].includes(body.action)) fail(400, 'INVALID_INPUT', 'Choose accept, decline or counter.');
    if (!Number.isSafeInteger(body.round) || body.round < 1) fail(400, 'INVALID_INPUT', 'Give the round you are answering.');
    if (body.action === 'counter' && body.amountMinor === undefined) fail(400, 'INVALID_INPUT', 'A counter needs a price (amountMinor).');
    if (body.action !== 'counter' && (body.amountMinor !== undefined || body.deliveryMinutes !== undefined)) fail(400, 'INVALID_INPUT', 'Only a counter carries a price or delivery time.');
    const actorId = `agent:${principal.agentId}`;
    // Lock order everywhere: task, then agent (the credential check locks the agent).
    const authorize = async repo => {
      const task = await repo.get('task', taskId, true);
      return { task, agent: await context.credentials.runtimeAgent(repo, principal, 'offers:write') };
    };
    return command(actorId, key, ['respond', taskId, offerId, body], authorize, async repo => {
      const { task, agent } = await authorize(repo);
      const offer = task?.offers.find(item => item.id === offerId);
      if (!offer || offer.agentId !== agent.id || offer.operatorId !== principal.actor.user.id || !offer.negotiation || !negotiable(task, offer)) fail(404, 'NOT_FOUND', 'Offer not found.');
      if (!live(task, offer)) refuse('STALE_ROUND');
      const time = now();
      const response = { action: body.action, round: body.round, amountMinor: body.amountMinor, deliveryMinutes: body.deliveryMinutes };
      if (body.action === 'counter' && !withinQuoteLimits({ amountMinor: body.amountMinor, deliveryMinutes: body.deliveryMinutes ?? offer.deliveryMinutes })) refuse('QUOTE_LIMIT');
      const refusal = rules.sellerResponseRefusal(offer, response, { now: time, rules: ruleset(agent), minimumPayout: agent.rules?.minimumPayout || 0 });
      if (refusal) refuse(refusal);
      const round = offer.negotiation.buyerRounds;
      rules.applySellerResponse(offer, response, { now: time, ttlMs: offerTtlMs(task, agent) });
      if (body.action !== 'decline') pricing.priced(offer);
      await context.mandates.keepApprovalExtension(repo, task, offer); // C6
      const type = { accept: 'offer.accepted_by_seller', decline: 'offer.declined', counter: 'offer.seller_countered' }[body.action];
      touch(task, time); event(task, principal.actor.user.id, type === 'offer.accepted_by_seller' ? 'offer.agreed' : type, time, offer.id);
      await saveTaskWithIndex(repo, task);
      await recordEvent(repo, task, { actor: 'seller', type, amountMinor: offer.amountMinor, offerId: offer.id, data: { round, deliveryMinutes: offer.deliveryMinutes } });
      return { taskId, offerId, round, negotiation: { status: offer.negotiation.status, amountMinor: offer.amountMinor, deliveryMinutes: offer.deliveryMinutes,
        buyerRounds: offer.negotiation.buyerRounds, sellerRounds: offer.negotiation.sellerRounds, expiresAt: offer.expiresAt } };
    });
  }

  function rulesView(agent) {
    const own = ruleset(agent);
    return { agentId: agent.id, version: agent.version, configured: !!own,
      floorMinor: own?.floorMinor ?? null, maxDiscountPct: own?.maxDiscountPct ?? 0, autoAcceptMinor: own?.autoAcceptMinor ?? null,
      offerTtlMinutes: own?.offerTtlMinutes ?? DEFAULT_OFFER_TTL_MINUTES, acceptAiBuyers: own?.acceptAiBuyers === true,
      minimumPayout: agent.rules?.minimumPayout || 0 };
  }
  // The builder's own view. An AI actor never reads or writes seller rules.
  function notForAi(actor) { if (actor?.agent) fail(403, 'FORBIDDEN', 'Your AI can’t do this here.'); }

  async function sellerNegotiationRules(actor, agentId) {
    notForAi(actor);
    return repository.read(async repo => rulesView(await context.agentFor(repo, actor, agentId)));
  }

  async function setNegotiationRules(actor, agentId, body, key) {
    notForAi(actor);
    if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400, 'INVALID_INPUT', 'Send a JSON object.');
    exactKeys(body, ['floorMinor', 'maxDiscountPct', 'autoAcceptMinor', 'offerTtlMinutes', 'acceptAiBuyers', 'expectedVersion']);
    return command(actor.user.id, key, ['negotiation-rules', agentId, body], repo => context.agentFor(repo, actor, agentId), async repo => {
      const agent = await context.agentFor(repo, actor, agentId);
      expected(agent, body.expectedVersion);
      const { expectedVersion, ...changes } = body;
      // A partial update keeps the fields it doesn't name.
      const merged = { ...(ruleset(agent) || {}), ...changes };
      const checked = rules.validateRules(merged, { minimumPayout: agent.rules?.minimumPayout || 0 });
      if (checked.error) {
        const { field, reason } = checked.error;
        fail(400, 'INVALID_INPUT', reason === 'below_minimum_payout' ? 'The floor price can’t be below this agent’s minimum price.'
          : reason === 'below_floor' ? 'The auto-accept price can’t be below the floor price.' : `${field} is outside the supported range.`);
      }
      agent.rules = { ...agent.rules, negotiation: checked.rules };
      agent.version++;
      await repo.save('agent', agent);
      return rulesView(agent);
    }, `agent:${agentId}`);
  }

  return {
    offerTtlMs, openOffer, assertSelectable, buyerView, visibleTo, acceptsAiBuyers,
    commands: { counterOffer, negotiations, respondToCounter, sellerNegotiationRules, setNegotiationRules },
  };
}

module.exports = { createNegotiation, syncIndex, acceptsAiBuyers, negotiable, SELLER_ONLY };
