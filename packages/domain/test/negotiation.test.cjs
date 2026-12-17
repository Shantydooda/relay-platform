'use strict';
// Pure negotiation rules (build contract §6). The application tests cover the same
// rules through the commands on both storage adapters; these pin the edge cases.
const test = require('node:test');
const assert = require('node:assert/strict');
const n = require('../src/negotiation.cjs');

const NOW = 1_000_000;
const TTL = 600000;
function offer(extra = {}) {
  const base = { id: 'o1', amountMinor: 3000, deliveryMinutes: 15, expiresAt: NOW + TTL };
  return { ...base, ...n.opening(base), ...extra };
}
const RULES = { floorMinor: 2200, maxDiscountPct: 30, autoAcceptMinor: null, offerTtlMinutes: 10, acceptAiBuyers: true };

test('validateRules normalizes defaults and refuses out-of-range rules', () => {
  assert.deepEqual(n.validateRules({ floorMinor: 2200 }, { minimumPayout: 1000 }).rules,
    { floorMinor: 2200, maxDiscountPct: 0, autoAcceptMinor: null, offerTtlMinutes: 10, acceptAiBuyers: false });
  const refusals = [
    [{}, 'floorMinor'], [{ floorMinor: 0 }, 'floorMinor'], [{ floorMinor: 10_000_001 }, 'floorMinor'], [{ floorMinor: 1.5 }, 'floorMinor'],
    [{ floorMinor: 900 }, 'floorMinor'], [{ floorMinor: 2200, maxDiscountPct: -1 }, 'maxDiscountPct'], [{ floorMinor: 2200, maxDiscountPct: 91 }, 'maxDiscountPct'],
    [{ floorMinor: 2200, autoAcceptMinor: 2199 }, 'autoAcceptMinor'], [{ floorMinor: 2200, offerTtlMinutes: 0 }, 'offerTtlMinutes'],
    [{ floorMinor: 2200, offerTtlMinutes: 1441 }, 'offerTtlMinutes'], [{ floorMinor: 2200, acceptAiBuyers: 1 }, 'acceptAiBuyers'],
  ];
  for (const [body, field] of refusals) assert.equal(n.validateRules(body, { minimumPayout: 1000 }).error?.field, field, JSON.stringify(body));
  assert.equal(n.validateRules({ floorMinor: 1000, autoAcceptMinor: 1000, maxDiscountPct: 90, offerTtlMinutes: 1440, acceptAiBuyers: true }, { minimumPayout: 1000 }).error, undefined);
});

test('the lowest allowed price is the floor, the minimum payout or the largest discount, whichever is highest', () => {
  assert.equal(n.minimumAllowed(RULES, 3000, 1000), 2200);
  assert.equal(n.minimumAllowed({ floorMinor: 1000, maxDiscountPct: 10 }, 3000, 0), 2700);
  assert.equal(n.minimumAllowed({ floorMinor: 1000, maxDiscountPct: 15 }, 3333, 0), 2834, 'rounded up, never down');
  assert.equal(n.minimumAllowed({ floorMinor: 100, maxDiscountPct: 90 }, 3000, 1500), 1500);
  assert.equal(n.floorRefusal(RULES, 3000, 0, 2199), 'BELOW_FLOOR');
  assert.equal(n.floorRefusal({ floorMinor: 1000, maxDiscountPct: 10 }, 3000, 0, 2699), 'DISCOUNT_LIMIT');
  assert.equal(n.floorRefusal({ floorMinor: 1000, maxDiscountPct: 10 }, 3000, 1200, 1100), 'BELOW_FLOOR', 'the minimum payout is a floor too');
  assert.equal(n.floorRefusal(RULES, 3000, 0, 2200), null);
});

test('turns, ranges and delivery for buyer counters', () => {
  const o = offer();
  assert.equal(n.buyerCounterRefusal(o, { amountMinor: 3000, deliveryMinutes: 15 }, NOW), 'COUNTER_OUT_OF_RANGE');
  assert.equal(n.buyerCounterRefusal(o, { amountMinor: 2000, deliveryMinutes: 14 }, NOW), 'DELIVERY_TOO_SHORT');
  assert.equal(n.buyerCounterRefusal(o, { amountMinor: 2000, deliveryMinutes: 15 }, NOW + TTL), 'OFFER_EXPIRED');
  assert.equal(n.buyerCounterRefusal({ id: 'x', amountMinor: 3000 }, { amountMinor: 2000 }, NOW), 'NEGOTIATION_UNAVAILABLE');
  assert.equal(n.buyerCounterRefusal(o, { amountMinor: 2000, deliveryMinutes: 15 }, NOW), null);
  n.applyBuyerCounter(o, { amountMinor: 2000, deliveryMinutes: 20 }, { now: NOW, ttlMs: TTL, connectionId: 'c1' });
  assert.deepEqual([o.negotiation.status, o.negotiation.buyerRounds, o.negotiation.respondBy, o.expiresAt, o.amountMinor], ['awaiting_seller', 1, NOW + TTL, NOW + TTL, 3000]);
  assert.deepEqual(o.negotiation.rounds[0], { n: 1, by: 'buyer', action: 'counter', amountMinor: 2000, deliveryMinutes: 20, at: NOW, connectionId: 'c1' });
  assert.equal(n.buyerCounterRefusal(o, { amountMinor: 1900, deliveryMinutes: 20 }, NOW), 'NOT_YOUR_TURN');
  assert.equal(n.latestBuyerCounter(o).amountMinor, 2000);
  // After a decline or an agreement, a counter is refused with what to do instead (not "wait your turn").
  assert.equal(n.buyerCounterRefusal({ ...o, negotiation: { ...o.negotiation, status: 'declined' } }, { amountMinor: 1900, deliveryMinutes: 20 }, NOW), 'NEGOTIATION_DECLINED');
  assert.equal(n.buyerCounterRefusal({ ...o, negotiation: { ...o.negotiation, status: 'agreed' } }, { amountMinor: 1900, deliveryMinutes: 20 }, NOW), 'NEGOTIATION_AGREED');
});

test('seller answers: stale rounds, floors, the range between the counter and the current price, and the round cap', () => {
  const o = offer();
  n.applyBuyerCounter(o, { amountMinor: 2000, deliveryMinutes: 15 }, { now: NOW, ttlMs: TTL });
  const check = response => n.sellerResponseRefusal(o, response, { now: NOW, rules: RULES, minimumPayout: 1000 });
  assert.equal(check({ action: 'accept', round: 2 }), 'STALE_ROUND');
  assert.equal(check({ action: 'accept', round: 1 }), 'BELOW_FLOOR');
  assert.equal(check({ action: 'counter', amountMinor: 3100, round: 1 }), 'COUNTER_OUT_OF_RANGE');
  assert.equal(check({ action: 'counter', amountMinor: 1900, round: 1 }), 'COUNTER_OUT_OF_RANGE');
  assert.equal(check({ action: 'counter', amountMinor: 2500, deliveryMinutes: 10, round: 1 }), 'DELIVERY_TOO_SHORT');
  assert.equal(check({ action: 'decline', round: 1 }), null);
  assert.equal(check({ action: 'counter', amountMinor: 2200, round: 1 }), null);
  // Three seller counters used: a fourth is refused even if the buyer could counter again.
  const capped = offer({ negotiation: { status: 'awaiting_seller', buyerRounds: 3, sellerRounds: 3, respondBy: NOW + TTL,
    rounds: [{ n: 1, by: 'buyer', action: 'counter', amountMinor: 2000, deliveryMinutes: 15 }] } });
  assert.equal(n.sellerResponseRefusal(capped, { action: 'counter', amountMinor: 2500, round: 3 }, { now: NOW, rules: RULES }), 'ROUNDS_EXHAUSTED');
  assert.equal(n.sellerResponseRefusal(capped, { action: 'decline', round: 3 }, { now: NOW, rules: RULES }), null, 'a decline is always possible');
  const capped2 = offer({ negotiation: { ...capped.negotiation, status: 'awaiting_buyer' } });
  assert.equal(n.buyerCounterRefusal(capped2, { amountMinor: 1000 }, NOW), 'ROUNDS_EXHAUSTED');

  n.applySellerResponse(o, { action: 'counter', amountMinor: 2200, round: 1 }, { now: NOW + 1, ttlMs: TTL });
  assert.deepEqual([o.negotiation.status, o.negotiation.sellerRounds, o.amountMinor, o.expiresAt, o.negotiation.respondBy], ['awaiting_buyer', 1, 2200, NOW + 1 + TTL, null]);
  n.applyBuyerCounter(o, { amountMinor: 2100, deliveryMinutes: 15 }, { now: NOW + 2, ttlMs: TTL });
  n.applySellerResponse(o, { action: 'decline', round: 2 }, { now: NOW + 3, ttlMs: TTL });
  assert.deepEqual([o.negotiation.status, o.amountMinor], ['declined', 2200], 'the buyer may still accept the last seller price');
});

test('auto-accept needs the price, the floor and at least the current delivery', () => {
  const rules = { ...RULES, autoAcceptMinor: 2500 };
  const o = offer();
  assert.equal(n.autoAccepts(o, rules, 1000, { amountMinor: 2500, deliveryMinutes: 15 }), true);
  assert.equal(n.autoAccepts(o, rules, 1000, { amountMinor: 2499, deliveryMinutes: 15 }), false);
  assert.equal(n.autoAccepts(o, rules, 1000, { amountMinor: 2600, deliveryMinutes: 14 }), false);
  assert.equal(n.autoAccepts(o, RULES, 1000, { amountMinor: 2900, deliveryMinutes: 15 }), false, 'no auto-accept price, no auto-accept');
  assert.equal(n.autoAccepts(o, { ...rules, floorMinor: 2600 }, 1000, { amountMinor: 2550, deliveryMinutes: 15 }), false, 'never below the floor');
});

test('expiry is derived on read and persisted once on the next write', () => {
  const o = offer();
  assert.equal(n.statusAt(o, NOW), 'open');
  assert.equal(n.statusAt(o, NOW + TTL), 'expired');
  assert.equal(n.settleExpiry(o, NOW), false);
  assert.equal(n.settleExpiry(o, NOW + TTL), true);
  assert.equal(n.settleExpiry(o, NOW + TTL + 5), false, 'only once');
  assert.deepEqual(o.negotiation.rounds.at(-1), { n: 1, connectionId: null, by: 'system', action: 'expire', amountMinor: 3000, deliveryMinutes: 15, at: NOW + TTL });
  const agreed = offer({ negotiation: { ...offer().negotiation, status: 'agreed' } });
  assert.equal(n.statusAt(agreed, NOW + 10 * TTL), 'agreed', 'terminal states stay as they are');
});
