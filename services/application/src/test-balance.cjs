'use strict';

// Test balance, holds and ledger (docs/specs/Agents-Hiring-Agents-v1-Build-Contract.md
// §2.1–2.3, §3.1). Test money only: an internal ledger, no provider, no Stripe.
//
// WS0 stub: final interface, safe no-op behaviour. WS1 owns this file.
// - checkFunds, placeHold and syncHold do nothing yet.
// - paymentStatus reports what every unpaid assignment reports today.
// - balance() returns the virtual signup grant; openTestBalance is not built yet.

const { fail } = require('../../../packages/contracts/src/input.cjs');
const { TEST_BALANCE_GRANT_MINOR } = require('../../../packages/domain/src/ledger.cjs');

const notImplemented = name => async () => fail(501, 'NOT_IMPLEMENTED', `${name} is not available yet.`);

// Called from supplier-feed.cjs#saveTask on every task write: settles or releases
// a test-balance hold when the assignment reaches a terminal state.
async function syncHold(repo, task) { return null; }

// The payment status shown for a test-balance assignment: held, settled or released.
function paymentStatus(task) { return 'not_applicable_local_unpaid'; }

function activeActor(actor) {
  if (!actor?.user?.id || actor.recoveryRequired) fail(403, 'FORBIDDEN', 'An active account is required.');
}

function createTestBalance(context) {
  // E3 pre-check (execution.cjs#checkStart): 409 INSUFFICIENT_BALANCE.
  async function checkFunds(repo, actor, task, offer) { return null; }
  // Places the hold inside authorizeWithin, after requireApproval. Calls
  // context.mandates.lockAndConsume first (lock order: mandate → balance) and
  // sets task.assignment.holdId before saveTask.
  async function placeHold(repo, actor, task, offer, { approvalId = null } = {}) { return null; }
  async function mandateUsage(repo, mandateId) { return { heldMinor: 0, settledMinor: 0 }; }
  async function ledgerCheck(repo) { return { balanced: true, accounts: {} }; }

  async function balance(actor) {
    activeActor(actor);
    // A virtual grant until the balance is opened (§3.1).
    return { testMoney: true, currency: 'USD', grantedMinor: TEST_BALANCE_GRANT_MINOR, heldMinor: 0, settledMinor: 0, availableMinor: TEST_BALANCE_GRANT_MINOR, version: 0 };
  }

  return {
    checkFunds, placeHold, syncHold, mandateUsage, ledgerCheck, paymentStatus,
    commands: { balance, openTestBalance: notImplemented('openTestBalance') },
  };
}

module.exports = { createTestBalance, syncHold, paymentStatus, TEST_BALANCE_GRANT_MINOR };
