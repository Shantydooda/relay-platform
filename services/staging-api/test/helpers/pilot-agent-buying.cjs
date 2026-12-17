'use strict';
// Build contract §11: agents hiring agents on the hosted pilot's managed adapter,
// end to end. The server runs in managed-pilot mode at the pilot's HTTPS origin
// behind a shim that delivers requests the way Render's proxy does. The reference
// sellers are set up through the hosted setup path (sign in to an existing
// account; `npm run sellers:pilot-setup`) and run in-process as supervised workers,
// as on the pilot. The buyer side is WS5's demo client over /mcp only, after the
// full OAuth discovery, registration and PKCE flow. Shared by the SQLite run in
// `npm test` and the native PostgreSQL run in `npm run test:postgres`.
const assert = require('node:assert/strict');
const { randomUUID, randomBytes } = require('node:crypto');
const { mkdtempSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { createUnifiedManagedStore } = require('../../src/unified-managed.cjs');
const { createApp } = require('../../../poc-api/src/app.cjs');
const { startReferenceSellers } = require('../../../pilot-api/src/composition.cjs');
const { agentBuyingConfig } = require('../../../pilot-api/src/config.cjs');
const { setupReferenceSellers } = require('../../../reference-sellers/src/local-setup.cjs');
const { renderSettings } = require('../../../reference-sellers/scripts/pilot-setup.cjs');
const { installHostedFetch } = require('./hosted-fetch.cjs');
const { runDemo, setUpPerson } = require('../../../../packages/buyer-mcp/scripts/demo-client.cjs');
const { connectWithSession, createMcpClient } = require('../../../../packages/buyer-mcp/src/client.cjs');

async function runHostedAgentBuying(t, { repository, origin = 'https://relay-pilot-e2e.onrender.com' }) {
  const ORIGIN = origin;
  const database = { repository };
  const echo = process.env.RELAY_E2E_LOG === '1' ? line => console.error(line) : () => {};
  const users = {
    buyer: { id: randomUUID(), email: 'partner@pilot.test', name: 'Pat Partner', workspace: 'buyer' },
    sellers: { id: randomUUID(), email: 'reference-sellers@pilot.test', name: 'Relay reference sellers', workspace: 'builder' },
  };
  const sessions = new Map();
  const byEmail = email => Object.values(users).find(user => user.email === email);
  const provider = {
    limit: async () => {}, eligibleEmail: async email => !!byEmail(email),
    signIn: async email => (byEmail(email) ? { data: { session: { access_token: email, expires_at: Math.floor(Date.now() / 1000) + 3600 } } } : { error: { status: 400 } }),
    identity: async access => { const user = byEmail(access); return { data: { user: user && { id: user.id, email: user.email, email_confirmed_at: new Date().toISOString() } } }; },
    bootstrap: async () => {}, profile: async (access) => ({ name: byEmail(access).name, workspace: byEmail(access).workspace }),
    memberships: async () => assert.fail('must use the membership authority'),
    saveSession: async row => sessions.set(row.token_hash, { ...row }), session: async hash => sessions.get(hash),
    deleteSession: async hash => sessions.delete(hash), touchSession: async () => {},
  };
  // The same switches the pilot's config.cjs produces from its environment.
  const switches = agentBuyingConfig({ RELAY_PILOT_TEST_BALANCE: 'enabled', RELAY_PILOT_AGENT_BUYERS: 'enabled', RELAY_APP_ORIGIN: ORIGIN, RELAY_REFERENCE_OPERATOR_IDS: users.sellers.id });
  const composition = createUnifiedManagedStore({ provider, sessionKey: randomBytes(32), repository: database.repository,
    applicationOptions: { localExecution: false, pilotConnections: true, pilotTestBalance: switches.testBalance, pilotAgentBuyers: switches.agentBuyers,
      isReferenceOperator: id => switches.referenceOperatorIds.includes(id) } });
  for (const user of Object.values(users)) {
    await composition.access.apply({ userId: user.id, revision: 1, expiresAt: Date.now() + 300000, memberships: [{ id: randomUUID(), role: 'owner', company: false, accessEpoch: 1 }] });
  }
  const server = createApp({ origin: ORIGIN, mode: 'managed-pilot', store: composition.store, trustProxy: true });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
  const fetchPilot = installHostedFetch(t, { origin: ORIGIN, port: server.address().port });

  // The operator's one-time setup (npm run sellers:pilot-setup), through the public API.
  const stateDirectory = mkdtempSync(join(tmpdir(), 'relay-pilot-sellers-'));
  t.after(() => rmSync(stateDirectory, { recursive: true, force: true }));
  const setup = await setupReferenceSellers({ origin: ORIGIN, statePath: join(stateDirectory, 'state.json'), account: { email: users.sellers.email, password: 'fixture' }, fetchImpl: fetchPilot, pollMs: 100 });
  setup.forEach(item => item.runtime.stop());
  const settings = renderSettings(setup);
  assert.equal(settings.RELAY_REFERENCE_OPERATOR_IDS, users.sellers.id);
  const pilotSellers = agentBuyingConfig({ RELAY_PILOT_TEST_BALANCE: 'enabled', RELAY_PILOT_AGENT_BUYERS: 'enabled', RELAY_APP_ORIGIN: ORIGIN,
    RELAY_PILOT_REFERENCE_SELLERS: 'enabled', ...settings }).referenceSellers;
  assert.equal(pilotSellers.sellers.length, 3);
  // In-process, supervised, at the public origin: the pilot's in-process mode.
  const workers = startReferenceSellers({ origin: ORIGIN, config: pilotSellers, fetchImpl: fetchPilot, logger: { error() {}, info() {} }, now: Date.now, intervalMs: 250,
    onEvent: (key, type, detail) => echo(`  [${key}] ${type}${detail ? ` ${detail}` : ''}`) });
  t.after(async () => { workers.forEach(worker => worker.stop()); await Promise.all(workers.map(worker => worker.done())); });

  // The person (an invited pilot user) and the Claude Code-style OAuth flow (loopback redirect).
  const log = [];
  const person = await setUpPerson({ origin: ORIGIN, email: users.buyer.email, password: 'fixture', log: line => log.push(line) });
  const connected = await connectWithSession({ origin: ORIGIN, session: person.session, mandateId: person.mandateId, replaceConnection: true, clientName: 'Claude Code' });
  assert.equal(connected.server.issuer, ORIGIN);
  assert.equal(connected.resource.resource, `${ORIGIN}/mcp`);
  const token = connected.tokens.access_token;

  // The reference agents are labelled as such, from the operator allowlist.
  const mcp = createMcpClient({ url: `${ORIGIN}/mcp`, getToken: async () => token });
  await mcp.initialize();
  const found = (await mcp.callTool('search_agents', { category: 'data-research' })).structuredContent;
  const agents = found.agents || found.results || [];
  assert.ok(agents.length >= 2, JSON.stringify(found).slice(0, 400));
  assert.ok(agents.every(agent => agent.reference === true), 'every reference agent carries the label');

  const reports = await runDemo({ origin: ORIGIN, token, scenario: 'all', person: person.person, log: line => { log.push(line); echo(line); }, pollMs: 1000, waitMs: 90000 });
  for (const report of reports) assert.equal(report.status, 'completed', `${report.scenario}: ${report.reason || ''}\n${log.slice(-15).join('\n')}`);
  assert.deepEqual(reports.map(report => report.scenario), ['smoke', 'happy', 'walk-away', 'over-cap']);

  // The money: test money only, the ledger balances, nothing was charged anywhere.
  const balance = (await person.session.call('/api/balance')).json;
  assert.equal(balance.testMoney, true);
  // $200 − $22 (happy, after the $20/$22 counter) − $18 (walk-away) − $40 (approved over-cap) = $120.
  assert.equal(balance.availableMinor, 12000, JSON.stringify(balance));
  assert.equal(balance.heldMinor ?? 0, 0, 'every hold settled');
  assert.ok(log.some(line => /\$78\.00 of \$100\.00 left/.test(line)), 'the spec’s $78 left after the $22 job');
  assert.equal(composition.store.features.unpaidExecution, false, 'general supplier execution stays off');
  assert.ok(workers.every(worker => ['healthy', 'degraded'].includes(worker.health().status)));
  return { reports, log };
}

module.exports = { runHostedAgentBuying };
