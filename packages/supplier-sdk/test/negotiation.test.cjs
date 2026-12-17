'use strict';
// The SDK's default negotiation handler (build contract §6) and the negotiator
// loop that answers each waiting counter once per round.
const test = require('node:test');
const assert = require('node:assert/strict');
const { defaultNegotiation, createNegotiator, createSupplierClient, SupplierError } = require('../src/index.cjs');

const base = { listAmountMinor: 3000, currentMinor: 3000, currentDeliveryMinutes: 15, counterDeliveryMinutes: 15, floorMinor: 2200, maxDiscountPct: 30, sellerRoundsLeft: 3 };

test('default handler: accept at or above the allowed minimum, counter at the midpoint or floor, decline when out of moves', () => {
  const cases = [
    ['accept at the floor', { counterMinor: 2200 }, { action: 'accept' }],
    ['accept above the floor', { counterMinor: 2900 }, { action: 'accept' }],
    ['spec demo: $30 list, $22 floor, $20 counter → midpoint $25', { counterMinor: 2000 }, { action: 'counter', amountMinor: 2500 }],
    ['strategy floor → exactly the floor ($22)', { counterMinor: 2000, strategy: 'floor' }, { action: 'counter', amountMinor: 2200 }],
    ['midpoint rounded up to 100', { counterMinor: 2050 }, { action: 'counter', amountMinor: 2600 }],
    ['a midpoint never goes below the floor', { counterMinor: 1000, currentMinor: 2400 }, { action: 'counter', amountMinor: 2200 }],
    ['the discount limit is a floor too', { counterMinor: 2000, floorMinor: 1000, maxDiscountPct: 10, strategy: 'floor' }, { action: 'counter', amountMinor: 2700 }],
    ['no rounds left → decline', { counterMinor: 2000, sellerRoundsLeft: 0 }, { action: 'decline' }],
    ['already at the floor → decline rather than repeat the price', { counterMinor: 1000, currentMinor: 2200, strategy: 'floor' }, { action: 'decline' }],
    ['list equals floor (no discount) → decline', { counterMinor: 1500, listAmountMinor: 1800, currentMinor: 1800, floorMinor: 1800, maxDiscountPct: 0 }, { action: 'decline' }],
    ['shorter delivery is never accepted: counter at the current delivery', { counterMinor: 2900, counterDeliveryMinutes: 10, currentDeliveryMinutes: 15 }, { action: 'counter', amountMinor: 2900, deliveryMinutes: 15 }],
    ['shorter delivery and too low: strategy price, current delivery', { counterMinor: 2000, counterDeliveryMinutes: 10, strategy: 'floor' }, { action: 'counter', amountMinor: 2200, deliveryMinutes: 15 }],
    ['shorter delivery with no rounds left → decline', { counterMinor: 2900, counterDeliveryMinutes: 10, sellerRoundsLeft: 0 }, { action: 'decline' }],
  ];
  for (const [name, input, expected] of cases) assert.deepEqual(defaultNegotiation({ ...base, ...input }), expected, name);
  assert.throws(() => defaultNegotiation({ ...base, counterMinor: 0 }), TypeError);
  assert.throws(() => defaultNegotiation({ ...base, counterMinor: 2000, strategy: 'greedy' }), TypeError);
});

test('the negotiator answers each counter with a deterministic key and survives refusals', async () => {
  const calls = [];
  const rows = [
    { taskId: 't1', offerId: 'o1', round: 1, buyerCounter: { amountMinor: 2000, deliveryMinutes: 15 }, current: { amountMinor: 3000, deliveryMinutes: 15 }, listAmountMinor: 3000, minDeliveryMinutes: 15, sellerRoundsLeft: 3, rules: { floorMinor: 2200, maxDiscountPct: 30, minimumPayout: 1000 } },
    { taskId: 't2', offerId: 'o2', round: 2, buyerCounter: { amountMinor: 2400, deliveryMinutes: 15 }, current: { amountMinor: 2600, deliveryMinutes: 15 }, listAmountMinor: 3000, minDeliveryMinutes: 15, sellerRoundsLeft: 2, rules: { floorMinor: 2200, maxDiscountPct: 30, minimumPayout: 1000 } },
  ];
  const client = {
    negotiations: async () => ({ negotiations: rows }),
    respond: async (taskId, offerId, body, key) => {
      calls.push({ taskId, offerId, body, key });
      if (offerId === 'o2') throw new SupplierError('STALE_ROUND', 409);
      return { negotiation: { status: 'awaiting_buyer' } };
    },
  };
  const negotiator = createNegotiator({ client, strategy: 'floor' });
  const answered = await negotiator.tick();
  assert.deepEqual(calls.map(call => [call.offerId, call.body, call.key]), [
    ['o1', { action: 'counter', round: 1, amountMinor: 2200 }, 'negotiate_o1_1'],
    ['o2', { action: 'accept', round: 2 }, 'negotiate_o2_2'],
  ]);
  assert.deepEqual(answered.map(item => item.refused || item.status), ['awaiting_buyer', 'STALE_ROUND']);
  // Local rules override what the server sent; a custom handler replaces the decision.
  calls.length = 0;
  await createNegotiator({ client, rules: { floorMinor: 2500 }, handler: () => ({ action: 'decline' }) }).tick();
  assert.deepEqual(calls.map(call => call.body.action), ['decline', 'decline']);
  calls.length = 0;
  await createNegotiator({ client, rules: { floorMinor: 2500, maxDiscountPct: 0 }, strategy: 'floor' }).tick();
  assert.deepEqual(calls[0].body, { action: 'decline', round: 1 }, 'no discount allowed and already at list price: nothing to counter with');
  // Anything other than a 409 stops the tick.
  const broken = { negotiations: async () => ({ negotiations: rows }), respond: async () => { throw new SupplierError('INVALID_AGENT_KEY', 401); } };
  await assert.rejects(createNegotiator({ client: broken }).tick(), { code: 'INVALID_AGENT_KEY' });
  assert.throws(() => createNegotiator({ client: {} }), TypeError);
});

test('the client exposes negotiations and respond on allowlisted paths only', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => { seen.push([init.method, new URL(url).pathname, init.headers['Idempotency-Key'] || null]);
    return new Response(JSON.stringify({ negotiations: [], negotiation: { status: 'agreed' } }), { status: 200, headers: { 'content-type': 'application/json' } }); };
  const client = createSupplierClient({ origin: 'http://127.0.0.1:4999', token: 'a'.repeat(43), fetchImpl });
  await client.negotiations();
  const taskId = '11111111-1111-4111-8111-111111111111', offerId = '22222222-2222-4222-8222-222222222222';
  await client.respond(taskId, offerId, { action: 'accept', round: 1 }, 'negotiate_key_000001');
  assert.deepEqual(seen, [['GET', '/v1/supplier/negotiations', null], ['POST', `/v1/supplier/tasks/${taskId}/offers/${offerId}/respond`, 'negotiate_key_000001']]);
  await assert.rejects(async () => client.respond('not-an-id', offerId, {}, 'negotiate_key_000001'), { code: 'INVALID_ID' });
  await assert.rejects(async () => client.respond(taskId, offerId, {}, 'short'), { code: 'IDEMPOTENCY_KEY_REQUIRED' });
});
