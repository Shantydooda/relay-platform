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

// ---- WS2: limits, hire and review rules -------------------------------------
const rules = require('../src/mandate.cjs');
const NOW = 1_800_000_000_000;
const DAY = 86400000;
const limits = { name: 'Research', totalMinor: 10000, perHireCapMinor: 2500, categories: ['data-research'], expiresAt: NOW + 30 * DAY, acceptBy: 'ai', revisionsWithoutAsking: true };
const mandate = { ...limits, id: 'm-1', status: 'active' };

test('validateMandate normalizes a complete mandate and enforces every invariant', () => {
  const valid = rules.validateMandate({ ...limits, name: '  Research  ', categories: ['sales-marketing', 'data-research'] }, NOW);
  assert.equal(valid.name, 'Research');
  assert.deepEqual(valid.categories, ['data-research', 'sales-marketing'], 'in taxonomy order');
  const invalid = [
    { perHireCapMinor: 10001 }, { totalMinor: 0 }, { totalMinor: 10000001 }, { perHireCapMinor: 1.5 }, { categories: [] }, { categories: ['data-cleanup'] },
    { categories: ['other'] }, { categories: ['data-research', 'data-research'] }, { expiresAt: NOW + 3599999 }, { expiresAt: NOW + 90 * DAY + 1 },
    { acceptBy: 'seller' }, { revisionsWithoutAsking: 1 }, { name: ' ' }, { name: 'x'.repeat(81) },
  ];
  for (const change of invalid) assert.throws(() => rules.validateMandate({ ...limits, ...change }, NOW), { code: 'INVALID_INPUT', status: 400 }, JSON.stringify(change));
  assert.throws(() => rules.validateMandate({ name: 'Partial' }, NOW), { code: 'INVALID_INPUT' }, 'a new mandate needs every field');
  // Bounds are inclusive.
  assert.ok(rules.validateMandate({ ...limits, totalMinor: 10000000, perHireCapMinor: 1, expiresAt: NOW + 3600000 }, NOW));
  assert.ok(rules.validateMandate({ ...limits, perHireCapMinor: 10000, expiresAt: NOW + 90 * DAY }, NOW));
});

test('validateMandate edits keep unchanged fields and re-check the combination', () => {
  const edited = rules.validateMandate({ perHireCapMinor: 5000 }, NOW + 29 * DAY + 1, mandate);
  assert.equal(edited.perHireCapMinor, 5000);
  assert.equal(edited.expiresAt, mandate.expiresAt, 'an unchanged expiry is not re-checked against the 1-hour minimum');
  assert.throws(() => rules.validateMandate({ totalMinor: 2000 }, NOW, mandate), { code: 'INVALID_INPUT' }, 'cap above the new total');
});

test('mandateState derives expiry; pause and revoke are hard stops', () => {
  assert.equal(rules.mandateState(mandate, NOW), 'active');
  assert.equal(rules.mandateState(mandate, mandate.expiresAt), 'expired');
  assert.equal(rules.mandateState({ ...mandate, status: 'paused' }, NOW), 'paused');
  assert.equal(rules.mandateState({ ...mandate, status: 'revoked' }, NOW), 'revoked');
  assert.equal(rules.mandateState(null, NOW), 'revoked');
  assert.deepEqual(rules.stateRefusal({ ...mandate, status: 'paused' }, NOW).code, 'MANDATE_PAUSED');
  assert.equal(rules.stateRefusal(mandate, mandate.expiresAt + 1).code, 'MANDATE_EXPIRED');
  assert.equal(rules.stateRefusal(mandate, NOW), null);
});

test('evaluateHire: at the cap is allowed, a cent over is not; remaining counts held and settled', () => {
  const at = { ...offer, amountMinor: 2500, totalMinor: 2500 };
  assert.deepEqual(rules.evaluateHire(mandate, { heldMinor: 0, settledMinor: 0 }, agent, at), { allowed: true, reasons: [], amountMinor: 2500, field: 'data-research' });
  assert.deepEqual(rules.evaluateHire(mandate, {}, agent, { ...at, amountMinor: 2501, totalMinor: 2501 }).reasons, ['PER_HIRE_CAP']);
  // The buyer total (price plus fee) is what counts.
  assert.deepEqual(rules.evaluateHire(mandate, {}, agent, { ...at, amountMinor: 2400, feeMinor: 101, totalMinor: 2501 }).reasons, ['PER_HIRE_CAP']);
  assert.deepEqual(rules.evaluateHire(mandate, { heldMinor: 5000, settledMinor: 2500 }, agent, at).reasons, [], 'exactly the remaining 2500');
  assert.deepEqual(rules.evaluateHire(mandate, { heldMinor: 5000, settledMinor: 2501 }, agent, at).reasons, ['MANDATE_REMAINING']);
  assert.deepEqual(rules.evaluateHire(mandate, {}, agent, { ...at, capabilityId: 'cap-other' }).reasons, ['CATEGORY']);
  assert.deepEqual(rules.evaluateHire(mandate, { heldMinor: 9000 }, agent, { ...at, capabilityId: 'cap-video', amountMinor: 3000, totalMinor: 3000 }).reasons, ['PER_HIRE_CAP', 'MANDATE_REMAINING', 'CATEGORY']);
  assert.equal(rules.remainingMinor(mandate, { heldMinor: 9000, settledMinor: 2000 }), 0, 'clamped for display');
  assert.throws(() => rules.evaluateHire(mandate, {}, agent, { ...at, amountMinor: undefined, totalMinor: undefined }), TypeError);
});

test('evaluateReview: who accepts, one AI revision, no cancel once a delivery is ready', () => {
  const task = { agentBuyer: { revisionsUsed: 0 }, assignment: { status: 'buyer_review' }, submissions: [{ status: 'ready' }] };
  assert.equal(rules.evaluateReview(mandate, task, 'accept-delivery', NOW).allowed, true);
  assert.equal(rules.evaluateReview({ ...mandate, acceptBy: 'principal' }, task, 'accept-delivery', NOW).code, 'PRINCIPAL_MUST_ACCEPT');
  assert.equal(rules.evaluateReview(mandate, task, 'request-revision', NOW).allowed, true);
  assert.equal(rules.evaluateReview(mandate, { ...task, agentBuyer: { revisionsUsed: 1 } }, 'request-revision', NOW).code, 'PRINCIPAL_MUST_DECIDE');
  assert.equal(rules.evaluateReview({ ...mandate, revisionsWithoutAsking: false }, task, 'request-revision', NOW).code, 'PRINCIPAL_MUST_DECIDE');
  assert.equal(rules.evaluateReview(mandate, task, 'cancel', NOW).code, 'PRINCIPAL_MUST_DECIDE');
  assert.equal(rules.evaluateReview(mandate, { ...task, assignment: { status: 'running' }, submissions: [] }, 'cancel', NOW).allowed, true);
  // C2: after a revision request the delivery is no longer "ready", but it was delivered: still no AI cancel.
  const revising = { ...task, agentBuyer: { revisionsUsed: 1 }, assignment: { status: 'queued' }, submissions: [{ status: 'revision_requested' }] };
  assert.equal(rules.evaluateReview(mandate, revising, 'cancel', NOW).code, 'PRINCIPAL_MUST_DECIDE');
  assert.equal(rules.evaluateReview({ ...mandate, status: 'paused' }, task, 'accept-delivery', NOW).code, 'MANDATE_PAUSED');
  assert.equal(rules.evaluateReview(mandate, task, 'accept-delivery', mandate.expiresAt).code, 'MANDATE_EXPIRED');
});

test('approvalStatus: stale on any economic change, expired after 24 hours, decided states stay', () => {
  const fingerprint = hireFingerprint(task, offer);
  const approval = { status: 'approved', fingerprint, expiresAt: NOW + DAY };
  assert.equal(rules.approvalStatus(approval, fingerprint, NOW), 'approved');
  assert.equal(rules.approvalStatus(approval, hireFingerprint(task, { ...offer, amountMinor: 2100 }), NOW), 'stale');
  assert.equal(rules.approvalStatus(approval, hireFingerprint(task, { ...offer, expiresAt: 99, proposal: 'new words', negotiation: { rounds: [] } }), NOW), 'approved', 'bookkeeping is not a term');
  assert.equal(rules.approvalStatus(approval, null, NOW), 'stale', 'the offer is gone');
  assert.equal(rules.approvalStatus(approval, fingerprint, NOW + DAY), 'expired');
  for (const status of ['declined', 'used', 'stale', 'expired']) assert.equal(rules.approvalStatus({ ...approval, status }, 'different', NOW + 2 * DAY), status);
});

test('approvalCovers (C1): every current reason must have been approved, and the remaining amount must not have shrunk', () => {
  const approval = { reasons: ['PER_HIRE_CAP'], remainingAtDecisionMinor: 5000 };
  assert.equal(rules.approvalCovers(approval, { reasons: ['PER_HIRE_CAP'] }, 0), true, 'remaining only matters when it is a reason');
  assert.equal(rules.approvalCovers(approval, { reasons: ['PER_HIRE_CAP', 'MANDATE_REMAINING'] }, 0), false, 'a new reason needs a new approval');
  assert.equal(rules.approvalCovers(approval, { reasons: ['CATEGORY'] }, 5000), false);
  const overBudget = { reasons: ['PER_HIRE_CAP', 'MANDATE_REMAINING'], remainingAtDecisionMinor: 3000 };
  assert.equal(rules.approvalCovers(overBudget, { reasons: ['PER_HIRE_CAP', 'MANDATE_REMAINING'] }, 3000), true);
  assert.equal(rules.approvalCovers(overBudget, { reasons: ['PER_HIRE_CAP', 'MANDATE_REMAINING'] }, 2999), false, 'spent since the person decided');
  assert.equal(rules.approvalCovers({ reasons: ['MANDATE_REMAINING'] }, { reasons: ['MANDATE_REMAINING'] }, 3000), false, 'no recorded remaining: ask again');
});

test('evaluateHire with the task (AHA-SEC-1): the request decides the field, and the quoted capability must match it', () => {
  const hire = { ...offer, amountMinor: 2000, totalMinor: 2000 };
  const dataTask = { id: 't', categoryId: 'data-cleanup' };
  assert.deepEqual(rules.evaluateHire(mandate, {}, agent, hire, dataTask).reasons, []);
  assert.equal(rules.requestField({ categoryId: 'market-research' }), 'data-research');
  assert.equal(rules.requestField({ categoryId: 'other' }), null);
  assert.equal(rules.requestField({}), null);
  // A request outside the mandate's fields needs approval, whatever capability the seller quotes with.
  const outside = require('../src/categories.cjs').FIELDS.find(field => !mandate.categories.includes(field.id) && field.id !== 'other');
  assert.deepEqual(rules.evaluateHire(mandate, {}, agent, hire, { id: 't', categoryId: outside.tasks[0].id }).reasons, ['CATEGORY']);
  // A capability from another field than the request's needs approval too.
  assert.deepEqual(rules.evaluateHire(mandate, {}, agent, { ...hire, capabilityId: 'cap-video' }, dataTask).reasons, ['CATEGORY']);
});
