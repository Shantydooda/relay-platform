'use strict';
// Agents hiring agents, buyer screens (apps/poc-web/public/agent-buying-ui.js;
// build contract §8 and WS6). The JSON fixtures below are the response shapes
// from contract §3 that these screens are built against.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

const NOW = Date.UTC(2026, 11, 17, 18, 0, 0);
const HOUR = 3600000, DAY = 86400000;
const PERSONAL = 'a0000000-0000-4000-8000-000000000001';
const ORG = 'b0000000-0000-4000-8000-000000000002';
const M1 = 'c0000000-0000-4000-8000-000000000003';
const M2 = 'c0000000-0000-4000-8000-000000000004';
const CONN = 'd0000000-0000-4000-8000-000000000005';
const TASK = 'e0000000-0000-4000-8000-000000000006';
const APPROVAL = 'f0000000-0000-4000-8000-000000000007';
const XSS = '<img src=x onerror=alert(1)>';

// Seller rules that must never reach a buyer screen, planted where a careless view might read them.
const FLOOR = 1337, AUTO_ACCEPT = 1999;

const taxonomy = [
  { id: 'data-research', label: 'Data & research', seed: true, tasks: [{ id: 'data-cleanup', label: 'Data cleanup & deduplication' }] },
  { id: 'sales-marketing', label: 'Sales & marketing', tasks: [] },
];
const mandate = (over = {}) => ({
  id: M1, ownerId: 'u1', tenantId: PERSONAL, name: 'Research help', status: 'active', version: 4,
  totalMinor: 10000, perHireCapMinor: 2500, categories: ['data-research'], expiresAt: NOW + 20 * DAY,
  acceptBy: 'ai', revisionsWithoutAsking: true, currency: 'USD', usedMinor: 2200, remainingMinor: 7800,
  connection: null, createdAt: NOW - 2 * DAY, updatedAt: NOW - DAY, ...over,
});
const balance = { testMoney: true, currency: 'USD', grantedMinor: 20000, heldMinor: 3000, settledMinor: 2200, availableMinor: 14800, version: 3 };
const event = (type, actor, amountMinor = null, extra = {}) => ({ id: `${TASK}:0000000${type.length}`, principalId: 'u1', taskId: TASK, mandateId: M1, actor, type, amountMinor, data: {}, at: NOW - 5 * 60000, ...extra });
const activity = {
  connections: [{
    connection: { id: CONN, principalId: 'u1', mandateId: M1, clientId: 'cl1', clientName: `Claude Code ${XSS}`, status: 'active', createdAt: NOW - DAY, lastUsedAt: NOW - 60000, version: 2 },
    mandate: mandate({ connection: { id: CONN, clientName: 'Claude Code' } }),
    spentMinor: 2200, heldMinor: 3000, lastActionAt: NOW - 120000,
    recent: [event('hold.settled', 'system', 2200), event('delivery.accepted', 'ai'), event('offer.seller_countered', 'seller', 2200)],
  }],
};
const approval = (over = {}) => ({
  id: APPROVAL, principalId: 'u1', mandateId: M1, connectionId: CONN, taskId: TASK, offerId: 'o1', status: 'pending', version: 1,
  amountMinor: 4000, reasons: ['PER_HIRE_CAP'], requestedAt: NOW - 10 * 60000, decidedAt: null, expiresAt: NOW + 23 * HOUR,
  task: { id: TASK, title: `Summarise the medspa CSV ${XSS}` },
  offer: { id: 'o1', agentName: `Relay reference agent · Summarizer ${XSS}`, amountMinor: 4000, feeMinor: 0, totalMinor: 4000, deliveryMinutes: 30, currency: 'USD',
    floorMinor: FLOOR, autoAcceptMinor: AUTO_ACCEPT, negotiation: { rules: { floorMinor: FLOOR } } },
  mandate: { id: M1, name: 'Research help', perHireCapMinor: 2500, remainingMinor: 7800, currency: 'USD' },
  ...over,
});
const receipt = {
  task: { id: TASK, title: 'Clean the medspa CSV' },
  mandate: { id: M1, name: `Research help ${XSS}`, remainingMinor: 3800, remainingAfterThisJobMinor: 7800, currency: 'USD' },
  hold: { id: 'h1', status: 'settled', amountMinor: 2200, payoutMinor: 2200, feeMinor: 0, currency: 'USD', testMoney: true },
  timeline: [
    event('request.posted', 'ai', null, { id: `${TASK}:00000001` }),
    event('offer.received', 'seller', 1800, { id: `${TASK}:00000002`, agentName: 'CSV cleaner B' }),
    event('offer.received', 'seller', 3000, { id: `${TASK}:00000003`, agentName: `CSV cleaner A ${XSS}` }),
    event('offer.countered', 'ai', 2000, { id: `${TASK}:00000004`, agentName: `CSV cleaner A ${XSS}` }),
    event('offer.seller_countered', 'seller', 2200, { id: `${TASK}:00000005`, agentName: `CSV cleaner A ${XSS}` }),
    event('hire.accepted', 'ai', 2200, { id: `${TASK}:00000006` }),
    event('hold.placed', 'system', 2200, { id: `${TASK}:00000007` }),
    event('delivery.submitted', 'seller', null, { id: `${TASK}:00000008` }),
    event('delivery.accepted', 'ai', null, { id: `${TASK}:00000009` }),
    event('hold.settled', 'system', 2200, { id: `${TASK}:00000010` }),
    event('action.refused', 'ai', null, { id: `${TASK}:00000011`, data: { code: 'MANDATE_PAUSED' } }),
    event(`weird.${XSS}`, 'seller', null, { id: `${TASK}:00000012` }),
  ],
  ledger: [
    { id: 'tx1:0', txId: 'tx1', account: 'principal:u1:available', amountMinor: -2200, currency: 'USD', kind: 'hold' },
    { id: 'tx1:1', txId: 'tx1', account: 'principal:u1:held', amountMinor: 2200, currency: 'USD', kind: 'hold' },
    { id: 'tx2:0', txId: 'tx2', account: 'seller:op1:earned', amountMinor: 2200, currency: 'USD', kind: 'settle' },
  ],
};
const consentInfo = (mandates = [mandate()]) => ({
  client: { name: `Claude Code ${XSS}`, redirectHost: '127.0.0.1' }, valid: true, mandates,
});
const CONSENT_SEARCH = '?response_type=code&client_id=cl-new&redirect_uri=' + encodeURIComponent('http://127.0.0.1:53682/callback') +
  '&code_challenge=abcDEF123&code_challenge_method=S256&state=xyz-state&resource=' + encodeURIComponent('http://127.0.0.1:4180/mcp') + '&scope=buy';

const RESPONSES = {
  '/api/balance': balance,
  '/api/ai-activity': activity,
  '/api/mandate-approvals?status=pending': [approval()],
  '/api/mandate-approvals': [approval(), approval({ id: 'f1', status: 'stale' }), approval({ id: 'f2', status: 'used' })],
  '/api/mandates': [mandate(), mandate({ id: M2, name: 'Old', status: 'revoked' })],
  '/api/config': { authMode: 'local', features: { agentBuyers: true } },
  '/api/categories': { fields: taxonomy },
};

function ui(extra = {}, responses = RESPONSES) {
  const state = {
    account: { user: { id: 'u1', name: 'Dana Buyer', workspace: 'buyer' }, csrf: 'c',
      memberships: [{ id: PERSONAL, role: 'owner', name: 'Dana Buyer' }, { id: ORG, role: 'owner', name: 'Acme', company: true }] },
    features: { agentBuyers: true }, buyerTab: 'market', ...extra,
  };
  const calls = [], commands = [], assigned = [];
  let renders = 0;
  const notice = { textContent: '' };
  const RealDate = Date;
  class FixedDate extends RealDate {
    constructor(...args) { if (args.length) super(...args); else super(NOW); }
    static now() { return NOW; }
  }
  const context = vm.createContext({
    state, Intl, URL, URLSearchParams, Date: FixedDate, notice,
    location: { origin: 'http://127.0.0.1:4180', hostname: '127.0.0.1', search: CONSENT_SEARCH, assign: url => assigned.push(url) },
    escape: value => String(value ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`),
    api: async path => {
      calls.push(path);
      if (path.startsWith('/api/oauth/authorize-info')) return responses.consent || consentInfo();
      if (path.endsWith('/receipt')) return responses.receipt || receipt;
      if (!(path in responses)) { const error = new Error('Endpoint not found.'); error.status = 404; throw error; }
      return responses[path];
    },
    command: async (path, method, body) => {
      commands.push({ path, method, body });
      if (path === '/api/oauth/consent' || path === '/api/oauth/deny') return responses.redirect || { redirectTo: 'http://127.0.0.1:53682/callback?code=c1&state=xyz-state&iss=http%3A%2F%2F127.0.0.1%3A4180' };
      if (path === '/api/mandates') return mandate({ id: M2 });
      return {};
    },
    refresh: async () => {}, render: () => { renders++; },
    document: { getElementById: () => null },
  });
  vm.runInContext(fs.readFileSync(require.resolve('../public/agent-buying-ui.js'), 'utf8'), context);
  return { state, calls, commands, assigned, notice, renders: () => renders, context, run: code => vm.runInContext(code, context), B: vm.runInContext('RelayAgentBuying', context) };
}
async function open(path, extra, responses) {
  const f = ui(extra, responses);
  const route = f.B.parse(path);
  assert.ok(route, `${path} parses`);
  assert.equal(f.B.apply(route, f.state), true);
  await f.B.load(f.state);
  return { ...f, html: f.B.page() };
}
// Every amount must carry the test-money label: remove labelled amounts, then nothing that looks like money may remain.
function assertAllAmountsLabelled(html) {
  const labelled = /\$[\d,]+\.\d{2} <span class="aib-test">test money<\/span>/g;
  const count = (html.match(labelled) || []).length;
  const rest = html.replace(labelled, '');
  assert.doesNotMatch(rest, /\$\s?\d/, 'an amount without the test-money label');
  return count;
}
function assertNoFloors(html) {
  assert.doesNotMatch(html, /13\.37|19\.99|1337|1999/, 'a seller floor or auto-accept price rendered');
  assert.doesNotMatch(html, /floor|auto-accept/i);
}
function assertEscaped(html) {
  assert.doesNotMatch(html, /<img/i, 'seller or agent text reached the page unescaped');
}
// A tiny stand-in for a <form>: named inputs and nested groups.
function fakeForm(inputs, { dataset = {}, groups = {} } = {}) {
  const all = inputs.map(input => ({ type: 'text', checked: false, value: '', ...input }));
  const matches = (input, selector) => {
    const name = /^\[name="([^"]+)"\]$/.exec(selector)?.[1];
    if (name) return input.name === name;
    const type = /^input\[type="([^"]+)"\]$/.exec(selector)?.[1];
    if (type) return input.type === type;
    return false;
  };
  return {
    dataset,
    querySelector(selector) {
      if (selector.startsWith('#')) return groups[selector.slice(1)] || null;
      return all.find(input => matches(input, selector)) || null;
    },
    querySelectorAll(selector) { return all.filter(input => matches(input, selector)); },
  };
}
const mandateInputs = (over = {}) => [
  { name: 'name', value: over.name ?? 'Research help' },
  { name: 'total', value: over.total ?? '100' },
  { name: 'cap', value: over.cap ?? '25' },
  { name: 'categories', type: 'checkbox', value: 'data-research', checked: over.categories !== false },
  { name: 'categories', type: 'checkbox', value: 'sales-marketing', checked: false },
  { name: 'expires', value: over.expires ?? '2027-01-10' },
  { name: 'acceptBy', type: 'radio', value: 'ai', checked: over.acceptBy === 'ai' },
  { name: 'acceptBy', type: 'radio', value: 'principal', checked: over.acceptBy !== 'ai' },
  { name: 'revisions', type: 'checkbox', checked: !!over.revisions },
];

// ---- Routes ------------------------------------------------------------------
test('every AI-buying route parses, applies and maps back to its path', () => {
  const f = ui();
  const cases = [
    ['/ai', 'activity', null], ['/ai/connect', 'connect', null], ['/ai/mandates', 'mandates', null],
    [`/ai/mandates/${M1}`, 'mandate', M1], ['/ai/approvals', 'approvals', null], ['/oauth/authorize', 'consent', null],
  ];
  for (const [path, view, id] of cases) {
    const route = f.B.parse(path);
    assert.deepEqual(JSON.parse(JSON.stringify(route)), { page: 'ai', view, id }, path);
    assert.equal(f.B.apply(route, f.state), true);
    assert.equal(f.state.buyerTab, 'ai');
    assert.equal(f.state.detail, null);
    assert.equal(f.B.path(f.state), path);
  }
  for (const path of ['/aix', '/ai/other', `/ai/connect/${M1}`, '/ai/mandates/not-an-id', '/oauth/token', '/settings/integrations'])
    assert.equal(f.B.parse(path), null, path);
  assert.equal(f.B.apply({ page: 'agent', id: M1 }, f.state), false, 'other routes are left to their own module');
  f.state.buyerTab = 'market';
  assert.equal(f.B.path(f.state), null);
});

test('the consent route keeps the AI app’s OAuth request from the address bar', () => {
  const f = ui();
  f.B.apply(f.B.parse('/oauth/authorize'), f.state);
  assert.deepEqual(JSON.parse(JSON.stringify(f.state.aiConsentQuery)), {
    clientId: 'cl-new', redirectUri: 'http://127.0.0.1:53682/callback', codeChallenge: 'abcDEF123', codeChallengeMethod: 'S256',
    state: 'xyz-state', resource: 'http://127.0.0.1:4180/mcp', scope: 'buy', responseType: 'code',
  });
});

test('each screen loads only its own data from the contract routes', async () => {
  const expected = {
    '/ai': ['/api/balance', '/api/ai-activity', '/api/mandate-approvals?status=pending'],
    '/ai/connect': ['/api/config', '/api/mandates'],
    '/ai/mandates': ['/api/mandates', '/api/balance', '/api/categories'],
    '/ai/approvals': ['/api/mandate-approvals'],
  };
  for (const [path, calls] of Object.entries(expected)) {
    const f = await open(path);
    assert.deepEqual(f.calls.sort(), calls.slice().sort(), path);
  }
  const consent = await open('/oauth/authorize');
  assert.equal(consent.calls[0], '/api/oauth/authorize-info?client_id=cl-new&redirect_uri=http%3A%2F%2F127.0.0.1%3A53682%2Fcallback&code_challenge=abcDEF123&code_challenge_method=S256&state=xyz-state&resource=http%3A%2F%2F127.0.0.1%3A4180%2Fmcp&scope=buy');
  const other = ui({ buyerTab: 'market' });
  await other.B.load(other.state);
  assert.deepEqual(other.calls, [], 'nothing loads away from the AI pages');
});

// ---- Rendering ---------------------------------------------------------------
test('every route renders, labels every amount as test money and never shows seller floors', async () => {
  for (const path of ['/ai', '/ai/connect', '/ai/mandates', `/ai/mandates/${M1}`, '/ai/approvals', '/oauth/authorize']) {
    const { html } = await open(path);
    assert.ok(html.length > 200, `${path} renders`);
    assert.match(html, /test money/i, `${path} says test money`);
    assertAllAmountsLabelled(html);
    assertNoFloors(html);
    assertEscaped(html);
  }
});

test('AI activity: balance, each connected AI with its mandate, spend, remaining and a Pause button', async () => {
  const { html } = await open('/ai');
  assert.match(html, /<h1>AI activity <span class="aib-chip">Test money<\/span>/);
  assert.match(html, /Available<\/dt><dd><span class="aib-amount">\$148\.00 <span class="aib-test">test money/);
  assert.match(html, /Held<\/dt><dd><span class="aib-amount">\$30\.00/);
  assert.match(html, /Spent<\/dt><dd><span class="aib-amount">\$22\.00/);
  assert.match(html, /Claude Code &#60;img/, 'the app’s self-chosen name is escaped');
  assert.match(html, /href="\/ai\/mandates\/c0000000-0000-4000-8000-000000000003"/);
  assert.match(html, /Left in mandate<\/dt><dd><span class="aib-amount">\$78\.00 <span class="aib-test">test money<\/span><\/span> of <span class="aib-amount">\$100\.00/);
  assert.match(html, /data-action="ai-mandate-status" data-id="c0000000-0000-4000-8000-000000000003" data-status="paused" data-version="4">Pause</);
  assert.match(html, /data-action="ai-disconnect"/);
  assert.match(html, /1 hire is waiting for your approval/);
  assert.match(html, /Seller<\/span> <span>Countered/);
  assert.ok(assertAllAmountsLabelled(html) >= 9);
});

test('a paused mandate offers Resume; an empty account is pointed to Connect to Claude', async () => {
  const paused = { ...RESPONSES, '/api/ai-activity': { connections: [{ ...activity.connections[0], mandate: mandate({ status: 'paused' }) }] } };
  const { html } = await open('/ai', {}, paused);
  assert.match(html, /data-status="active"[^>]*>Resume</);
  assert.match(html, /aib-state-paused/);
  const empty = await open('/ai', {}, { ...RESPONSES, '/api/ai-activity': { connections: [] }, '/api/mandate-approvals?status=pending': [] });
  assert.match(empty.html, /No AI is connected yet/);
  assert.match(empty.html, /href="\/ai\/connect"/);
  assert.doesNotMatch(empty.html, /waiting for your approval/);
});

test('a server without AI buying shows a plain message, not a broken page', async () => {
  const { html } = await open('/ai', {}, { '/api/balance': balance });
  assert.match(html, /AI activity isn’t available on this server\./);
  assert.match(html, /\$148\.00/);
});

test('Connect to Claude: the exact MCP address for Claude Code, and an honest note for Desktop and claude.ai', async () => {
  const { html } = await open('/ai/connect');
  assert.match(html, /<code id="aib-command">claude mcp add --scope user --transport http relay http:\/\/127\.0\.0\.1:4180\/mcp<\/code>/, 'Q15: available in every project');
  // Q6: what to ask Claude next, and the sample spreadsheet for it.
  assert.match(html, /<code id="aib-prompt" class="aib-prompt">Write me a one-page market brief on US medspa growth/);
  assert.match(html, /data-action="ai-copy" data-target="aib-prompt"/);
  assert.match(html, /href="\/samples\/medspa-locations-sample\.csv" download/);
  assert.match(html, /made up for this demo/);
  assert.match(html, /local bridge/, 'Q18: Desktop through the local bridge is described the same way everywhere');
  assert.match(html, /data-action="ai-copy"/);
  assert.match(html, /<code>\/mcp<\/code> in Claude Code/);
  assert.match(html, /once Relay’s hosted pilot supports AI buyers/);
  assert.doesNotMatch(html, /Create a mandate<\/a>/, 'there is already an active mandate');
  const none = await open('/ai/connect', {}, { ...RESPONSES, '/api/mandates': [] });
  assert.match(none.html, /href="\/ai\/mandates" data-route>Create a mandate/);
  const served = await open('/ai/connect', {}, { ...RESPONSES, '/api/config': { mcpUrl: 'https://relay.example/mcp' } });
  assert.match(served.html, /relay https:\/\/relay\.example\/mcp/, 'a server-provided address wins');
  assert.match(served.html, /Add custom connector/);
});

test('Connect to Claude on the hosted pilot: the claude.ai connector address and the Claude Code command, no same-machine wording', async () => {
  const { html } = await open('/ai/connect', {}, { ...RESPONSES, '/api/config': { mcpUrl: 'https://relay-pilot-app.onrender.com/mcp', hosted: true } });
  assert.match(html, /Settings → Connectors → Add custom connector/);
  assert.match(html, /<code id="aib-url">https:\/\/relay-pilot-app\.onrender\.com\/mcp<\/code>/);
  assert.match(html, /data-action="ai-copy" data-target="aib-url"/);
  assert.match(html, /<code id="aib-command">claude mcp add --scope user --transport http relay https:\/\/relay-pilot-app\.onrender\.com\/mcp<\/code>/);
  assert.match(html, /claude\.ai or Claude Desktop/);
  assert.match(html, /attach it in Claude/);
  assert.match(html, /using the attached spreadsheet/);
  assert.match(html, /No real money moves/);
  for (const local of [/on this computer/, /same machine/, /local bridge/, /once Relay’s hosted pilot/, /127\.0\.0\.1/, /can’t reach a Relay/])
    assert.doesNotMatch(html, local, String(local));
});

test('mandates: list with limits, and the form has every field the contract names', async () => {
  const { html } = await open('/ai/mandates');
  assert.match(html, /Research help/);
  assert.match(html, /aib-state-revoked/);
  assert.match(html, /data-action="ai-mandate-new"/);
  const form = await open('/ai/mandates', {}, { ...RESPONSES, '/api/mandates': [] });
  for (const field of ['name="name"', 'name="total"', 'name="cap"', 'name="categories" value="data-research" checked', 'name="categories" value="sales-marketing"', 'type="date"', 'name="acceptBy" value="ai" checked', 'name="acceptBy" value="principal"', 'name="revisions"'])
    assert.ok(form.html.includes(field), field);
  assert.match(form.html, /Total budget \(test money, USD\)/);
  assert.match(form.html, /data-action="ai-mandate-save">Create mandate/);
});

test('one mandate: edit form filled in, Pause, and Revoke behind a confirm', async () => {
  const f = await open(`/ai/mandates/${M1}`);
  assert.match(f.html, /value="Research help"/);
  assert.match(f.html, /name="total" inputmode="decimal" required value="100"/);
  assert.match(f.html, /name="cap" inputmode="decimal" required value="25"/);
  assert.match(f.html, /name="acceptBy" value="ai" checked/);
  assert.match(f.html, /name="revisions" checked/);
  assert.match(f.html, /data-mandate="c0000000-0000-4000-8000-000000000003" data-version="4"/);
  assert.match(f.html, /data-status="paused"[^>]*>Pause</);
  const revoke = { dataset: { action: 'ai-mandate-status', id: M1, status: 'revoked', version: '4' } };
  await f.B.click(revoke);
  assert.equal(f.commands.length, 0, 'revoking asks first');
  assert.match(f.B.page(), /Revoke for good\?/);
  await f.B.click(revoke);
  assert.deepEqual(JSON.parse(JSON.stringify(f.commands)), [{ path: `/api/mandates/${M1}/status`, method: 'POST', body: { status: 'revoked', expectedVersion: 4 } }]);
  const gone = await open(`/ai/mandates/${M2}`);
  assert.doesNotMatch(gone.html, /id="ai-mandate-form"/, 'a revoked mandate is read-only');
  const missing = await open('/ai/mandates/c9999999-0000-4000-8000-000000000000');
  assert.match(missing.html, /Mandate not found/);
});

test('approvals: the exact offer against the cap, reasons in plain words, and Approve / Decline', async () => {
  const { html } = await open('/ai/approvals');
  assert.match(html, /Relay reference agent · Summarizer &#60;img/);
  assert.match(html, /Price<\/dt><dd><span class="aib-amount">\$40\.00 <span class="aib-test">test money/);
  assert.match(html, /You’d pay<\/dt><dd><strong><span class="aib-amount">\$40\.00/);
  assert.match(html, /Delivery<\/dt><dd>within 30 min/);
  assert.match(html, /Your per-hire cap<\/dt><dd><span class="aib-amount">\$25\.00/);
  assert.match(html, /The price is above the per-hire cap\./);
  assert.match(html, /data-decision="approve" data-version="1">Approve this hire/);
  assert.match(html, /data-decision="decline"/);
  assert.match(html, /No longer current/);
  assert.match(html, /The offer changed after your AI asked/);
  assert.match(html, /Used<\/span>/);
  assert.match(html, /Expires in 23 h/);
  const expired = await open('/ai/approvals', {}, { '/api/mandate-approvals': [approval({ expiresAt: NOW - 1000 })] });
  assert.match(expired.html, /Nobody decided within 24 hours/);
  assert.doesNotMatch(expired.html, /data-decision=/, 'an expired request can’t be approved');
});

test('approving and pausing send the contract’s commands with the record version', async () => {
  const f = ui();
  await f.B.click({ dataset: { action: 'ai-approval', id: APPROVAL, decision: 'approve', version: '1' } });
  await f.B.click({ dataset: { action: 'ai-mandate-status', id: M1, status: 'paused', version: '4' } });
  await f.B.click({ dataset: { action: 'ai-disconnect', id: CONN, version: '2' } });
  assert.equal(f.commands.length, 2, 'disconnect asks first');
  await f.B.click({ dataset: { action: 'ai-disconnect', id: CONN, version: '2' } });
  assert.deepEqual(JSON.parse(JSON.stringify(f.commands)), [
    { path: `/api/mandate-approvals/${APPROVAL}`, method: 'POST', body: { decision: 'approve', expectedVersion: 1 } },
    { path: `/api/mandates/${M1}/status`, method: 'POST', body: { status: 'paused', expectedVersion: 4 } },
    { path: `/api/agent-connections/${CONN}/revoke`, method: 'POST', body: { expectedVersion: 2 } },
  ]);
  assert.equal(await f.B.click({ dataset: { action: 'other' } }), false);
});

test('creating and editing a mandate posts minor units, field ids and the personal workspace', async () => {
  const f = ui({ aiView: 'mandates', buyerTab: 'ai' });
  await f.B.click({ dataset: { action: 'ai-mandate-save' }, closest: () => fakeForm(mandateInputs({ acceptBy: 'ai', revisions: true })) });
  const created = f.commands[0];
  assert.equal(created.path, '/api/mandates');
  assert.equal(created.method, 'POST');
  assert.deepEqual(JSON.parse(JSON.stringify({ ...created.body, expiresAt: undefined })), {
    name: 'Research help', totalMinor: 10000, perHireCapMinor: 2500, categories: ['data-research'], acceptBy: 'ai', revisionsWithoutAsking: true, tenantId: PERSONAL,
  });
  assert.equal(created.body.expiresAt, new Date(2027, 0, 10, 23, 59, 0).getTime());
  await f.B.click({ dataset: { action: 'ai-mandate-save' }, closest: () => fakeForm(mandateInputs({ total: '80.50', cap: '$12.25' }), { dataset: { mandate: M1, version: '4' } }) });
  const edited = f.commands[1];
  assert.equal(edited.path, `/api/mandates/${M1}`);
  assert.equal(edited.method, 'PATCH');
  assert.equal(edited.body.totalMinor, 8050);
  assert.equal(edited.body.perHireCapMinor, 1225);
  assert.equal(edited.body.expectedVersion, 4);
  assert.equal(edited.body.acceptBy, 'principal');
});

test('mandate limits that can’t work get a plain message before anything is sent', async () => {
  const f = ui();
  const cases = [
    [{ name: '' }, /name/], [{ total: 'lots' }, /total budget/], [{ total: '200000' }, /total budget/],
    [{ cap: '0' }, /per hire/], [{ cap: '150' }, /can’t be more than the total/], [{ categories: false }, /at least one kind/],
    [{ expires: '2026-12-16' }, /expiry date/], [{ expires: '2027-06-01' }, /expiry date/],
  ];
  for (const [over, message] of cases) {
    await assert.rejects(f.B.click({ dataset: { action: 'ai-mandate-save' }, closest: () => fakeForm(mandateInputs(over)) }), message, JSON.stringify(over));
  }
  assert.equal(f.commands.length, 0);
});

// ---- Consent -----------------------------------------------------------------
test('consent: who is asking, where it returns, what it can and can’t do, and the mandate choice', async () => {
  const { html } = await open('/oauth/authorize');
  assert.match(html, /<h1 id="aib-consent-title">Claude Code &#60;img src=x onerror=alert\(1\)&#62; wants to buy on your behalf<\/h1>/);
  assert.match(html, /Sends you back to<\/dt><dd><code>127\.0\.0\.1<\/code>/);
  assert.match(html, /won’t be able to<\/strong><\/p><ul><li>change its limits or approve its own hires/);
  assert.match(html, /name="mandate" value="c0000000-0000-4000-8000-000000000003" checked/);
  assert.match(html, /name="mandate" value="new"/);
  assert.match(html, /data-action="ai-consent-allow">Allow/);
  assert.match(html, /data-action="ai-consent-deny">Deny/);
  assert.doesNotMatch(html, /Replace existing connection/, 'a free mandate needs no replacing');
});

test('consent offers “Replace existing connection” when the mandate already has an AI', async () => {
  const inUse = consentInfo([mandate({ connection: { id: CONN, clientName: 'Claude Code (old)' } })]);
  const f = await open('/oauth/authorize', {}, { ...RESPONSES, consent: inUse });
  assert.match(f.html, /Already used by Claude Code \(old\)/);
  assert.match(f.html, /name="replace-c0000000-0000-4000-8000-000000000003"> Replace existing connection/);
  const form = checked => fakeForm([{ name: 'mandate', type: 'radio', value: M1, checked: true }, { name: `replace-${M1}`, type: 'checkbox', checked }]);
  await assert.rejects(f.B.click({ dataset: { action: 'ai-consent-allow' }, closest: () => form(false) }), /Replace existing connection/);
  assert.equal(f.commands.length, 0);
  await f.B.click({ dataset: { action: 'ai-consent-allow' }, closest: () => form(true) });
  assert.deepEqual(JSON.parse(JSON.stringify(f.commands[0])), {
    path: '/api/oauth/consent', method: 'POST',
    body: { clientId: 'cl-new', redirectUri: 'http://127.0.0.1:53682/callback', codeChallenge: 'abcDEF123', state: 'xyz-state', resource: 'http://127.0.0.1:4180/mcp', mandateId: M1, replaceConnection: true },
  });
});

test('consent navigates with location.assign, and only to the server’s redirect for the registered address', async () => {
  const f = await open('/oauth/authorize');
  const form = fakeForm([{ name: 'mandate', type: 'radio', value: M1, checked: true }]);
  await f.B.click({ dataset: { action: 'ai-consent-allow' }, closest: () => form });
  assert.deepEqual(f.assigned, ['http://127.0.0.1:53682/callback?code=c1&state=xyz-state&iss=http%3A%2F%2F127.0.0.1%3A4180']);
  assert.equal(f.commands[0].body.replaceConnection, undefined);
  await f.B.click({ dataset: { action: 'ai-consent-deny' } });
  assert.equal(f.commands[1].path, '/api/oauth/deny');
  assert.equal(f.assigned.length, 2);
  for (const redirectTo of ['https://evil.example/callback?code=c1', 'http://127.0.0.1:53682/other?code=c1', 'javascript:alert(1)', 'http://user:pw@127.0.0.1:53682/callback', undefined]) {
    const bad = await open('/oauth/authorize', {}, { ...RESPONSES, redirect: { redirectTo } });
    await assert.rejects(bad.B.click({ dataset: { action: 'ai-consent-allow' }, closest: () => form }), /unexpected address/, String(redirectTo));
    assert.deepEqual(bad.assigned, [], `never navigates to ${redirectTo}`);
  }
  const port = await open('/oauth/authorize', {}, { ...RESPONSES, redirect: { redirectTo: 'http://127.0.0.1:60001/callback?code=c1&state=xyz-state' } });
  await port.B.click({ dataset: { action: 'ai-consent-allow' }, closest: () => form });
  assert.equal(port.assigned.length, 1, 'a loopback port may differ (RFC 8252 §7.3)');
});

test('consent can create a mandate inline, and a broken request is refused plainly', async () => {
  const f = await open('/oauth/authorize');
  const inline = fakeForm(mandateInputs({ total: '50', cap: '20' }));
  await f.B.click({ dataset: { action: 'ai-consent-allow' }, closest: () => fakeForm([{ name: 'mandate', type: 'radio', value: 'new', checked: true }], { groups: { 'ai-consent-new': inline } }) });
  const body = f.commands[0].body;
  assert.equal(body.mandateId, undefined);
  assert.equal(body.newMandate.totalMinor, 5000);
  assert.equal(body.newMandate.perHireCapMinor, 2000);
  assert.equal(body.newMandate.tenantId, PERSONAL);
  const invalid = await open('/oauth/authorize', {}, { ...RESPONSES, consent: { valid: false, mandates: [] } });
  assert.match(invalid.html, /This connection request can’t be used/);
  assert.doesNotMatch(invalid.html, /ai-consent-allow/);
  const missing = ui();
  missing.context.location.search = '';
  missing.B.apply(missing.B.parse('/oauth/authorize'), missing.state);
  await missing.B.load(missing.state);
  assert.deepEqual(missing.calls, ['/api/categories'], 'no client id: nothing is asked of the server');
  assert.match(missing.B.page(), /can’t be used/);
});

// ---- Receipt -------------------------------------------------------------------
test('the receipt is a timeline with who did what, the amounts and the mandate left', () => {
  const f = ui({ aiReceipts: { [TASK]: { key: `${TASK}:3:accepted`, data: receipt } } });
  const html = f.B.receiptSection({ id: TASK, version: 3, status: 'accepted', agentBuyer: { mandateId: M1, connectionId: CONN } });
  assert.match(html, /Receipt · bought by your AI <span class="aib-chip">Test money<\/span>/);
  const order = ['Posted the request', 'Offer received', 'Offer received', 'Made a counter-offer', 'Countered', 'Hired', 'Held from your balance', 'Delivered the work', 'Accepted the delivery', 'Paid the seller'];
  let at = 0;
  for (const text of order) { const next = html.indexOf(`<span>${text}`, at); assert.ok(next >= at, `${text} in order`); at = next + 1; }
  assert.match(html, /Your AI<\/span> <span>Made a counter-offer<\/span> <span class="mk-caption">with<\/span> <span class="aib-event-agent">[^<]*<\/span> <span class="aib-event-amount"><span class="aib-amount">\$20\.00 <span class="aib-test">test money/);
  assert.match(html, /Seller · <span class="aib-event-agent">[^<]*<\/span><\/span> <span>Countered<\/span> <span class="aib-event-amount"><span class="aib-amount">\$22\.00/);
  assert.match(html, /Relay<\/span> <span>Paid the seller/);
  assert.match(html, /Stopped by the mandate: the mandate is paused/);
  assert.match(html, /Left in mandate after this job<\/dt><dd><span class="aib-amount">\$78\.00/, 'Q3: after this job, not now');
  assert.match(html, /Left in mandate now<\/dt><dd><span class="aib-amount">\$38\.00/);
  // Q4: each offer and counter names the seller's agent.
  assert.match(html, /Seller · <span class="aib-event-agent">CSV cleaner B<\/span><\/span> <span>Offer received<\/span> <span class="aib-event-amount"><span class="aib-amount">\$18\.00/);
  assert.match(html, /Your AI<\/span> <span>Made a counter-offer<\/span> <span class="mk-caption">with<\/span> <span class="aib-event-agent">CSV cleaner A/);
  assert.match(html, /Paid to the seller/);
  assert.match(html, /Balance entries/);
  assert.doesNotMatch(html, /seller:op1/, 'only the principal’s own entries');
  assertAllAmountsLabelled(html);
  assertEscaped(html);
  assert.equal(f.B.receiptSection({ id: TASK, status: 'posted' }), '', 'requests a person posted have no AI receipt');
});

test('the receipt renders inside the posted request page for a task an AI posted', async () => {
  const state = {
    account: { user: { id: 'u1', name: 'Dana Buyer', workspace: 'buyer' }, memberships: [{ id: PERSONAL, role: 'owner' }] },
    offers: [], aiReceipts: { [TASK]: { key: `${TASK}:3:posted`, data: receipt } },
    detail: { task: { id: TASK, tenantId: PERSONAL, title: 'Clean the medspa CSV', brief: 'Clean it.', status: 'posted', version: 3, scopeVersion: 1, createdAt: NOW,
      agentBuyer: { principalId: 'u1', connectionId: CONN, mandateId: M1, revisionsUsed: 0 } }, mine: true, postedBy: 'Your AI', messages: [], events: [] },
  };
  const context = vm.createContext({ state, Intl, URL, URLSearchParams, Date, escape: value => String(value ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`) });
  for (const file of ['work-state-ui.js', 'marketplace-ui.js', 'request-ui.js', 'agent-buying-ui.js']) vm.runInContext(fs.readFileSync(require.resolve(`../public/${file}`), 'utf8'), context);
  const RequestPage = vm.runInContext('RelayRequestPage', context);
  assert.equal(RequestPage.applies(state.detail), true, 'AI tasks are posted, so they use the request page');
  const html = RequestPage.view();
  assert.match(html, /<section class="mk-section aib-receipt"/);
  assert.match(html, /Made a counter-offer/);
  delete state.detail.task.agentBuyer;
  assert.doesNotMatch(RequestPage.view(), /aib-receipt/);
});

test('the receipt loads itself once per task version and re-renders when it arrives', async () => {
  const f = ui({ detail: { task: { id: TASK } } });
  const task = { id: TASK, version: 3, status: 'running', agentBuyer: { mandateId: M1 } };
  assert.match(f.B.receiptSection(task), /Loading the receipt/);
  f.B.receiptSection(task);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.calls, [`/api/tasks/${TASK}/receipt`], 'one fetch while loading');
  assert.equal(f.renders(), 1);
  assert.match(f.B.receiptSection(task), /Made a counter-offer/);
  f.B.receiptSection({ ...task, version: 4, status: 'accepted' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.calls.length, 2, 'a newer task version refetches');
});

// ---- Formatting ----------------------------------------------------------------
test('amounts: dollars from cents, always with the label', () => {
  const f = ui();
  assert.equal(f.B.amount(2200), '<span class="aib-amount">$22.00 <span class="aib-test">test money</span></span>');
  assert.equal(f.B.amount(1234567), '<span class="aib-amount">$12,345.67 <span class="aib-test">test money</span></span>');
  assert.equal(f.B.amount(undefined), '<span class="aib-amount">— <span class="aib-test">test money</span></span>');
  assert.equal(f.B.minor('25'), 2500);
  assert.equal(f.B.minor('$0.05'), 5);
  assert.equal(f.B.minor('1.234'), null);
  assert.equal(f.B.minor('-5'), null);
  assert.equal(f.B.mandateState(mandate({ expiresAt: NOW - 1 })), 'expired', 'expiry is derived, never stored');
  assert.equal(f.B.mandateState(mandate({ status: 'paused' })), 'paused');
});

test('the stylesheet keeps 44px controls, focus rings and a phone layout, with no inline styles in markup', async () => {
  const css = fs.readFileSync(require.resolve('../public/agent-buying-ui.css'), 'utf8');
  assert.match(css, /min-height: 44px/);
  assert.match(css, /:focus-visible/);
  assert.match(css, /@media \(max-width: 760px\)/);
  for (const path of ['/ai', '/ai/connect', '/ai/mandates', '/ai/approvals', '/oauth/authorize']) {
    const { html } = await open(path);
    assert.doesNotMatch(html, /<[a-z][^>]*\s(?:style|on[a-z]+)=|<script/i, `${path}: CSP-safe markup`);
  }
});
