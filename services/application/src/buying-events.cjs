'use strict';

// The receipt timeline and AI-activity feed: `buying-event` documents with
// sortable per-scope sequence ids (docs/specs/Agents-Hiring-Agents-v1-Build-Contract.md §2.12).
// Every workstream writes through record(repo, event) inside the same transaction
// as the action it describes.
//
// WS0 stub: record is a no-op and reads are empty. WS2 owns this file.

function createBuyingEvents(context) {
  // event: { principalId, taskId|null, mandateId|null, connectionId|null, actor, type,
  //          amountMinor|null, offerId|null, holdId|null, approvalId|null, data }
  async function record(repo, event) { return null; }
  async function timeline(repo, taskId) { return []; }
  async function forPrincipal(repo, principalId, { after = '', limit = 50 } = {}) { return []; }
  // No store methods of its own: receipt and aiActivity live in mandates.cjs.
  return { record, timeline, forPrincipal, commands: {} };
}

module.exports = { createBuyingEvents };
