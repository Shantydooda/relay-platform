'use strict';
// The end-to-end harness for agents hiring agents (build contract §10 INTEGRATION,
// step 3): a real Relay on 127.0.0.1 (in-memory SQLite, local identity, a clock
// the test controls), Relay's reference sellers in-process on the real supplier
// SDK, a person acting only through the web app's cookie routes, and an AI that
// reaches Relay only through POST /mcp with a bearer token from the full OAuth
// flow (discovery from the 401, dynamic registration, PKCE S256, consent, code
// exchange). Nothing on the buyer side reads the database.
const { randomUUID } = require('node:crypto');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { openDatabase } = require('../../src/database.cjs');
const { createUnifiedLocalStore } = require('../../src/unified-store.cjs');
const { createApp } = require('../../src/app.cjs');
const { setupReferenceSellers } = require('../../../reference-sellers/src/local-setup.cjs');
const { SELLERS } = require('../../../reference-sellers/src/catalog.cjs');
const { createMcpClient, createSession, connectWithSession } = require('../../../../packages/buyer-mcp/src/client.cjs');
const { reconcile } = require('../../../../packages/domain/src/ledger.cjs');

const MINUTE = 60000;

// The messy lead list the demo cleans (a real CSV with duplicates and mixed formats).
const DEMO_CSV = [
  'Company,Contact,Email,Phone,Country',
  'Acme Corp ,Jane Doe,JANE@ACME.COM,(555) 010-1234,usa',
  'acme corp,Jane Doe,jane@acme.com,555-010-1234,USA',
  'Globex,  John Smith,john.smith@globex.example,+1 555 010 9876,United States',
  'Initech,Peter Gibbons,peter@initech.example,,us',
  'Umbrella Co,Alice Abernathy,alice@umbrella.example,555.010.4444,U.S.',
].join('\n') + '\n';

function createClock(start = Date.now()) {
  let offset = 0;
  // Real time plus whatever the test skipped forward, so it never runs backwards.
  return { now: () => start + (Date.now() - start) + offset, advance: ms => { offset += ms; } };
}

async function startAgentBuying(t, { port, sellers = SELLERS, clock = createClock() } = {}) {
  const authDb = openDatabase(':memory:'), applicationDb = new DatabaseSync(':memory:');
  const store = await createUnifiedLocalStore({ authDb, applicationDb, localExecution: true, now: clock.now });
  const origin = `http://127.0.0.1:${port}`;
  const server = createApp({ store, origin, logger: { error: () => {} } });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  const dir = mkdtempSync(join(tmpdir(), 'relay-aha-'));
  t.after(async () => {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    authDb.close(); applicationDb.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // Relay's reference sellers, set up over HTTP exactly as `npm run sellers:local` does.
  const runtimes = await setupReferenceSellers({ origin, statePath: join(dir, 'sellers.json'), sellers, now: clock.now, pollMs: 50 });
  const seller = key => runtimes.find(item => item.key === key);
  async function tickSellers() { for (const item of runtimes) await item.runtime.tick(); }

  // ---- The person: cookie routes only ----
  async function person({ name = 'Demo principal' } = {}) {
    const session = createSession(origin);
    const me = await session.signUp({ name, email: `principal-${randomUUID().slice(0, 8)}@example.test`, password: `Local QA ${randomUUID()}` });
    const personal = me.memberships.find(item => item.role === 'owner' && !item.company).id;
    async function call(path, { method, body, expect } = {}) {
      const response = await session.call(path, { method: method || (body === undefined ? 'GET' : 'POST'), body });
      if (expect !== undefined && response.status !== expect) throw new Error(`${method || 'GET'} ${path} answered ${response.status}: ${JSON.stringify(response.json)}`);
      return response;
    }
    const json = async (path, options = {}) => (await call(path, { expect: options.expect ?? 200, ...options })).json;
    const mandateBody = fields => ({ name: 'Demo: data research', totalMinor: 10000, perHireCapMinor: 2500, categories: ['data-research'],
      expiresAt: clock.now() + 7 * 24 * 60 * MINUTE, acceptBy: 'ai', revisionsWithoutAsking: true, tenantId: personal, ...fields });
    const api = {
      session, me, personal, call, json,
      openBalance: () => json('/api/balance/open', { method: 'POST', body: {} }),
      balance: () => json('/api/balance'),
      createMandate: fields => json('/api/mandates', { method: 'POST', body: mandateBody(fields), expect: 201 }),
      mandate: id => json(`/api/mandates/${id}`),
      async setMandateStatus(id, status) {
        const current = await api.mandate(id);
        return json(`/api/mandates/${id}/status`, { method: 'POST', body: { status, expectedVersion: current.version } });
      },
      approvals: (status = 'pending') => json(`/api/mandate-approvals?status=${status}`),
      async decide(approvalId, decision) {
        const all = await json('/api/mandate-approvals');
        const approval = all.find(item => item.id === approvalId);
        if (!approval) throw new Error(`No approval ${approvalId}.`);
        return json(`/api/mandate-approvals/${approvalId}`, { method: 'POST', body: { decision, expectedVersion: approval.version } });
      },
      receipt: taskId => json(`/api/tasks/${taskId}/receipt`),
      activity: () => json('/api/ai-activity'),
      connections: async () => (await json('/api/agent-connections')).connections,
      async disconnect(connectionId) {
        const connection = (await api.connections()).find(item => item.id === connectionId);
        return json(`/api/agent-connections/${connectionId}/revoke`, { method: 'POST', body: { expectedVersion: connection.version } });
      },
      task: async taskId => (await json(`/api/tasks/${taskId}`)).task,
      async cancelOnWeb(taskId) {
        const task = await api.task(taskId);
        return json(`/api/tasks/${taskId}/cancel-execution`, { method: 'POST', body: { expectedVersion: task.version, reason: 'Cancelled by the person on the web.' } });
      },
      // The AI's MCP side, connected to one of this person's mandates through the full OAuth flow.
      async connectAi(mandateId, { replaceConnection = false, clientName = 'Claude (demo test)' } = {}) {
        const connected = await connectWithSession({ origin, session, mandateId, replaceConnection, clientName });
        return createAi(connected.tokens.access_token, connected.clientId);
      },
    };
    return api;
  }

  // ---- The AI: POST /mcp only ----
  function createAi(token, clientId) {
    let current = token;
    const client = createMcpClient({ url: `${origin}/mcp`, getToken: async () => current, clientInfo: { name: 'agent-buying-demo-test', version: '1.0.0' } });
    // One tool call as the model sees it: { isError, data (structuredContent), text (summary line) }.
    async function tool(name, args = {}) {
      const result = await client.callTool(name, args);
      return { isError: result.isError === true, data: result.structuredContent || {}, text: result.content?.[0]?.text || '' };
    }
    // A tool that must succeed.
    async function ok(name, args) {
      const result = await tool(name, args);
      if (result.isError) throw new Error(`${name} refused: ${result.data.code}: ${result.data.message}`);
      return result.data;
    }
    // Poll a read tool, ticking the sellers between calls, until `test` holds.
    async function until(name, args, test, { attempts = 60, label = name } = {}) {
      for (let attempt = 0; attempt < attempts; attempt++) {
        const data = await ok(name, args);
        if (test(data)) return data;
        await tickSellers();
      }
      throw new Error(`Timed out waiting for ${label}.`);
    }
    return { client, token: () => current, setToken: value => { current = value; }, clientId, tool, ok, until,
      initialize: () => client.initialize(), rpc: (method, params) => client.post({ jsonrpc: '2.0', id: randomUUID(), method, params }) };
  }

  // ---- Invariants, read straight from storage (never by the AI) ----
  async function ledger() {
    return store.repository.read(async repo => {
      const scan = async kind => {
        const rows = [];
        for (let after = ''; ;) {
          const page = await repo.scan(kind, { after, limit: 100 });
          rows.push(...page);
          if (page.length < 100) return rows;
          after = page.at(-1).id;
        }
      };
      const entries = await scan('ledger-entry'), balances = await scan('buyer-balance'), holds = await scan('balance-hold');
      return { ...reconcile(entries, balances, holds), entries, balances, holds };
    });
  }

  return { store, origin, port, clock, runtimes, seller, tickSellers, person, createAi, ledger, MINUTE };
}

const offerFrom = (list, offerId) => (list.offers || []).find(item => item.offerId === offerId);
const liveOffers = list => (list.offers || []).filter(item => item.state === 'live');

module.exports = { startAgentBuying, createClock, DEMO_CSV, MINUTE, offerFrom, liveOffers };
