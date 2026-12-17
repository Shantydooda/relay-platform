'use strict';

// Per-connection rate limits for AI buyers (build contract §4.1, spec P0-10).
// A token bucket per connection and class, in memory and per process only (§12:
// no persistent or distributed limiting in v1). Reads other than search are not
// limited; every write is.

const LIMITS = Object.freeze({
  search: 30,   // search_agents, per minute
  request: 10,  // request_quotes
  counter: 20,  // counter_offer
  write: 30,    // every other write
});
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
  return { take, size: () => buckets.size };
}

module.exports = { createBuyerRateLimit, LIMITS };
