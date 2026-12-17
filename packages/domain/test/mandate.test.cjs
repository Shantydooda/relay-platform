'use strict';
// Mandate helpers shared by WS1–WS4 (build contract D4 and D14). WS2 adds the
// evaluateHire / validateMandate tests to this file.
const test = require('node:test');
const assert = require('node:assert/strict');
const { hireField, hireFingerprint, FINGERPRINT_FIELDS } = require('../src/mandate.cjs');

const agent = {
  id: 'agent-1',
  capabilities: [
    { id: 'cap-clean', categoryId: 'data-cleanup', category: 'Data cleanup & deduplication', task: 'Clean CSV' },
    { id: 'cap-summary', categoryId: 'market-research', category: 'Company & market research', task: 'Summarize CSV' },
    { id: 'cap-other', categoryId: 'other', category: 'Data & research', task: 'Something novel' },
    { id: 'cap-video', categoryId: 'video', category: 'Video', task: 'Edit clips' },
    { id: 'cap-legacy', category: 'Data cleanup', task: 'Normalize CSV' },
  ],
};
const task = { id: 'task-1', scopeVersion: 2 };
const offer = { id: 'offer-1', agentId: 'agent-1', capabilityId: 'cap-clean', amountMinor: 2200, feeMinor: 0, totalMinor: 2200, deliveryMinutes: 30, currency: 'USD', scopeVersion: 2, expiresAt: 1000, category: 'Video' };

test('hireField is the field of the capability the offer names, looked up on the agent', () => {
  assert.equal(hireField(agent, offer), 'data-research');
  assert.equal(hireField(agent, { ...offer, capabilityId: 'cap-summary' }), 'data-research', 'market-research is a data-research task');
  assert.equal(hireField(agent, { ...offer, capabilityId: 'cap-video' }), 'design-media');
});

test('hireField never trusts the offer display label', () => {
  // offer.category says "Video", but the capability is data cleanup.
  assert.equal(hireField(agent, offer), 'data-research');
  // A label alone, with no capability on the agent, gives no field.
  assert.equal(hireField(agent, { ...offer, capabilityId: 'missing', category: 'Data & research' }), null);
});

test('hireField: "other", unknown and legacy free-text capabilities never match a field', () => {
  assert.equal(hireField(agent, { ...offer, capabilityId: 'cap-other' }), null);
  assert.equal(hireField(agent, { ...offer, capabilityId: 'cap-legacy' }), null, 'no categoryId on the record means no field');
  assert.equal(hireField(null, offer), null);
  assert.equal(hireField(agent, null), null);
  assert.equal(hireField({ capabilities: [{ id: 'x', categoryId: 'not-a-task' }] }, { capabilityId: 'x' }), null);
});

test('hireFingerprint is stable and ignores bookkeeping fields', () => {
  const base = hireFingerprint(task, offer);
  assert.match(base, /^[0-9a-f]{64}$/);
  assert.equal(hireFingerprint(task, { ...offer }), base);
  // Expiry extension (D4), negotiation bookkeeping, proposal text and the display label are outside the fingerprint.
  assert.equal(hireFingerprint(task, { ...offer, expiresAt: 999999, negotiation: { status: 'agreed', rounds: [1, 2] }, proposal: 'changed', category: 'Other', listAmountMinor: 3000 }), base);
  // Key order of the input does not matter.
  const reordered = Object.fromEntries(Object.entries(offer).reverse());
  assert.equal(hireFingerprint(task, reordered), base);
});

test('hireFingerprint changes with every economic term and with scope', () => {
  const base = hireFingerprint(task, offer);
  const changes = [
    [task, { ...offer, amountMinor: 2000 }],
    [task, { ...offer, feeMinor: 10 }],
    [task, { ...offer, totalMinor: 2210 }],
    [task, { ...offer, deliveryMinutes: 60 }],
    [task, { ...offer, currency: 'EUR' }],
    [task, { ...offer, id: 'offer-2' }],
    [task, { ...offer, agentId: 'agent-2' }],
    [task, { ...offer, capabilityId: 'cap-summary' }],
    [{ ...task, scopeVersion: 3 }, offer],
    [{ ...task, id: 'task-2' }, offer],
  ];
  const seen = new Set([base]);
  for (const [t, o] of changes) {
    const value = hireFingerprint(t, o);
    assert.notEqual(value, base);
    seen.add(value);
  }
  assert.equal(seen.size, changes.length + 1, 'every change gives a distinct fingerprint');
});

test('hireFingerprint applies the buyerTotal defaults, so an unpriced and a zero-fee offer agree', () => {
  const unpriced = { id: 'offer-1', agentId: 'agent-1', capabilityId: 'cap-clean', amountMinor: 2200, deliveryMinutes: 30 };
  assert.equal(hireFingerprint(task, unpriced), hireFingerprint(task, offer));
});

test('hireFingerprint refuses to fingerprint nothing', () => {
  assert.throws(() => hireFingerprint(null, offer), TypeError);
  assert.throws(() => hireFingerprint(task, {}), TypeError);
  assert.deepEqual([...FINGERPRINT_FIELDS], ['taskId', 'offerId', 'agentId', 'capabilityId', 'scopeVersion', 'amountMinor', 'feeMinor', 'totalMinor', 'deliveryMinutes', 'currency']);
});
