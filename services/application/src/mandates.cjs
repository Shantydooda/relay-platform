'use strict';

// Mandates, out-of-mandate approvals, the acceptOffer hire command, receipts and
// AI activity (docs/specs/Agents-Hiring-Agents-v1-Build-Contract.md §2.4–2.5, §3.2, §7).
//
// WS0 stub: final interface, safe no-op hooks, commands answer 501. WS2 owns this file.
// Hooks (internal, on context.mandates, never exported to the store):
// - checkAction(repo, actor, kind): E1, every AI write. Paused/revoked/expired → 403.
// - checkHire(repo, actor, task, offer): E2 pre-check. PURE: no writes, no locks, no
//   events (it runs inside detail()'s read-only transaction on Postgres).
// - checkReview(repo, actor, task, action): E4, accept/revise/cancel by an AI.
// - lockAndConsume(repo, actor, task, offer, { approvalId }): the authoritative,
//   locked E2 check, called only from testBalance.placeHold.

const { fail } = require('../../../packages/contracts/src/input.cjs');

const notImplemented = name => async () => fail(501, 'NOT_IMPLEMENTED', `${name} is not available yet.`);

const COMMANDS = ['mandates', 'mandate', 'createMandate', 'updateMandate', 'setMandateStatus', 'mandateApprovals', 'decideMandateApproval', 'acceptOffer', 'aiActivity', 'receipt'];

function createMandates(context) {
  async function checkAction(repo, actor, kind) { return null; }
  async function checkHire(repo, actor, task, offer) { return { allowed: true, reasons: [], approvalId: null }; }
  async function checkReview(repo, actor, task, action) { return null; }
  async function lockAndConsume(repo, actor, task, offer, { approvalId = null } = {}) { return null; }
  return {
    checkAction, checkHire, checkReview, lockAndConsume,
    commands: Object.fromEntries(COMMANDS.map(name => [name, notImplemented(name)])),
  };
}

module.exports = { createMandates };
