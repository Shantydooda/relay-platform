'use strict';
// The test-money ledger (build contract §2.2): pure posting builder and reconciliation.
const test = require('node:test');
const assert = require('node:assert/strict');
const { TEST_BALANCE_GRANT_MINOR, account, postings, reconcile, principalTotals, availableMinor } = require('../src/ledger.cjs');

const at = 1_800_000_000_000;
const sum = entries => entries.reduce((total, entry) => total + entry.amountMinor, 0);

test('the signup grant is $200 of test money', () => {
  assert.equal(TEST_BALANCE_GRANT_MINOR, 20000);
});

test('each kind posts the contract’s accounts and sums to zero', () => {
  const grant = postings('grant', { txId: 'grant:signup:u1', principalId: 'u1', amountMinor: 20000, createdAt: at });
  assert.deepEqual(grant.map(entry => [entry.account, entry.amountMinor]), [['relay:test_grants', -20000], ['principal:u1:available', 20000]]);
  const hold = postings('hold', { txId: 'hold:h1', principalId: 'u1', amountMinor: 2200, holdId: 'h1', taskId: 't1', mandateId: 'm1', createdAt: at });
  assert.deepEqual(hold.map(entry => [entry.account, entry.amountMinor]), [['principal:u1:available', -2200], ['principal:u1:held', 2200]]);
  const settle = postings('settle', { txId: 'settle:h1', principalId: 'u1', operatorId: 'op1', amountMinor: 2200, payoutMinor: 2000, feeMinor: 200, holdId: 'h1', createdAt: at });
  assert.deepEqual(settle.map(entry => [entry.account, entry.amountMinor]), [['principal:u1:held', -2200], ['seller:op1:earned', 2000], ['relay:fees', 200]]);
  const release = postings('release', { txId: 'release:h1', principalId: 'u1', amountMinor: 2200, holdId: 'h1', createdAt: at });
  assert.deepEqual(release.map(entry => [entry.account, entry.amountMinor]), [['principal:u1:held', -2200], ['principal:u1:available', 2200]]);
  for (const entries of [grant, hold, settle, release]) assert.equal(sum(entries), 0);
});

test('a zero fee still posts a relay:fees entry', () => {
  const settle = postings('settle', { txId: 'settle:h2', principalId: 'u1', operatorId: 'op1', amountMinor: 1800, payoutMinor: 1800, feeMinor: 0, createdAt: at });
  assert.deepEqual(settle.at(-1), { ...settle.at(-1), account: 'relay:fees', amountMinor: 0 });
  assert.equal(settle.length, 3);
});

test('entries carry document columns: id = txId:n, tenant = txId, owner = party, status = account kind', () => {
  const [debit, credit] = postings('hold', { txId: 'hold:h1', principalId: 'u1', amountMinor: 500, holdId: 'h1', taskId: 't1', mandateId: 'm1', createdAt: at });
  assert.deepEqual(debit, { id: 'hold:h1:1', ownerId: 'u1', kind: 'hold', tenantId: 'hold:h1', status: 'available', txId: 'hold:h1', account: 'principal:u1:available', amountMinor: -500, currency: 'USD', holdId: 'h1', taskId: 't1', mandateId: 'm1', createdAt: at });
  assert.equal(credit.id, 'hold:h1:2');
  assert.equal(credit.status, 'held');
  const [grants] = postings('grant', { txId: 'grant:signup:u1', principalId: 'u1', amountMinor: 1, createdAt: at });
  assert.equal(grants.ownerId, 'relay');
  assert.equal(grants.status, 'test_grants');
});

test('invalid postings are refused, never silently rounded', () => {
  const base = { txId: 'tx', principalId: 'u1', amountMinor: 100, createdAt: at };
  for (const bad of [{ amountMinor: 0 }, { amountMinor: -5 }, { amountMinor: 1.5 }, { amountMinor: 10_000_001 }, { currency: 'EUR' }, { principalId: '' }, { principalId: 'a:b' }, { txId: '' }, { createdAt: undefined }]) {
    assert.throws(() => postings('hold', { ...base, ...bad }), { code: 'INVALID_POSTING' }, JSON.stringify(bad));
  }
  assert.throws(() => postings('refund', base), { code: 'INVALID_POSTING' });
  assert.throws(() => postings('settle', { ...base, operatorId: 'op', payoutMinor: 60, feeMinor: 30 }), { code: 'INVALID_POSTING' }, 'payout + fee must equal the hold');
  assert.throws(() => postings('settle', { ...base, payoutMinor: 100, feeMinor: 0 }), { code: 'INVALID_POSTING' }, 'a settlement names the seller');
});

function scenario() {
  const entries = [
    ...postings('grant', { txId: 'grant:signup:u1', principalId: 'u1', amountMinor: 20000, createdAt: at }),
    ...postings('hold', { txId: 'hold:a', principalId: 'u1', amountMinor: 2200, holdId: 'a', createdAt: at }),
    ...postings('hold', { txId: 'hold:b', principalId: 'u1', amountMinor: 1800, holdId: 'b', createdAt: at }),
    ...postings('hold', { txId: 'hold:c', principalId: 'u1', amountMinor: 4000, holdId: 'c', createdAt: at }),
    ...postings('settle', { txId: 'settle:a', principalId: 'u1', operatorId: 'op1', amountMinor: 2200, payoutMinor: 2200, feeMinor: 0, holdId: 'a', createdAt: at }),
    ...postings('release', { txId: 'release:b', principalId: 'u1', amountMinor: 1800, holdId: 'b', createdAt: at }),
  ];
  const balance = { id: 'u1', grantedMinor: 20000, heldMinor: 4000, settledMinor: 2200 };
  const holds = [
    { id: 'a', principalId: 'u1', status: 'settled', amountMinor: 2200, payoutMinor: 2200, feeMinor: 0 },
    { id: 'b', principalId: 'u1', status: 'released', amountMinor: 1800, payoutMinor: 1800, feeMinor: 0 },
    { id: 'c', principalId: 'u1', status: 'held', amountMinor: 4000, payoutMinor: 4000, feeMinor: 0 },
  ];
  return { entries, balance, holds };
}

test('reconcile: grants − settled − held = available, to the cent', () => {
  const { entries, balance, holds } = scenario();
  assert.deepEqual(principalTotals(entries, 'u1'), { grantedMinor: 20000, heldMinor: 4000, settledMinor: 2200, availableMinor: 13800 });
  assert.equal(availableMinor(balance), 13800);
  const result = reconcile(entries, [balance], holds);
  assert.deepEqual(result.problems, []);
  assert.equal(result.balanced, true);
  assert.deepEqual(result.accounts, { [account.grants()]: -20000, [account.available('u1')]: 13800, [account.held('u1')]: 4000, [account.earned('op1')]: 2200, [account.fees()]: 0 });
});

test('reconcile finds every kind of drift', () => {
  const { entries, balance, holds } = scenario();
  const cases = {
    'a cached total that drifted': [entries, [{ ...balance, heldMinor: 4001 }], holds],
    'a one-sided transaction': [[...entries, { ...entries[0], id: 'x:1', txId: 'x' }], [balance], holds],
    'a hold the cache doesn’t know': [entries, [balance], [...holds, { id: 'd', principalId: 'u1', status: 'held', amountMinor: 1, payoutMinor: 1, feeMinor: 0 }]],
    'a settled hold that didn’t reach the cache': [entries, [{ ...balance, settledMinor: 0 }], holds],
    'entries without a balance': [entries, [], null],
    'an overdrawn principal': [[...entries, ...postings('hold', { txId: 'hold:z', principalId: 'u1', amountMinor: 14000, createdAt: at })], [{ ...balance, heldMinor: 18000 }], null],
    'a non-integer amount': [[...entries, { ...entries[0], id: 'y:1', txId: 'y', amountMinor: 0.5 }, { ...entries[1], id: 'y:2', txId: 'y', amountMinor: -0.5 }], [balance], null],
  };
  for (const [name, args] of Object.entries(cases)) {
    const result = reconcile(...args);
    assert.equal(result.balanced, false, name);
    assert.ok(result.problems.length > 0, name);
  }
});

test('an empty ledger is balanced', () => {
  assert.deepEqual(reconcile([], [], []), { balanced: true, accounts: {}, problems: [] });
});
