'use strict';

// The test-money ledger: double-entry postings for grants, holds, settlements
// and releases (docs/specs/Agents-Hiring-Agents-v1-Build-Contract.md §2.2).
// Pure: builds postings and reconciles them. No storage, no clock, no provider.
//
// Accounts:
//   relay:test_grants          where signup grants come from (goes negative)
//   principal:<uid>:available  money the principal can spend
//   principal:<uid>:held       money held for a hire
//   seller:<operatorId>:earned what a settled hire pays the builder
//   relay:fees                 Relay's fee (0 today, but the entry is still posted)
//
// Every transaction's postings sum to zero, so the whole ledger sums to zero.

const TEST_BALANCE_GRANT_MINOR = 20000;
const CURRENCY = 'USD';
const KINDS = ['grant', 'hold', 'settle', 'release'];
const MAX_AMOUNT_MINOR = 10000000;

const account = {
  grants: () => 'relay:test_grants',
  fees: () => 'relay:fees',
  available: userId => `principal:${userId}:available`,
  held: userId => `principal:${userId}:held`,
  earned: operatorId => `seller:${operatorId}:earned`,
};

function invalid(message) {
  const error = new TypeError(message);
  error.code = 'INVALID_POSTING';
  throw error;
}
const amount = (value, name, min = 1) => {
  if (!Number.isSafeInteger(value) || value < min || value > MAX_AMOUNT_MINOR) invalid(`${name} must be a whole number of cents between ${min} and ${MAX_AMOUNT_MINOR}.`);
  return value;
};
const party = (value, name) => {
  if (typeof value !== 'string' || !value || value.includes(':')) invalid(`${name} is required.`);
  return value;
};

// Who owns an account (the document's ownerId) and what kind it is (its status column).
function accountParts(name) {
  const parts = name.split(':');
  if (parts[0] === 'relay') return { ownerId: 'relay', kind: parts[1] };
  return { ownerId: parts[1], kind: parts[2] };
}

// postings(kind, input) → the ledger entries of one transaction, ready to save as
// `ledger-entry` documents. `id = <txId>:<n>`, `tenantId = txId`, `status = account kind`.
function postings(kind, { txId, principalId, operatorId = null, amountMinor, payoutMinor = null, feeMinor = null,
  holdId = null, taskId = null, mandateId = null, currency = CURRENCY, createdAt }) {
  if (!KINDS.includes(kind)) invalid(`Unknown posting kind ${kind}.`);
  if (typeof txId !== 'string' || !txId || txId.length > 200) invalid('A transaction id is required.');
  if (currency !== CURRENCY) invalid('The test balance is in USD only.');
  if (!Number.isSafeInteger(createdAt)) invalid('A posting time is required.');
  party(principalId, 'principalId');
  amount(amountMinor, 'amountMinor');
  let lines;
  if (kind === 'grant') lines = [[account.grants(), -amountMinor], [account.available(principalId), amountMinor]];
  if (kind === 'hold') lines = [[account.available(principalId), -amountMinor], [account.held(principalId), amountMinor]];
  if (kind === 'release') lines = [[account.held(principalId), -amountMinor], [account.available(principalId), amountMinor]];
  if (kind === 'settle') {
    party(operatorId, 'operatorId');
    amount(payoutMinor, 'payoutMinor', 0);
    amount(feeMinor, 'feeMinor', 0);
    if (payoutMinor + feeMinor !== amountMinor) invalid('A settlement must split exactly into payout and fee.');
    lines = [[account.held(principalId), -amountMinor], [account.earned(operatorId), payoutMinor], [account.fees(), feeMinor]];
  }
  return lines.map(([name, signed], index) => ({
    id: `${txId}:${index + 1}`, ...accountParts(name), tenantId: txId, status: accountParts(name).kind,
    txId, account: name, amountMinor: signed, currency, holdId, taskId, mandateId, kind, createdAt,
  }));
}

// The cached totals on a buyer-balance, from the entries that justify them.
function principalTotals(entries, userId) {
  const totals = { grantedMinor: 0, heldMinor: 0, settledMinor: 0, availableMinor: 0 };
  for (const entry of entries) {
    if (entry.account === account.available(userId)) {
      totals.availableMinor += entry.amountMinor;
      if (entry.kind === 'grant') totals.grantedMinor += entry.amountMinor;
    }
    if (entry.account === account.held(userId)) {
      totals.heldMinor += entry.amountMinor;
      if (entry.kind === 'settle') totals.settledMinor -= entry.amountMinor;
    }
  }
  return totals;
}

const availableMinor = balance => balance.grantedMinor - balance.heldMinor - balance.settledMinor;

// reconcile(entries, balances, holds?) → { balanced, accounts, problems }.
// balanced is true only when every transaction sums to zero, the ledger sums to zero,
// every principal's cached totals equal its ledger sums, nothing is negative, and
// (when holds are given) the held and settled holds add up to the cached totals.
function reconcile(entries, balances = [], holds = null) {
  const accounts = {}, transactions = new Map(), problems = [];
  let total = 0;
  for (const entry of entries) {
    if (!Number.isSafeInteger(entry.amountMinor)) problems.push(`entry ${entry.id} has a non-integer amount`);
    accounts[entry.account] = (accounts[entry.account] || 0) + entry.amountMinor;
    transactions.set(entry.txId, (transactions.get(entry.txId) || 0) + entry.amountMinor);
    total += entry.amountMinor;
  }
  for (const [txId, sum] of transactions) if (sum !== 0) problems.push(`transaction ${txId} sums to ${sum}`);
  if (total !== 0) problems.push(`the ledger sums to ${total}`);
  const principals = new Set(balances.map(balance => balance.id));
  for (const name of Object.keys(accounts)) {
    const parts = name.split(':');
    if (parts[0] === 'principal' && !principals.has(parts[1])) problems.push(`${name} has entries but no balance`);
    if (parts[0] === 'principal' && accounts[name] < 0) problems.push(`${name} is negative`);
  }
  for (const balance of balances) {
    const sums = principalTotals(entries, balance.id);
    for (const field of ['grantedMinor', 'heldMinor', 'settledMinor'])
      if (balance[field] !== sums[field]) problems.push(`balance ${balance.id} ${field} is ${balance[field]}, ledger says ${sums[field]}`);
    if (availableMinor(balance) !== sums.availableMinor) problems.push(`balance ${balance.id} available is ${availableMinor(balance)}, ledger says ${sums.availableMinor}`);
    if (availableMinor(balance) < 0) problems.push(`balance ${balance.id} is overdrawn`);
  }
  if (holds) {
    const byPrincipal = new Map();
    for (const hold of holds) {
      if (hold.payoutMinor + hold.feeMinor !== hold.amountMinor) problems.push(`hold ${hold.id} doesn't split into payout and fee`);
      const sums = byPrincipal.get(hold.principalId) || { held: 0, settled: 0 };
      if (hold.status === 'held') sums.held += hold.amountMinor;
      if (hold.status === 'settled') sums.settled += hold.amountMinor;
      byPrincipal.set(hold.principalId, sums);
    }
    for (const balance of balances) {
      const sums = byPrincipal.get(balance.id) || { held: 0, settled: 0 };
      if (sums.held !== balance.heldMinor) problems.push(`balance ${balance.id} holds ${sums.held} in held holds, cached ${balance.heldMinor}`);
      if (sums.settled !== balance.settledMinor) problems.push(`balance ${balance.id} settled ${sums.settled} in holds, cached ${balance.settledMinor}`);
    }
    for (const principalId of byPrincipal.keys()) if (!principals.has(principalId)) problems.push(`holds for ${principalId} have no balance`);
  }
  return { balanced: problems.length === 0, accounts, problems };
}

module.exports = { TEST_BALANCE_GRANT_MINOR, CURRENCY, account, postings, reconcile, principalTotals, availableMinor };
