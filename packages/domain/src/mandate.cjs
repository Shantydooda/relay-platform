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

// ---- WS2: limits, hire and review rules (section 2.4, 3.2, 7) ---------------
const { FIELDS } = require('./categories.cjs');

const MANDATE_LIMIT_MINOR = 10000000;          // §2.4: totals and caps up to $100,000.
const MIN_EXPIRY_MS = 3600000;                 // a mandate lasts at least an hour…
const MAX_EXPIRY_MS = 90 * 86400000;           // …and at most 90 days.
const APPROVAL_TTL_MS = 86400000;              // an out-of-mandate approval lasts 24 hours (D4).
const MAX_AI_REVISIONS = 1;                    // P0-7: the AI may request one revision per job.
const ACCEPT_BY = Object.freeze(['ai', 'principal']);
const HIRE_REASONS = Object.freeze(['PER_HIRE_CAP', 'MANDATE_REMAINING', 'CATEGORY']);
const MANDATE_FIELDS = Object.freeze(['name', 'totalMinor', 'perHireCapMinor', 'categories', 'expiresAt', 'acceptBy', 'revisionsWithoutAsking']);
const FIELD_IDS = Object.freeze(FIELDS.map(field => field.id));

// Rule failures carry an HTTP-style status and code; the application turns them
// into its own errors. This module never imports transport code.
class MandateRuleError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
const invalid = message => { throw new MandateRuleError(400, 'INVALID_INPUT', message); };

function wholeMinor(value, label) {
  if (!Number.isSafeInteger(value) || value < 1 || value > MANDATE_LIMIT_MINOR) invalid(`${label} must be a whole number of cents from 1 to ${MANDATE_LIMIT_MINOR}.`);
  return value;
}
function mandateName(value) {
  if (typeof value !== 'string' || value.includes('\0') || value.trim().length < 1 || value.trim().length > 80) invalid('Name must contain 1–80 characters.');
  return value.trim();
}
function mandateCategories(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > FIELD_IDS.length) invalid('Choose at least one category.');
  const unique = [...new Set(value)];
  // FIELD ids only (D14): never a task id, never "other".
  if (unique.length !== value.length || unique.some(id => !FIELD_IDS.includes(id))) invalid('Categories must be listed fields, each once.');
  return FIELD_IDS.filter(id => unique.includes(id));
}
function mandateExpiry(value, now) {
  if (!Number.isSafeInteger(value) || value < now + MIN_EXPIRY_MS || value > now + MAX_EXPIRY_MS) invalid('The mandate must end between one hour and 90 days from now.');
  return value;
}

// validateMandate(body, now, current?) → the normalized limits. With `current`,
// `body` is a partial edit: fields it leaves out keep their current values, and
// an unchanged expiry is not re-checked against the 1-hour minimum.
function validateMandate(body, now, current = null) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) invalid('Mandate fields are required.');
  if (!Number.isSafeInteger(now)) throw new TypeError('validateMandate needs the current time.');
  const has = field => body[field] !== undefined;
  if (!current) for (const field of MANDATE_FIELDS) if (!has(field)) invalid(`${field} is required.`);
  const next = {
    name: has('name') ? mandateName(body.name) : current.name,
    totalMinor: has('totalMinor') ? wholeMinor(body.totalMinor, 'Total budget') : current.totalMinor,
    perHireCapMinor: has('perHireCapMinor') ? wholeMinor(body.perHireCapMinor, 'Per-hire cap') : current.perHireCapMinor,
    categories: has('categories') ? mandateCategories(body.categories) : [...current.categories],
    expiresAt: has('expiresAt') ? mandateExpiry(body.expiresAt, now) : current.expiresAt,
    acceptBy: has('acceptBy') ? body.acceptBy : current.acceptBy,
    revisionsWithoutAsking: has('revisionsWithoutAsking') ? body.revisionsWithoutAsking : current.revisionsWithoutAsking,
  };
  if (!ACCEPT_BY.includes(next.acceptBy)) invalid('Choose who accepts deliveries: your AI or you.');
  if (typeof next.revisionsWithoutAsking !== 'boolean') invalid('Say whether your AI may ask for revisions without asking you.');
  if (next.perHireCapMinor > next.totalMinor) invalid('The per-hire cap can’t be more than the total budget.');
  return next;
}

// The state a mandate is in now. `expired` is derived, never stored (§2.4).
function mandateState(mandate, now) {
  if (!mandate || mandate.status === 'revoked') return 'revoked';
  if (mandate.status === 'paused') return 'paused';
  if (!(mandate.expiresAt > now)) return 'expired';
  return 'active';
}
// Hard stops: never approvable (§2.5).
const STATE_CODES = Object.freeze({ paused: 'MANDATE_PAUSED', revoked: 'MANDATE_REVOKED', expired: 'MANDATE_EXPIRED' });
const STATE_MESSAGES = Object.freeze({
  paused: 'Your person paused this mandate. Ask them to resume it in Relay.',
  revoked: 'Your person revoked this mandate. Ask them for a new one in Relay.',
  expired: 'This mandate has expired. Ask your person to extend it in Relay.',
});
function stateRefusal(mandate, now) {
  const state = mandateState(mandate, now);
  return state === 'active' ? null : { code: STATE_CODES[state], message: STATE_MESSAGES[state], state };
}

// Money used under a mandate: every hold that is held or settled (D6).
function usedMinor(usage) { return (usage?.heldMinor || 0) + (usage?.settledMinor || 0); }
function remainingMinor(mandate, usage) { return Math.max(0, mandate.totalMinor - usedMinor(usage)); }
// What a hire costs the principal: the buyer total (price plus any fee).
function hireAmount(offer) { return offer?.totalMinor ?? offer?.amountMinor; }

// The field of the request itself (AHA-SEC-1): the buyer's category decides which
// mandate category a hire falls under, never the seller's choice of capability.
function requestField(task) {
  const found = task?.categoryId ? taskById(task.categoryId) : null;
  if (!found || found.id === 'other' || found.field === 'other') return null;
  return found.field;
}

// evaluateHire(mandate, usage, agent, offer, task) → { allowed, reasons }. Limits only:
// the mandate's state is a hard stop the caller checks first (stateRefusal).
// Every reason is approvable by the principal; none overrides the balance.
// With `task`, the category check uses the request's field (AHA-SEC-1), and the
// quoted capability must be in that same field; without it (older callers and
// pure tests), the capability's field alone decides.
function evaluateHire(mandate, usage, agent, offer, task = undefined) {
  const amount = hireAmount(offer);
  if (!Number.isSafeInteger(amount) || amount < 0) throw new TypeError('A hire needs a priced offer.');
  const capabilityField = hireField(agent, offer);
  const field = task === undefined ? capabilityField : requestField(task);
  const reasons = [];
  if (!field || !mandate.categories.includes(field) || capabilityField !== field) reasons.push('CATEGORY');
  if (amount > mandate.perHireCapMinor) reasons.push('PER_HIRE_CAP');
  if (amount > mandate.totalMinor - usedMinor(usage)) reasons.push('MANDATE_REMAINING');
  return { allowed: reasons.length === 0, reasons: HIRE_REASONS.filter(reason => reasons.includes(reason)), amountMinor: amount, field };
}

// A ready submission: delivered and not yet decided.
function readySubmission(task) {
  const submission = task?.submissions?.at(-1);
  return task?.assignment?.status === 'buyer_review' && submission?.status === 'ready';
}

// Any delivery made on the current hire, whatever its status now.
function hasDelivered(task) {
  if (!task?.assignment) return false;
  const assignmentId = task.assignment.id;
  return (task.submissions || []).some(item => !item.assignmentId || !assignmentId || item.assignmentId === assignmentId);
}

// evaluateReview(mandate, task, action, now) → { allowed, code, message } for an
// AI deciding on delivery (E4). `action`: accept-delivery, request-revision, cancel.
function evaluateReview(mandate, task, action, now) {
  const refusal = stateRefusal(mandate, now);
  if (refusal) return { allowed: false, code: refusal.code, message: refusal.message };
  if (action === 'accept-delivery' && mandate.acceptBy !== 'ai') {
    return { allowed: false, code: 'PRINCIPAL_MUST_ACCEPT', message: 'Your person accepts deliveries under this mandate. They decide this in Relay.' };
  }
  if (action === 'request-revision' && (!mandate.revisionsWithoutAsking || (task.agentBuyer?.revisionsUsed || 0) >= MAX_AI_REVISIONS)) {
    return { allowed: false, code: 'PRINCIPAL_MUST_DECIDE', message: 'Your person decides on further revisions. They decide this in Relay.' };
  }
  // An AI can't take the delivery and then cancel to get the hold back (C2): once
  // the seller has delivered anything on this hire, even if a revision was asked
  // for since, only the person can cancel.
  if (action === 'cancel' && hasDelivered(task)) {
    return { allowed: false, code: 'PRINCIPAL_MUST_DECIDE', message: 'The seller has already delivered on this job. Your person decides this in Relay.' };
  }
  return { allowed: true, code: null, message: null };
}

// The status of an out-of-mandate approval now, against the hire's current
// fingerprint (D4, §2.5). Pending and approved approvals go stale when the terms
// change and expire after 24 hours; decided, used and stale ones stay as stored.
function approvalStatus(approval, fingerprint, now) {
  if (!['pending', 'approved'].includes(approval.status)) return approval.status;
  if (!(approval.expiresAt > now)) return 'expired';
  if (fingerprint !== approval.fingerprint) return 'stale';
  return approval.status;
}

// Whether an approval still covers a hire's current verdict (C1). The principal
// approved specific reasons: every reason the hire breaks now must be one they
// approved. When they approved going over the remaining budget, the remaining
// amount they saw when deciding must not have shrunk since.
function approvalCovers(approval, verdict, remainingNowMinor) {
  const granted = new Set(approval?.reasons || []);
  if (!(verdict?.reasons || []).every(reason => granted.has(reason))) return false;
  if (verdict.reasons.includes('MANDATE_REMAINING')) {
    const seen = approval.remainingAtDecisionMinor;
    if (!Number.isSafeInteger(seen) || !Number.isSafeInteger(remainingNowMinor) || remainingNowMinor < seen) return false;
  }
  return true;
}

module.exports = {
  hireField, hireFingerprint, hireTerms, FINGERPRINT_FIELDS,
  validateMandate, evaluateHire, evaluateReview, mandateState, stateRefusal, approvalStatus, approvalCovers, requestField,
  usedMinor, remainingMinor, hireAmount, readySubmission, hasDelivered, MandateRuleError,
  MANDATE_LIMIT_MINOR, MIN_EXPIRY_MS, MAX_EXPIRY_MS, APPROVAL_TTL_MS, MAX_AI_REVISIONS, ACCEPT_BY, HIRE_REASONS, MANDATE_FIELDS, FIELD_IDS,
};
