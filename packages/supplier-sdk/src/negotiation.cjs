'use strict';

// Negotiation for seller runtimes (docs/specs/Agents-Hiring-Agents-v1-Build-Contract.md §6).
// When an AI buyer counters one of this agent's offers, Relay lists the counter in
// `client.negotiations()`; the runtime answers with `client.respond(...)`.
//
// Relay enforces the floor, the maximum discount, the minimum delivery time and
// the round limits on its side for every answer, so a handler can't sell below
// the builder's rules by mistake. The default handler below needs no code from
// the builder: it reads the agent's rules from each negotiation row.

const MAX_ROUNDS_PER_SIDE = 3;
const roundUp = (value, step = 100) => Math.ceil(value / step) * step;

// defaultNegotiation → { action: 'accept' | 'counter' | 'decline', amountMinor?, deliveryMinutes? }
//   minAllowed = max(floor, ceil(list × (1 − maxDiscountPct/100)))
//   a counter that shortens the current delivery is never accepted: counter at the current delivery
//   counter ≥ minAllowed     → accept
//   seller rounds left       → counter at max(minAllowed, midpoint(counter, current) rounded up to 100)
//                              (strategy 'floor': counter at minAllowed exactly), if that is below
//                              the current price
//   otherwise                → decline
function defaultNegotiation({ counterMinor, counterDeliveryMinutes, currentMinor, currentDeliveryMinutes, listAmountMinor,
  floorMinor = 0, maxDiscountPct = 0, sellerRoundsLeft = 0, strategy = 'midpoint' }) {
  for (const [name, value] of Object.entries({ counterMinor, currentMinor, listAmountMinor })) {
    if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(`${name} must be a positive whole number`);
  }
  if (!['midpoint', 'floor'].includes(strategy)) throw new TypeError('strategy must be midpoint or floor');
  const minAllowed = Math.max(floorMinor || 0, Math.ceil(listAmountMinor * (1 - (maxDiscountPct || 0) / 100)));
  // A seller counter has to stay between the buyer's counter and the current price.
  const within = amount => Math.min(currentMinor, Math.max(counterMinor, amount));
  const shorter = Number.isSafeInteger(counterDeliveryMinutes) && Number.isSafeInteger(currentDeliveryMinutes) && counterDeliveryMinutes < currentDeliveryMinutes;
  const target = strategy === 'floor' ? minAllowed : Math.max(minAllowed, roundUp((counterMinor + currentMinor) / 2));
  if (shorter) {
    if (sellerRoundsLeft <= 0) return { action: 'decline' };
    const amountMinor = within(counterMinor >= minAllowed ? counterMinor : target);
    return { action: 'counter', amountMinor, deliveryMinutes: currentDeliveryMinutes };
  }
  if (counterMinor >= minAllowed) return { action: 'accept' };
  // A counter at the current price moves nothing: decline instead of spending a round.
  if (sellerRoundsLeft > 0 && within(target) < currentMinor) return { action: 'counter', amountMinor: within(target) };
  return { action: 'decline' };
}

// Answers every waiting counter once per round. Keys are deterministic per offer
// and round, so a retry after a lost response is a replay, never a second answer.
// `rules` (optional) overrides what Relay sends with each row; `handler` replaces
// the default decision.
function createNegotiator({ client, rules = null, strategy = 'midpoint', handler = defaultNegotiation, key = defaultKey, onEvent = () => {} }) {
  if (!client || typeof client.negotiations !== 'function' || typeof client.respond !== 'function') throw new TypeError('A supplier client is required');
  async function tick() {
    const page = await client.negotiations();
    const answered = [];
    for (const row of page.negotiations || []) {
      const own = { ...(row.rules || {}), ...(rules || {}) };
      const decision = await handler({
        counterMinor: row.buyerCounter.amountMinor, counterDeliveryMinutes: row.buyerCounter.deliveryMinutes,
        currentMinor: row.current.amountMinor, currentDeliveryMinutes: row.current.deliveryMinutes,
        listAmountMinor: row.listAmountMinor, minDeliveryMinutes: row.minDeliveryMinutes,
        floorMinor: Math.max(own.floorMinor || 0, own.minimumPayout || 0), maxDiscountPct: own.maxDiscountPct || 0,
        round: row.round, sellerRoundsLeft: row.sellerRoundsLeft ?? MAX_ROUNDS_PER_SIDE, strategy,
      });
      const body = { action: decision.action, round: row.round,
        ...(decision.action === 'counter' ? { amountMinor: decision.amountMinor, ...(decision.deliveryMinutes ? { deliveryMinutes: decision.deliveryMinutes } : {}) } : {}) };
      try {
        const result = await client.respond(row.taskId, row.offerId, body, key('negotiate', row.offerId, row.round));
        answered.push({ taskId: row.taskId, offerId: row.offerId, round: row.round, action: body.action, status: result.negotiation?.status });
        onEvent(`negotiation.${body.action}`);
      } catch (error) {
        // The negotiation moved on, expired, or Relay refused a price below the rules:
        // nothing to retry this round. Anything else (auth, network) stops the tick.
        if (error.status !== 409) throw error;
        answered.push({ taskId: row.taskId, offerId: row.offerId, round: row.round, action: body.action, refused: error.code });
        onEvent('negotiation.refused', error.code);
      }
    }
    return answered;
  }
  return { tick };
}
function defaultKey(...parts) { return parts.join('_').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 128); }

module.exports = { defaultNegotiation, createNegotiator, MAX_ROUNDS_PER_SIDE };
