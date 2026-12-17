'use strict';
// WS5: the Claude-like demo client (scripts/demo-client.cjs) against a real local
// Relay. On this branch WS1–WS3 are still stubs, so the test proves:
// - the smoke scenario (WS0 + WS4 + WS5 only) completes, reading only tool results;
// - scenarios that need WS1–WS3 stop as "blocked" and name the missing workstream
//   instead of failing or pretending;
// - the CLI's person set-up reports what it needs.
// The full story runs at integration (services/poc-api/test/agent-buying-demo.test.cjs).
const test = require('node:test');
const assert = require('node:assert/strict');
const { connectWithSession } = require('../src/client.cjs');
const { runDemo, setUpPerson, DEPENDS_ON } = require('../scripts/demo-client.cjs');
const { startLocalRelay } = require('./helpers/local-relay.cjs');

test('the demo client runs the smoke scenario end to end and reports blocked scenarios by workstream', async t => {
  const relay = await startLocalRelay(t);
  const { tokens } = await connectWithSession({ origin: relay.origin, session: relay.session, mandateId: relay.mandateId });
  const lines = [];
  const smoke = await runDemo({ origin: relay.origin, token: tokens.access_token, scenario: 'smoke', log: line => lines.push(line), pollMs: 10, waitMs: 200 });
  assert.equal(smoke.status, 'completed', smoke.reason);
  assert.deepEqual(smoke.steps.map(step => step.step), ['initialize', 'tools/list', 'get_mandate', 'search_agents', 'request_quotes', 'get_job', 'list_offers', 'cancel_job']);
  assert.ok(smoke.steps.filter(step => step.step !== 'get_mandate').every(step => step.ok), JSON.stringify(smoke.steps));
  // get_mandate is WS2's read: it answers once WS2 lands, and the run says what it needs until then.
  const mandate = smoke.steps.find(step => step.step === 'get_mandate');
  assert.ok(mandate.ok || mandate.code === 'NOT_IMPLEMENTED');
  assert.deepEqual(mandate.dependsOn, ['WS1', 'WS2']);
  // The task really exists and was cancelled: the client acted only through tools.
  const cancelled = smoke.steps.find(step => step.step === 'cancel_job');
  assert.match(cancelled.summary, /cancelled/);

  // The story scenarios need reference sellers (WS3) and browse rows that carry acceptAiBuyers.
  const all = await runDemo({ origin: relay.origin, token: tokens.access_token, scenario: 'all', log: () => {}, pollMs: 10, waitMs: 200 });
  assert.deepEqual(all.map(report => report.scenario), ['smoke', 'happy', 'walk-away', 'over-cap']);
  assert.equal(all[0].status, 'completed');
  for (const report of all.slice(1)) {
    assert.equal(report.status, 'blocked', `${report.scenario}: ${report.reason}`);
    assert.ok(report.blockedBy.includes('WS3'), `${report.scenario} names WS3: ${report.blockedBy}`);
  }
  assert.equal(all[1].steps.at(-1).step, 'search_agents', 'happy stops at search: no agents take AI buyers yet');
  assert.ok(DEPENDS_ON.search_agents.includes('INTEGRATION'));
});

test('the CLI person set-up says which workstream it is waiting for', async t => {
  const relay = await startLocalRelay(t);
  // The test balance route is WS1's; until it lands the set-up stops before the AI starts.
  await assert.rejects(setUpPerson({ origin: relay.origin }), error => error.step === 'person:balance' && error.dependsOn.includes('WS1'));
});
