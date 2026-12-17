'use strict';

// The test-money ledger: double-entry postings for grants, holds, settlements
// and releases (docs/specs/Agents-Hiring-Agents-v1-Build-Contract.md §2.2).
// Pure posting builder and reconciliation. Skeleton written by WS0; WS1 owns and fills it.

const TEST_BALANCE_GRANT_MINOR = 20000;

function notImplemented(name) {
  const error = new Error(`${name} is not implemented yet (WS1).`);
  error.code = 'NOT_IMPLEMENTED';
  throw error;
}
// postings(kind, { txId, principalId, operatorId, amountMinor, payoutMinor, feeMinor, ... }) → [entry]; Σ amountMinor = 0.
function postings() { return notImplemented('postings'); }
// reconcile(entries, balances) → { balanced, accounts }.
function reconcile() { return notImplemented('reconcile'); }

module.exports = { TEST_BALANCE_GRANT_MINOR, postings, reconcile };
