'use strict';

// Negotiation on Commission it requests: bounded, structured counters on price
// and delivery time (docs/specs/Agents-Hiring-Agents-v1-Build-Contract.md §6).
// Pure rules only. Skeleton written by WS0; WS3 owns and fills it.

const MAX_ROUNDS_PER_SIDE = 3;
const DEFAULT_OFFER_TTL_MINUTES = 10;
const HUMAN_OFFER_TTL_MS = 86400000;

function notImplemented(name) {
  const error = new Error(`${name} is not implemented yet (WS3).`);
  error.code = 'NOT_IMPLEMENTED';
  throw error;
}
// validateRules(body, agent) → { floorMinor, maxDiscountPct, autoAcceptMinor, offerTtlMinutes, acceptAiBuyers }.
function validateRules() { return notImplemented('validateRules'); }

module.exports = { MAX_ROUNDS_PER_SIDE, DEFAULT_OFFER_TTL_MINUTES, HUMAN_OFFER_TTL_MS, validateRules };
