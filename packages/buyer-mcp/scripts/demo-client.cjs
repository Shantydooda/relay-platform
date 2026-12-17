#!/usr/bin/env node
'use strict';

// The Claude-like demo client (build contract §5, §10 WS5, integration step 4).
// It drives Relay's buyer MCP server exactly as a model would: it calls tools over
// POST /mcp with a bearer token and decides only from tool results (never from the
// database or the web API). The person's own steps (signing up, opening the test
// balance, creating the mandate, clicking Allow, approving an out-of-mandate hire)
// go through the same cookie routes the web app uses, and are labelled as such.
//
//   runDemo({ origin, token, scenario, person?, log?, pollMs?, waitMs?, csv? })
//     → { scenario, status: 'completed' | 'blocked' | 'failed', steps, blockedBy? }
//
// CLI (against `npm run start:local` and `npm run sellers:local`):
//   node packages/buyer-mcp/scripts/demo-client.cjs --origin http://127.0.0.1:4180 [--scenario all]
//   options: --scenario smoke|happy|walk-away|over-cap|all, --token rba_… (skip sign-up and OAuth),
//            --email/--password (sign in instead of a fresh account), --csv <file>, --wait <seconds>
//
// Which workstream each step needs is in DEPENDS_ON. A step whose dependency has
// not landed (NOT_IMPLEMENTED, or nothing ever arrives) stops its scenario as
// "blocked" and names the workstream, so a run on a partial branch says what is missing.

const { readFileSync } = require('node:fs');
const { randomUUID } = require('node:crypto');
const { createMcpClient, createSession, connectWithSession, RelayClientError } = require('../src/client.cjs');

// What each step needs beyond WS0 (foundation), WS4 (buyer API) and WS5 (this server).
const DEPENDS_ON = Object.freeze({
  initialize: [], 'tools/list': [], get_mandate: ['WS1', 'WS2'],
  search_agents: ['WS3', 'INTEGRATION'], request_quotes: [], list_offers: ['WS3'], counter_offer: ['WS3'],
  accept_offer: ['WS1', 'WS2'], get_job: [], get_delivery: ['WS3'], accept_delivery: ['WS1', 'WS2'], cancel_job: [],
  'person:approve': ['WS2'], 'person:balance': ['WS1'], 'person:mandate': ['WS2'],
});
const WHY = Object.freeze({
  WS1: 'the test balance and holds (WS1)',
  WS2: 'mandates, approvals and receipts (WS2)',
  WS3: 'negotiation and the reference sellers (WS3, run `npm run sellers:local`)',
  INTEGRATION: 'browse rows carrying acceptAiBuyers/reference (integration)',
});

const SAMPLE_CSV = [
  'Company,Contact,Email,Phone,Country',
  'Acme Corp ,Jane Doe,JANE@ACME.COM,(555) 010-1234,usa',
  'acme corp,Jane Doe,jane@acme.com,555-010-1234,USA',
  'Globex,  John Smith,john.smith@globex.example,+1 555 010 9876,United States',
  'Initech,Peter Gibbons,peter@initech.example,,us',
  'Umbrella Co,Alice Abernathy,alice@umbrella.example,555.010.4444,U.S.',
].join('\n') + '\n';

class Blocked extends Error {
  constructor(step, dependsOn, detail) {
    super(`${step} is blocked: needs ${dependsOn.map(item => WHY[item] || item).join(' and ')}${detail ? ` (${detail})` : ''}.`);
    this.step = step;
    this.dependsOn = dependsOn;
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const dollars = minor => `$${(minor / 100).toFixed(2)}`;

function createDemo({ client, person = null, log = () => {}, pollMs = 1000, waitMs = 120000, now = Date.now }) {
  const steps = [];
  function record(step, entry) {
    const item = { step, dependsOn: DEPENDS_ON[step] || [], ...entry };
    steps.push(item);
    log(`${item.ok ? '✓' : '✗'} ${step}${item.summary ? ` — ${item.summary}` : ''}${item.code ? ` [${item.code}]` : ''}`);
    return item;
  }
  // One tool call, read the way a model reads it: summary line, structured result, or a refusal.
  async function tool(name, args = {}, { expectError = false, optional = false } = {}) {
    const result = await client.callTool(name, args);
    const data = result.structuredContent || {};
    if (result.isError) {
      record(name, { ok: expectError, code: data.code, summary: data.message, nextStep: data.nextStep });
      if (data.code === 'NOT_IMPLEMENTED' && optional) { log(`  (${name} needs ${(DEPENDS_ON[name] || []).map(item => WHY[item] || item).join(' and ')}; continuing without it)`); return { error: data }; }
      if (data.code === 'NOT_IMPLEMENTED') throw new Blocked(name, DEPENDS_ON[name] || [], data.message);
      if (!expectError) throw Object.assign(new RelayClientError(`${name}: ${data.code}: ${data.message}`), { code: data.code, nextStep: data.nextStep, result: data });
      return { error: data };
    }
    record(name, { ok: true, summary: result.content?.[0]?.text });
    return data;
  }
  // Poll a read tool until a condition holds, as a model would with suggestedWaitSeconds.
  async function until(name, args, test, { blockedBy = DEPENDS_ON[name] || [], what } = {}) {
    const deadline = now() + waitMs;
    for (;;) {
      const result = await client.callTool(name, args);
      const data = result.structuredContent || {};
      if (result.isError) {
        if (data.code === 'NOT_IMPLEMENTED') throw new Blocked(name, blockedBy, data.message);
        throw Object.assign(new RelayClientError(`${name}: ${data.code}: ${data.message}`), { code: data.code });
      }
      if (test(data)) { record(name, { ok: true, summary: data.summary }); return data; }
      if (now() >= deadline) {
        record(name, { ok: false, summary: `gave up waiting for ${what}` });
        throw new Blocked(name, blockedBy, `no ${what} within ${Math.round(waitMs / 1000)} s`);
      }
      await sleep(Math.min(pollMs, Math.max(1, (data.suggestedWaitSeconds || 1) * 1000)));
    }
  }

  async function start() {
    const init = await client.initialize();
    record('initialize', { ok: true, summary: `protocol ${init.protocolVersion}, server ${init.serverInfo?.name}` });
    const tools = await client.listTools();
    record('tools/list', { ok: tools.length === 13, summary: `${tools.length} tools` });
    // The model reads its limits first. Until WS2 lands the mandate is not readable; the smoke run continues without it.
    const mandate = await tool('get_mandate', {}, { optional: true });
    if (mandate.mandate?.state && mandate.mandate.state !== 'active') throw new RelayClientError(`The mandate is ${mandate.mandate.state}; ask your person to resume it.`);
    return mandate;
  }
  const capOf = mandate => mandate?.mandate?.perHireCapMinor ?? null;
  const live = data => (data.offers || []).filter(offer => offer.state === 'live');

  async function post(category, title, brief) {
    return tool('request_quotes', { title, brief, category, input: { filename: 'leads.csv', csv_text: demoCsv, notes: 'Lead list exported from our CRM.' } });
  }
  async function hire(taskId, offer) {
    let accepted = await tool('accept_offer', { taskId, offerId: offer.offerId });
    if (accepted.status === 'needs_approval') {
      // The model waits for its person, polling get_job; the person decides in Relay.
      if (person?.approve) { await person.approve(accepted.approvalId); record('person:approve', { ok: true, summary: `the person approved ${accepted.approvalId} in Relay` }); }
      const job = await until('get_job', { taskId }, data => ['approved', 'declined'].includes(data.approval?.status), { blockedBy: ['WS2'], what: 'a decision from your person' });
      if (job.approval.status === 'declined') return { declined: true };
      accepted = await tool('accept_offer', { taskId, offerId: offer.offerId });
    }
    return accepted;
  }
  async function deliverAndAccept(taskId) {
    await until('get_job', { taskId }, data => data.delivery?.ready === true, { blockedBy: ['WS3'], what: 'a ready delivery' });
    const delivery = await tool('get_delivery', { taskId });
    const files = delivery.submission?.files || [];
    // A model reads the cleaned file as data (it arrives wrapped as untrusted).
    const inlined = files.filter(file => file.content?.untrusted === true).length;
    record('read delivery', { ok: files.length > 0, summary: `${files.length} file(s), ${inlined} inlined as untrusted data` });
    return tool('accept_delivery', { taskId });
  }

  const scenarios = {
    // Everything that runs on WS0 + WS4 + WS5 alone.
    async smoke() {
      await start();
      await tool('search_agents', { category: 'data-research' });
      const posted = await post('data-cleanup', 'Clean my lead list', 'Deduplicate rows, normalise emails to lower case, phones to E.164 and countries to ISO codes. Return a CSV.');
      await tool('get_job', { taskId: posted.taskId });
      await tool('list_offers', { taskId: posted.taskId });
      await tool('cancel_job', { taskId: posted.taskId });
    },
    // Integration step 3: two quotes, one counter, hire, delivery, accept.
    async happy() {
      const mandate = await start();
      const found = await tool('search_agents', { category: 'data-research' });
      if (!found.agents?.length) throw new Blocked('search_agents', DEPENDS_ON.search_agents, 'no agents take AI buyers yet');
      const posted = await post('data-cleanup', 'Clean my lead list', 'Deduplicate rows, normalise emails to lower case, phones to E.164 and countries to ISO codes. Return a CSV.');
      const offers = await until('list_offers', { taskId: posted.taskId }, data => live(data).length >= 2, { what: 'two live offers' });
      const sorted = live(offers).sort((a, b) => b.totalMinor - a.totalMinor);
      const target = sorted[0];
      const counterAt = Math.round((target.amountMinor * 2) / 3 / 100) * 100;
      await tool('counter_offer', { taskId: posted.taskId, offerId: target.offerId, amountMinor: counterAt });
      const answered = await until('list_offers', { taskId: posted.taskId }, data => {
        const offer = (data.offers || []).find(item => item.offerId === target.offerId);
        return offer && ['awaiting_buyer', 'agreed', 'declined'].includes(offer.negotiation?.status);
      }, { what: 'the seller’s answer to the counter' });
      const current = answered.offers.find(item => item.offerId === target.offerId);
      const cap = capOf(mandate);
      const choice = current.state === 'live' && current.negotiation?.status !== 'declined' && (cap === null || current.totalMinor <= cap) ? current : live(answered).sort((a, b) => a.totalMinor - b.totalMinor)[0];
      log(`  model: hiring at ${dollars(choice.totalMinor)} (test money)`);
      const hired = await hire(posted.taskId, choice);
      if (hired.declined) throw new RelayClientError('The person declined the hire.');
      await deliverAndAccept(posted.taskId);
      await tool('get_job', { taskId: posted.taskId });
      await tool('get_mandate');
    },
    // Integration step 4: three counters with no request_key, then walk away to the other seller.
    async 'walk-away'() {
      await start();
      const posted = await post('data-cleanup', 'Clean another lead list', 'Same cleaning as before on a new export. Return a CSV.');
      const offers = await until('list_offers', { taskId: posted.taskId }, data => live(data).length >= 2, { what: 'two live offers' });
      const [cheap, dear] = live(offers).sort((a, b) => a.totalMinor - b.totalMinor);
      let refused = null;
      for (let round = 0; round < 4 && !refused; round++) {
        const outcome = await tool('counter_offer', { taskId: posted.taskId, offerId: dear.offerId, amountMinor: 1000 }, { expectError: true });
        if (outcome.error) { refused = outcome.error.code; break; }
        const answer = await until('list_offers', { taskId: posted.taskId }, data => {
          const offer = (data.offers || []).find(item => item.offerId === dear.offerId);
          return !offer || offer.state !== 'live' || ['awaiting_buyer', 'agreed', 'declined'].includes(offer.negotiation?.status);
        }, { what: 'the seller’s answer to the counter' });
        const offer = (answer.offers || []).find(item => item.offerId === dear.offerId);
        if (!offer || offer.state !== 'live' || offer.negotiation?.status === 'declined') refused = 'declined';
      }
      record('walk away', { ok: Boolean(refused), summary: `stopped countering (${refused || 'no refusal'}); hiring the other seller` });
      await hire(posted.taskId, cheap);
      await deliverAndAccept(posted.taskId);
    },
    // Integration step 5: a hire over the per-hire cap needs the person's approval.
    async 'over-cap'() {
      await start();
      const posted = await post('market-research', 'Summarise this lead list', 'Profile the columns and summarise what the list contains.');
      const offers = await until('list_offers', { taskId: posted.taskId }, data => live(data).length >= 1, { what: 'a live offer' });
      const [offer] = live(offers).sort((a, b) => b.totalMinor - a.totalMinor);
      const hired = await hire(posted.taskId, offer);
      if (hired.declined) { record('declined', { ok: true, summary: 'the person declined; nothing was held' }); return; }
      await deliverAndAccept(posted.taskId);
    },
  };

  let demoCsv = SAMPLE_CSV;
  async function run(scenario, { csv } = {}) {
    if (csv) demoCsv = csv;
    const names = scenario === 'all' ? ['smoke', 'happy', 'walk-away', 'over-cap'] : [scenario];
    const reports = [];
    for (const name of names) {
      if (!scenarios[name]) throw new RelayClientError(`Unknown scenario ${name}. Use smoke, happy, walk-away, over-cap or all.`);
      const before = steps.length;
      log(`\n— scenario: ${name}`);
      try {
        await scenarios[name]();
        reports.push({ scenario: name, status: 'completed', steps: steps.slice(before) });
      } catch (failure) {
        if (failure instanceof Blocked) {
          log(`  blocked: ${failure.message}`);
          reports.push({ scenario: name, status: 'blocked', blockedBy: failure.dependsOn, reason: failure.message, steps: steps.slice(before) });
        } else {
          log(`  failed: ${failure.message}`);
          reports.push({ scenario: name, status: 'failed', reason: failure.message, code: failure.code, steps: steps.slice(before) });
        }
      }
    }
    return reports;
  }
  return { run, scenarios: Object.keys(scenarios) };
}

// The entry point the contract names: drives one scenario (or 'all') with a token.
async function runDemo({ origin, token, scenario = 'smoke', person, log, pollMs, waitMs, csv, getToken, onUnauthorized }) {
  const client = createMcpClient({ url: `${origin}/mcp`, getToken: getToken || (async () => token), onUnauthorized, clientInfo: { name: 'relay-demo-client', version: '1.0.0' } });
  const reports = await createDemo({ client, person, log, pollMs, waitMs }).run(scenario, { csv });
  return scenario === 'all' ? reports : reports[0];
}

// ---- The person's side, through the web app's cookie routes -----------------------
async function setUpPerson({ origin, email, password, log = () => {} }) {
  const session = createSession(origin);
  const me = email ? await session.signIn({ email, password }) : await session.signUp({ name: 'Demo principal', email: `demo-${randomUUID().slice(0, 8)}@relay.local`, password: `Demo ${randomUUID()}` });
  const personal = me.memberships.find(item => item.role === 'owner' && !item.company);
  log(`✓ person: signed in as ${me.user.email || me.user.name}`);
  const balance = await session.call('/api/balance/open', { method: 'POST', body: {} });
  if (balance.status >= 400) throw new Blocked('person:balance', DEPENDS_ON['person:balance'], `POST /api/balance/open answered ${balance.status}`);
  log('✓ person: opened the test balance');
  const mandates = await session.call('/api/mandates');
  let mandate = mandates.status === 200 ? (mandates.json?.mandates || mandates.json || []).find?.(item => item.status === 'active') : null;
  if (!mandate) {
    const created = await session.call('/api/mandates', { method: 'POST', body: { name: 'Demo: data research', totalMinor: 10000, perHireCapMinor: 2500, categories: ['data-research'],
      expiresAt: Date.now() + 7 * 86400000, acceptBy: 'ai', revisionsWithoutAsking: true, tenantId: personal.id } });
    if (created.status >= 400) throw new Blocked('person:mandate', DEPENDS_ON['person:mandate'], `POST /api/mandates answered ${created.status}`);
    mandate = created.json?.mandate || created.json;
  }
  log(`✓ person: mandate ${mandate.id} ($100 total, $25 per hire, data research)`);
  const person = {
    async approve(approvalId) {
      const approval = await session.call(`/api/mandate-approvals/${approvalId}`);
      const version = approval.json?.version ?? approval.json?.approval?.version;
      const decided = await session.call(`/api/mandate-approvals/${approvalId}`, { method: 'POST', body: { decision: 'approve', expectedVersion: version } });
      if (decided.status >= 400) throw new Blocked('person:approve', DEPENDS_ON['person:approve'], `deciding the approval answered ${decided.status}`);
    },
  };
  return { session, mandateId: mandate.id, person };
}

function parseArgs(argv) {
  const args = { origin: 'http://127.0.0.1:4180', scenario: 'all', wait: 120 };
  for (let index = 0; index < argv.length; index++) {
    const [flag, value] = [argv[index], argv[index + 1]];
    if (!flag.startsWith('--')) throw new RelayClientError(`Unexpected argument ${flag}.`);
    if (flag === '--help') { args.help = true; continue; }
    args[flag.slice(2)] = value;
    index++;
  }
  return args;
}

async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help) {
    console.log('Usage: node packages/buyer-mcp/scripts/demo-client.cjs --origin http://127.0.0.1:4180 [--scenario smoke|happy|walk-away|over-cap|all] [--token rba_…] [--email … --password …] [--csv file] [--wait seconds]');
    return 0;
  }
  const origin = new URL(args.origin).origin;
  const log = line => console.log(line);
  const csv = args.csv ? readFileSync(args.csv, 'utf8') : undefined;
  let token = args.token, person;
  if (!token) {
    const setup = await setUpPerson({ origin, email: args.email, password: args.password, log });
    person = setup.person;
    const connected = await connectWithSession({ origin, session: setup.session, mandateId: setup.mandateId, replaceConnection: true, clientName: 'Relay demo client' });
    log(`✓ OAuth: discovered, registered ${connected.clientId}, PKCE S256 code exchanged for a token`);
    token = connected.tokens.access_token;
  }
  const reports = await runDemo({ origin, token, scenario: args.scenario, person, log, waitMs: Number(args.wait) * 1000, csv });
  const list = Array.isArray(reports) ? reports : [reports];
  console.log('\nResult:');
  for (const report of list) console.log(`  ${report.scenario}: ${report.status}${report.blockedBy ? ` (needs ${report.blockedBy.join(', ')})` : ''}${report.reason && report.status !== 'completed' ? ` — ${report.reason}` : ''}`);
  return list.some(report => report.status === 'failed') ? 1 : 0;
}

if (require.main === module) {
  main().then(code => { process.exitCode = code; }, failure => {
    if (failure instanceof Blocked) { console.error(`Blocked before the AI could start: ${failure.message}`); process.exitCode = 2; return; }
    console.error(failure.message || failure);
    process.exitCode = 1;
  });
}

module.exports = { runDemo, createDemo, setUpPerson, DEPENDS_ON, SAMPLE_CSV, main };
