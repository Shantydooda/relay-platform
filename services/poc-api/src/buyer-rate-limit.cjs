'use strict';

// Per-connection rate limits for AI buyers (build contract §4.1, spec P0-10).
// A token bucket per connection and class, in memory and per process only (§12:
// no persistent or distributed limiting in v1). Every operation is limited:
// search, writes, and (AHA-SEC-3) every other read. Per client address, token
// requests and failed bearer authentications are limited too, and each
// connection may have only a few calls in flight at once.

const LIMITS = Object.freeze({
  search: 30,   // search_agents, per minute
  request: 10,  // request_quotes
  counter: 20,  // counter_offer
  write: 30,    // every other write
  read: 120,    // get_job, list_offers, get_delivery, get_agent, get_mandate
  token: 30,    // POST /oauth/token, per client address
  auth_failure: 30, // 401s on /mcp and /v1/buyer, per client address
});
const MAX_IN_FLIGHT = 4;
const WINDOW_MS = 60000;
const IDLE_MS = 10 * 60000;

function createBuyerRateLimit({ now = Date.now, limits = LIMITS } = {}) {
  const buckets = new Map();
  let sweptAt = 0;
  function sweep(time) {
    if (time - sweptAt < WINDOW_MS) return;
    sweptAt = time;
    for (const [key, bucket] of buckets) if (time - bucket.updatedAt > IDLE_MS) buckets.delete(key);
  }
  // → { allowed: true } or { allowed: false, retryAfterSeconds }.
  function take(connectionId, kind) {
    const capacity = limits[kind];
    if (!capacity) throw new TypeError(`Unknown rate-limit class: ${kind}`);
    const time = now();
    sweep(time);
    const key = `${connectionId}:${kind}`;
    const bucket = buckets.get(key) || { tokens: capacity, updatedAt: time };
    const refill = ((time - bucket.updatedAt) / WINDOW_MS) * capacity;
    bucket.tokens = Math.min(capacity, bucket.tokens + refill);
    bucket.updatedAt = time;
    buckets.set(key, bucket);
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return { allowed: true };
    }
    return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(((1 - bucket.tokens) / capacity) * WINDOW_MS / 1000)) };
  }
  // Whether `take` would allow a call now, without using a token.
  function peek(connectionId, kind) {
    const capacity = limits[kind];
    if (!capacity) throw new TypeError(`Unknown rate-limit class: ${kind}`);
    const bucket = buckets.get(`${connectionId}:${kind}`);
    if (!bucket) return { allowed: true };
    const tokens = Math.min(capacity, bucket.tokens + ((now() - bucket.updatedAt) / WINDOW_MS) * capacity);
    return tokens >= 1 ? { allowed: true } : { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(((1 - tokens) / capacity) * WINDOW_MS / 1000)) };
  }
  return { take, peek, size: () => buckets.size };
}

// At most `cap` calls in flight per key; `enter` returns a release function, or null when full.
function createInFlight(cap = MAX_IN_FLIGHT) {
  const counts = new Map();
  function enter(key) {
    const count = counts.get(key) || 0;
    if (count >= cap) return null;
    counts.set(key, count + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (counts.get(key) || 1) - 1;
      if (left <= 0) counts.delete(key); else counts.set(key, left);
    };
  }
  return { enter, size: () => counts.size };
}

// One per-address limiter per store, shared by /oauth/token, /mcp and /v1/buyer.
const addressLimiters = new WeakMap();
function addressLimiterFor(store, options) {
  if (!addressLimiters.has(store)) addressLimiters.set(store, createBuyerRateLimit(options));
  return addressLimiters.get(store);
}

module.exports = { createBuyerRateLimit, createInFlight, addressLimiterFor, LIMITS, MAX_IN_FLIGHT };
