'use strict';

// Mandates: the limits a principal sets once for the AI that buys on their
// behalf (docs/specs/Agents-Hiring-Agents-v1.md, P0-3). Pure rules only; the
// commands that read and lock mandates live in services/application/src/mandates.cjs.
//
// Build contract (docs/specs/Agents-Hiring-Agents-v1-Build-Contract.md):
// - D14: one category system. Mandates hold FIELD ids; tasks and capabilities
//   hold TASK ids. `hireField` is the only place a hire's field is worked out.
// - D4: an out-of-mandate approval is bound to `hireFingerprint`, which covers
//   the economic terms of the hire and nothing else.
//
// WS0 wrote `hireField` and `hireFingerprint` (three workstreams import them).
// WS2 owns the rest of this file and may extend it, never change these signatures.

const { createHash } = require('node:crypto');
const { taskById } = require('./categories.cjs');

// The field (e.g. 'data-research') a hire falls under: the field of the task the
// seller's capability declares, looked up on the agent record by the offer's
// capabilityId. Never the offer's display label. A capability declared as
// "other", or one that can't be found, has no field and so never matches a
// mandate's categories.
function hireField(agent, offer) {
  if (!agent || !Array.isArray(agent.capabilities) || !offer?.capabilityId) return null;
  const capability = agent.capabilities.find(item => item.id === offer.capabilityId);
  if (!capability) return null;
  const task = taskById(capability.categoryId);
  if (!task || task.id === 'other' || task.field === 'other') return null;
  return task.field;
}

// The terms an approval is bound to, in a fixed order. Anything not listed here
// (expiry, negotiation bookkeeping, proposal text) may change without making an
// approval stale; a changed price, fee, total, delivery time, re-quote (new
// offer id) or scope change does.
const FINGERPRINT_FIELDS = Object.freeze(['taskId', 'offerId', 'agentId', 'capabilityId', 'scopeVersion', 'amountMinor', 'feeMinor', 'totalMinor', 'deliveryMinutes', 'currency']);

function hireTerms(task, offer) {
  if (!task?.id || !offer?.id) throw new TypeError('A hire fingerprint needs a task and an offer.');
  const amountMinor = offer.amountMinor ?? null;
  return {
    taskId: task.id,
    offerId: offer.id,
    agentId: offer.agentId ?? null,
    capabilityId: offer.capabilityId ?? null,
    // The task's current scope: a scope change makes every earlier approval stale.
    scopeVersion: task.scopeVersion ?? null,
    amountMinor,
    // Same defaults as pricing.buyerTotal, so an offer priced before fees existed
    // and the same offer re-read later give the same fingerprint.
    feeMinor: offer.feeMinor ?? 0,
    totalMinor: offer.totalMinor ?? amountMinor,
    deliveryMinutes: offer.deliveryMinutes ?? null,
    currency: offer.currency || 'USD',
  };
}

function hireFingerprint(task, offer) {
  const terms = hireTerms(task, offer);
  const ordered = FINGERPRINT_FIELDS.map(field => [field, terms[field]]);
  return createHash('sha256').update(JSON.stringify(ordered)).digest('hex');
}

// ---- WS2 fills these in (section 3.2) ---------------------------------------
function notImplemented(name) {
  const error = new Error(`${name} is not implemented yet (WS2).`);
  error.code = 'NOT_IMPLEMENTED';
  throw error;
}
// validateMandate(body, now) → normalized mandate fields, or throws INVALID_INPUT.
function validateMandate() { return notImplemented('validateMandate'); }
// evaluateHire(mandate, usage, agent, offer) → { allowed, reasons: ['PER_HIRE_CAP'|'MANDATE_REMAINING'|'CATEGORY'] }.
function evaluateHire() { return notImplemented('evaluateHire'); }
// evaluateReview(mandate, task, action) → { allowed, code }.
function evaluateReview() { return notImplemented('evaluateReview'); }

module.exports = { hireField, hireFingerprint, hireTerms, FINGERPRINT_FIELDS, validateMandate, evaluateHire, evaluateReview };
