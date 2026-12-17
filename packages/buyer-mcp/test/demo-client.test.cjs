'use strict';
// WS5's Claude-like demo client (scripts/demo-client.cjs) against a real local Relay
// with Relay's reference sellers running in-process (integration step 4). It proves:
// - every scenario (smoke, happy, walk-away, over-cap) completes, reading only tool results;
// - the CLI's person set-up opens the $200 test balance and creates the mandate.
// The assertion-heavy version of the same story is services/poc-api/test/agent-buying-demo.test.cjs.
const test = require('node:test');
const assert = require('node:assert/strict');
const { connectWithSession } = require('../src/client.cjs');
const { runDemo, setUpPerson } = require('../scripts/demo-client.cjs');
const { freePort } = require('./helpers/local-relay.cjs');
const { startAgentBuying } = require('../../../services/poc-api/test/helpers/agent-buying-flow.cjs');

test('the demo client runs every scenario end to end against the reference sellers', { timeout: 120000 }, async t => {
  const relay = await startAgentBuying(t, { port: await freePort() });
  // The sellers run their own loops, as `npm run sellers:local` does.
  const loops = relay.runtimes.map(item => item.runtime.run());
  t.after(async () => { for (const item of relay.runtimes) item.runtime.stop(); await Promise.all(loops); });

  const { session, mandateId, person } = await setUpPerson({ origin: relay.origin });
  const { tokens } = await connectWithSession({ origin: relay.origin, session, mandateId });
  const lines = [];
  const reports = await runDemo({ origin: relay.origin, token: tokens.access_token, scenario: 'all', person, log: line => lines.push(line), pollMs: 20, waitMs: 30000 });
  assert.deepEqual(reports.map(report => [report.scenario, report.status, report.reason || '']), [
    ['smoke', 'completed', ''], ['happy', 'completed', ''], ['walk-away', 'completed', ''], ['over-cap', 'completed', '']], lines.join('\n'));

  const [smoke, happy, walkAway, overCap] = reports;
  assert.deepEqual(smoke.steps.map(step => step.step), ['initialize', 'tools/list', 'get_mandate', 'search_agents', 'request_quotes', 'get_job', 'list_offers', 'cancel_job']);
  assert.match(smoke.steps.at(-1).summary, /cancelled/);
  assert.ok(happy.steps.some(step => step.step === 'counter_offer' && step.ok));
  assert.ok(happy.steps.some(step => step.step === 'accept_delivery' && step.ok));
  assert.ok(walkAway.steps.some(step => step.step === 'walk away' && step.ok));
  assert.ok(overCap.steps.some(step => step.step === 'person:approve' && step.ok), 'the person approved the over-cap hire');
  // $22 (happy) + $18 (walk-away) + $40 (over-cap, approved) of test money spent; $120 left.
  const balance = await session.call('/api/balance');
  assert.deepEqual([balance.json.availableMinor, balance.json.heldMinor, balance.json.settledMinor], [12000, 0, 8000]);
  assert.equal((await relay.ledger()).balanced, true);
});

test('the CLI person set-up opens the test balance and creates the mandate', async t => {
  const relay = await startAgentBuying(t, { port: await freePort(), sellers: [] });
  const logged = [];
  const { session, mandateId } = await setUpPerson({ origin: relay.origin, log: line => logged.push(line) });
  assert.equal((await session.call('/api/balance')).json.availableMinor, 20000);
  const mandate = (await session.call(`/api/mandates/${mandateId}`)).json;
  assert.deepEqual([mandate.totalMinor, mandate.perHireCapMinor, mandate.categories, mandate.acceptBy], [10000, 2500, ['data-research'], 'ai']);
  assert.ok(logged.some(line => /test balance \(\$200\.00 available, test money\)/.test(line)), logged.join('\n'));
});
