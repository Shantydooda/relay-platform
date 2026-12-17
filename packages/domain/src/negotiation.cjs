'use strict';

// Negotiation on Commission it requests: bounded, structured counters on price
// and delivery time (docs/specs/Agents-Hiring-Agents-v1-Build-Contract.md §2.10, §6).
// Pure rules only: no storage, no clock of its own, no messages. Amount and
// delivery ranges (quote-limits.cjs) are checked by the application first. The application
// (services/application/src/negotiation.cjs) loads and saves, prices each round
// and turns the refusal codes returned here into HTTP errors.
//
// State lives on the offer:
//   offer.listAmountMinor     the opening quote, fixed
//   offer.minDeliveryMinutes  the opening quote's delivery, never lowered
//   offer.amountMinor         the seller's current price (a buyer counter never changes it)
//   offer.negotiation = { status, buyerRounds, sellerRounds, rounds: [...], respondBy }
//
//   open ──buyer counter──▶ awaiting_seller ──seller accept / auto-accept──▶ agreed
//                            │ seller counter ──▶ awaiting_buyer ──buyer counter──▶ awaiting_seller
//                            │ seller decline ──▶ declined (the buyer may still accept the current price)
//   any non-terminal ──expiresAt passes──▶ expired (derived on read, persisted on the next write)

const MAX_ROUNDS_PER_SIDE = 3;
const DEFAULT_OFFER_TTL_MINUTES = 10;
const HUMAN_OFFER_TTL_MS = 86400000;
const MAX_DISCOUNT_PCT = 90;
const MAX_TTL_MINUTES = 1440;
const STATUSES = Object.freeze(['open', 'awaiting_seller', 'awaiting_buyer', 'agreed', 'declined', 'expired']);
// States in which the offer can still be hired at its current price, or answered.
const TERMINAL = Object.freeze(['agreed', 'declined', 'expired']);

const integer = value => Number.isSafeInteger(value);
const MAX_AMOUNT_MINOR = 10_000_000; // the quote range's upper bound (services/application/src/quote-limits.cjs)

// A builder's rules for one agent (agent.rules.negotiation). Returns the
// normalized rules, or { error: { code, field } } for the application to report.
function validateRules(body, { minimumPayout = 0 } = {}) {
  const rules = {
    floorMinor: body.floorMinor,
    maxDiscountPct: body.maxDiscountPct === undefined ? 0 : body.maxDiscountPct,
    autoAcceptMinor: body.autoAcceptMinor === undefined ? null : body.autoAcceptMinor,
    offerTtlMinutes: body.offerTtlMinutes === undefined ? DEFAULT_OFFER_TTL_MINUTES : body.offerTtlMinutes,
    acceptAiBuyers: body.acceptAiBuyers === undefined ? false : body.acceptAiBuyers,
  };
  const refuse = (field, reason) => ({ error: { code: 'INVALID_INPUT', field, reason } });
  if (!integer(rules.floorMinor) || rules.floorMinor < 1 || rules.floorMinor > MAX_AMOUNT_MINOR) return refuse('floorMinor', 'range');
  if (rules.floorMinor < (minimumPayout || 0)) return refuse('floorMinor', 'below_minimum_payout');
  if (!integer(rules.maxDiscountPct) || rules.maxDiscountPct < 0 || rules.maxDiscountPct > MAX_DISCOUNT_PCT) return refuse('maxDiscountPct', 'range');
  if (rules.autoAcceptMinor !== null) {
    if (!integer(rules.autoAcceptMinor) || rules.autoAcceptMinor < 1 || rules.autoAcceptMinor > MAX_AMOUNT_MINOR) return refuse('autoAcceptMinor', 'range');
    if (rules.autoAcceptMinor < rules.floorMinor) return refuse('autoAcceptMinor', 'below_floor');
  }
  if (!integer(rules.offerTtlMinutes) || rules.offerTtlMinutes < 1 || rules.offerTtlMinutes > MAX_TTL_MINUTES) return refuse('offerTtlMinutes', 'range');
  if (typeof rules.acceptAiBuyers !== 'boolean') return refuse('acceptAiBuyers', 'type');
  return { rules };
}

// The lowest price the seller's rules allow for this offer: the floor, the
// agent's minimum payout and the largest discount off the opening quote.
function minimumAllowed(rules, listAmountMinor, minimumPayout = 0) {
  const pct = rules?.maxDiscountPct || 0;
  return Math.max(rules?.floorMinor || 0, minimumPayout || 0, Math.ceil(listAmountMinor * (1 - pct / 100)));
}

// Server-side floor check for every seller response, whatever the seller's code sent.
function floorRefusal(rules, listAmountMinor, minimumPayout, amountMinor) {
  if (amountMinor < Math.max(rules?.floorMinor || 0, minimumPayout || 0)) return 'BELOW_FLOOR';
  if (amountMinor < Math.ceil(listAmountMinor * (1 - (rules?.maxDiscountPct || 0) / 100))) return 'DISCOUNT_LIMIT';
  return null;
}

function opening(offer) {
  return {
    listAmountMinor: offer.amountMinor,
    minDeliveryMinutes: offer.deliveryMinutes,
    negotiation: { status: 'open', buyerRounds: 0, sellerRounds: 0, rounds: [], respondBy: null },
  };
}

// The status as of `now`: a live negotiation whose offer has expired reads as expired.
function statusAt(offer, now) {
  const status = offer?.negotiation?.status;
  if (!status) return null;
  if (!TERMINAL.includes(status) && offer.expiresAt <= now) return 'expired';
  return status;
}

function latestBuyerCounter(offer) {
  return [...(offer.negotiation?.rounds || [])].reverse().find(round => round.by === 'buyer' && round.action === 'counter') || null;
}

function record(offer, round) {
  const negotiation = offer.negotiation;
  negotiation.rounds.push({ n: negotiation.rounds.length + 1, connectionId: null, ...round });
}

// The buyer counters. Returns a refusal code or null; on null the offer is
// updated in place (the caller reprices and saves).
function buyerCounterRefusal(offer, counter, now) {
  const status = statusAt(offer, now);
  if (!status) return 'NEGOTIATION_UNAVAILABLE';
  if (status === 'expired') return 'OFFER_EXPIRED';
  // Terminal for counters: the buyer may still accept the current price (§6).
  if (status === 'declined') return 'NEGOTIATION_DECLINED';
  if (status === 'agreed') return 'NEGOTIATION_AGREED';
  if (!['open', 'awaiting_buyer'].includes(status)) return 'NOT_YOUR_TURN';
  if (offer.negotiation.buyerRounds >= MAX_ROUNDS_PER_SIDE) return 'ROUNDS_EXHAUSTED';
  const deliveryMinutes = counter.deliveryMinutes ?? offer.deliveryMinutes;
  if (deliveryMinutes < offer.minDeliveryMinutes) return 'DELIVERY_TOO_SHORT';
  if (counter.amountMinor >= offer.amountMinor) return 'COUNTER_OUT_OF_RANGE';
  return null;
}
function applyBuyerCounter(offer, counter, { now, ttlMs, connectionId = null }) {
  const deliveryMinutes = counter.deliveryMinutes ?? offer.deliveryMinutes;
  const negotiation = offer.negotiation;
  negotiation.buyerRounds++;
  record(offer, { by: 'buyer', action: 'counter', amountMinor: counter.amountMinor, deliveryMinutes, at: now, connectionId });
  negotiation.status = 'awaiting_seller';
  negotiation.respondBy = now + ttlMs;
  offer.expiresAt = now + ttlMs;
  return { amountMinor: counter.amountMinor, deliveryMinutes };
}

// D9: the server accepts a buyer counter at or above the seller's auto-accept
// price, if it clears the floor and discount and doesn't shorten delivery.
function autoAccepts(offer, rules, minimumPayout, counter) {
  if (rules?.autoAcceptMinor === null || rules?.autoAcceptMinor === undefined) return false;
  if (counter.amountMinor < rules.autoAcceptMinor) return false;
  if (floorRefusal(rules, offer.listAmountMinor, minimumPayout, counter.amountMinor)) return false;
  return counter.deliveryMinutes >= offer.deliveryMinutes;
}
function applyAgreement(offer, counter, { now, ttlMs, by, action }) {
  record(offer, { by, action, amountMinor: counter.amountMinor, deliveryMinutes: counter.deliveryMinutes, at: now });
  offer.amountMinor = counter.amountMinor;
  offer.deliveryMinutes = counter.deliveryMinutes;
  offer.negotiation.status = 'agreed';
  offer.negotiation.respondBy = null;
  offer.expiresAt = now + ttlMs;
}

// The seller answers the latest buyer counter. `round` is the number of buyer
// counters so far; an answer to an older round is stale.
function sellerResponseRefusal(offer, response, { now, rules, minimumPayout }) {
  const status = statusAt(offer, now);
  if (!status) return 'NEGOTIATION_UNAVAILABLE';
  if (status === 'expired') return 'OFFER_EXPIRED';
  if (status !== 'awaiting_seller' || response.round !== offer.negotiation.buyerRounds) return 'STALE_ROUND';
  const counter = latestBuyerCounter(offer);
  if (response.action === 'decline') return null;
  if (response.action === 'accept') return floorRefusal(rules, offer.listAmountMinor, minimumPayout, counter.amountMinor);
  // counter
  if (offer.negotiation.sellerRounds >= MAX_ROUNDS_PER_SIDE) return 'ROUNDS_EXHAUSTED';
  const deliveryMinutes = response.deliveryMinutes ?? offer.deliveryMinutes;
  if (deliveryMinutes < offer.minDeliveryMinutes) return 'DELIVERY_TOO_SHORT';
  if (response.amountMinor > offer.amountMinor || response.amountMinor < counter.amountMinor) return 'COUNTER_OUT_OF_RANGE';
  return floorRefusal(rules, offer.listAmountMinor, minimumPayout, response.amountMinor);
}
function applySellerResponse(offer, response, { now, ttlMs }) {
  const counter = latestBuyerCounter(offer);
  if (response.action === 'accept') {
    applyAgreement(offer, counter, { now, ttlMs, by: 'seller', action: 'accept' });
    return;
  }
  if (response.action === 'decline') {
    record(offer, { by: 'seller', action: 'decline', amountMinor: offer.amountMinor, deliveryMinutes: offer.deliveryMinutes, at: now });
    offer.negotiation.status = 'declined';
  } else {
    const deliveryMinutes = response.deliveryMinutes ?? offer.deliveryMinutes;
    offer.negotiation.sellerRounds++;
    record(offer, { by: 'seller', action: 'counter', amountMinor: response.amountMinor, deliveryMinutes, at: now });
    offer.amountMinor = response.amountMinor;
    offer.deliveryMinutes = deliveryMinutes;
    offer.negotiation.status = 'awaiting_buyer';
  }
  offer.negotiation.respondBy = null;
  // The buyer gets a fresh window to accept or answer.
  offer.expiresAt = now + ttlMs;
}

// Persists a derived expiry on the next write.
function settleExpiry(offer, now) {
  if (!offer?.negotiation || statusAt(offer, now) !== 'expired' || offer.negotiation.status === 'expired') return false;
  record(offer, { by: 'system', action: 'expire', amountMinor: offer.amountMinor, deliveryMinutes: offer.deliveryMinutes, at: offer.expiresAt });
  offer.negotiation.status = 'expired';
  offer.negotiation.respondBy = null;
  return true;
}

module.exports = {
  MAX_ROUNDS_PER_SIDE, DEFAULT_OFFER_TTL_MINUTES, HUMAN_OFFER_TTL_MS, MAX_DISCOUNT_PCT, MAX_TTL_MINUTES, STATUSES, TERMINAL,
  validateRules, minimumAllowed, floorRefusal, opening, statusAt, latestBuyerCounter,
  buyerCounterRefusal, applyBuyerCounter, autoAccepts, applyAgreement, sellerResponseRefusal, applySellerResponse, settleExpiry,
};
