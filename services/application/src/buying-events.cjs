'use strict';

// The receipt timeline and AI-activity feed: `buying-event` documents with
// sortable per-scope sequence ids (docs/specs/Agents-Hiring-Agents-v1-Build-Contract.md §2.12).
// Every workstream writes through record(repo, event) inside the same transaction
// as the action it describes, so an event exists exactly when its action committed.
//
// Ids are `<scope>:<seq, 8 digits>`, scope = taskId or `mandate:<mandateId>`. The
// sequence comes from a `buying-event-seq` counter read with a row lock and bumped
// in the same transaction, so a timeline sorts in insertion order even when
// several events share one `at`. No store methods of its own: receipt and
// aiActivity are in mandates.cjs.

const BUYING_EVENT_TYPES = Object.freeze([
  'request.posted', 'offer.received', 'offer.countered', 'offer.seller_countered', 'offer.accepted_by_seller', 'offer.declined',
  'offer.expired', 'approval.requested', 'approval.approved', 'approval.declined', 'hire.accepted', 'hold.placed',
  'delivery.submitted', 'delivery.accepted', 'revision.requested', 'hold.settled', 'hold.released', 'job.cancelled',
  'mandate.created', 'mandate.updated', 'mandate.paused', 'mandate.resumed', 'mandate.revoked',
  'connection.created', 'connection.revoked', 'action.refused',
]);
const EVENT_ACTORS = Object.freeze(['ai', 'principal', 'seller', 'system']);
const MAX_DATA_BYTES = 2000;
const MAX_DATA_TEXT = 200;
const PAGE = 100;

function sequenceId(scope, seq) { return `${scope}:${String(seq).padStart(8, '0')}`; }

// `data` holds small, Relay-owned facts (codes, counts, amounts, ids). It is never
// a place for seller-written text, so only short scalar values are accepted.
function eventData(data) {
  if (data === undefined || data === null) return {};
  if (typeof data !== 'object' || Array.isArray(data)) throw new TypeError('Buying-event data must be an object.');
  const scalar = value => value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)) || (typeof value === 'string' && value.length <= MAX_DATA_TEXT);
  for (const [key, value] of Object.entries(data)) {
    const ok = Array.isArray(value) ? value.length <= 20 && value.every(scalar) : scalar(value);
    if (!ok) throw new TypeError(`Buying-event data field ${key} must be a short scalar or a short list of them.`);
  }
  if (JSON.stringify(data).length > MAX_DATA_BYTES) throw new TypeError('Buying-event data is too large.');
  return structuredClone(data);
}

function optionalId(value, label) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !value || value.length > 200) throw new TypeError(`Buying-event ${label} must be an id.`);
  return value;
}

function eventView(record) {
  const { id, principalId, taskId, mandateId, connectionId, actor, type, amountMinor, offerId, holdId, approvalId, data, at, seq } = record;
  return { id, principalId, taskId, mandateId, connectionId, actor, type, amountMinor, offerId, holdId, approvalId, data, at, seq };
}

function createBuyingEvents(context) {
  const { now } = context;

  // event: { principalId, taskId|null, mandateId|null, connectionId|null, actor, type,
  //          amountMinor|null, offerId|null, holdId|null, approvalId|null, data }
  async function record(repo, event) {
    if (!event || typeof event !== 'object') throw new TypeError('A buying event is required.');
    if (!BUYING_EVENT_TYPES.includes(event.type)) throw new TypeError(`Unknown buying-event type: ${event.type}`);
    if (!EVENT_ACTORS.includes(event.actor)) throw new TypeError(`Unknown buying-event actor: ${event.actor}`);
    const principalId = optionalId(event.principalId, 'principalId');
    if (!principalId) throw new TypeError('A buying event needs its principal.');
    const taskId = optionalId(event.taskId, 'taskId'), mandateId = optionalId(event.mandateId, 'mandateId');
    if (!taskId && !mandateId) throw new TypeError('A buying event belongs to a task or a mandate.');
    const amountMinor = event.amountMinor ?? null;
    if (amountMinor !== null && !Number.isSafeInteger(amountMinor)) throw new TypeError('Buying-event amounts are whole cents.');
    const scope = taskId || `mandate:${mandateId}`;
    const counter = await repo.get('buying-event-seq', scope, true);
    const seq = (counter?.next || 0) + 1;
    await repo.save('buying-event-seq', { id: scope, ownerId: principalId, tenantId: scope, status: 'open', next: seq, version: seq });
    const saved = {
      id: sequenceId(scope, seq), ownerId: principalId, tenantId: scope, status: event.type, version: 1, scope, seq,
      principalId, taskId, mandateId, connectionId: optionalId(event.connectionId, 'connectionId'),
      actor: event.actor, type: event.type, amountMinor,
      offerId: optionalId(event.offerId, 'offerId'), holdId: optionalId(event.holdId, 'holdId'), approvalId: optionalId(event.approvalId, 'approvalId'),
      data: eventData(event.data), at: Number.isSafeInteger(event.at) ? event.at : now(),
    };
    await repo.save('buying-event', saved);
    return eventView(saved);
  }

  async function scopeEvents(repo, scope) {
    const events = [];
    for (let after = ''; ;) {
      const page = await repo.page('buying-event', 'tenant_id', scope, { after, limit: PAGE });
      events.push(...page.map(eventView));
      if (page.length < PAGE) return events;
      after = page.at(-1).id;
    }
  }

  // A task's events in insertion order.
  async function timeline(repo, taskId) { return scopeEvents(repo, taskId); }
  // Events recorded against a mandate rather than a task (created, paused, …).
  async function mandateTimeline(repo, mandateId) { return scopeEvents(repo, `mandate:${mandateId}`); }

  // A principal's events, a page at a time, by id (scope, then sequence).
  async function forPrincipal(repo, principalId, { after = '', limit = 50 } = {}) {
    const page = await repo.page('buying-event', 'owner_id', principalId, { after, limit: Math.min(Math.max(limit, 1), PAGE) });
    return page.map(eventView);
  }

  return { record, timeline, mandateTimeline, forPrincipal, commands: {} };
}

module.exports = { createBuyingEvents, BUYING_EVENT_TYPES, EVENT_ACTORS, sequenceId };
