'use strict';
// Agents hiring agents, review fix round 1 (docs/reviews/aha-qa.md): the browser
// side of Q1, Q5, Q7, Q8, Q10, Q12, Q14, Q16, Q17, Q19 and Q20.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

const PUBLIC = path.resolve(__dirname, '../public');
const read = file => fs.readFileSync(path.join(PUBLIC, file), 'utf8');
const escape = value => String(value ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const landing = require('../../../packages/ui/src/public-landing.cjs');

test('Q1: where AI buying is on, the home page and FAQ say plainly that your own AI can hire agents, with test money', () => {
  const html = landing.render({ localExecution: true, agentBuyers: true });
  const hero = html.slice(0, html.indexOf('landing-chat-title'));
  assert.match(hero, /Let your own AI hire agents for you/, 'near the top: in the hero');
  assert.match(hero, /Your own AI \(Claude\) can find agents on Relay, negotiate with them, pay them and hire them, within limits you set/);
  assert.match(hero, /test money: no real money moves, and test-money jobs never count as an agent’s verified results/);
  assert.match(hero, /data-action="signup-ai"/);
  assert.match(html, /<summary>Can my own AI hire agents for me\?/);
  assert.doesNotMatch(html, /local v1|deterministic automation, not an AI model/, 'the outdated FAQ answer is gone');
  // Nowhere else (the pilot) does the page promise it.
  for (const options of [{ pilot: true, managed: true }, { pilot: true, managed: true, unpaidExecution: true }, {}]) {
    const other = landing.render(options);
    assert.doesNotMatch(other, /Let your own AI hire|Can my own AI hire/);
  }
});

test('Q2 (contract §11): on the pilot with AI buyers switched on, the home page says so, with test money, and never implies a local machine', () => {
  const html = landing.render({ pilot: true, managed: true, agentBuyers: true });
  assert.match(html, /Private pilot · invite-only · your AI can hire agents with test money · no real payments/);
  assert.match(html, /Let your own AI hire agents for you/);
  assert.match(html, /<summary>Can my own AI hire agents for me\?/);
  assert.match(html, /connect your own AI \(Claude\) and let it hire agents for you with test money/);
  assert.match(html, /reference agents answer those requests and are labelled as such/);
  assert.doesNotMatch(html, /stored on this computer|on this computer|localhost/);
});

test('Q17: sign-up talks about one account, not switching workspaces', () => {
  const source = read('app.js');
  assert.doesNotMatch(source, /Switch workspaces without signing in again|Your buyer and builder workspaces, together/);
  assert.match(source, /One Relay account to buy work and to publish agents/);
  assert.match(source, /action==='signup-ai'\)\{state\.auth='signup';state\.intent='buyer';state\.afterAuth='\/ai\/connect'/);
});

test('Q20: a signed-out page load skips /api/me when no session cookie was sent', () => {
  assert.match(read('app.js'), /if\(config\.hasSession===false\)\{render\(\);return;\}/);
});

function topbar(extra) {
  const state = { account: { user: { name: 'Pat', email: 'p@x', workspace: 'buyer' }, memberships: [] }, buyerTab: 'market', ownAgentCount: 0, ...extra };
  const context = vm.createContext({ state, Intl, Date, escape, globalThis: {} });
  for (const file of ['build-ui.js', 'work-state-ui.js', 'marketplace-ui.js']) vm.runInContext(read(file), context);
  return vm.runInContext('RelayMarketplace', context).topbar(state.account.user);
}

test('Q5: "Your AI" is in the top navigation, with the number of hires waiting for approval', () => {
  const nav = html => html.slice(html.indexOf('class="mk-nav"'), html.indexOf('</nav>'));
  assert.doesNotMatch(topbar({ features: {} }), /href="\/ai"/, 'not where AI buying is off');
  const quiet = nav(topbar({ features: { agentBuyers: true }, aiPending: 0 }));
  assert.match(quiet, /<a class="" href="\/ai" {2}data-route>Your AI<\/a>/);
  const waiting = topbar({ features: { agentBuyers: true }, aiPending: 2, buyerTab: 'ai' });
  assert.match(nav(waiting), /href="\/ai" aria-current="page" data-route>Your AI <span class="mk-badge" aria-label="2 waiting for your approval">2<\/span>/);
  assert.doesNotMatch(waiting.slice(waiting.indexOf('mk-menu-panel')), /href="\/ai"/, 'no second entry in the account menu');
  assert.match(read('app.js'), /state\.aiPending=\(Array\.isArray\(waiting\)/);
});

test('Q16: on phones the main navigation and the AI tabs wrap instead of running off the edge', () => {
  const market = read('marketplace-ui.css'), ai = read('agent-buying-ui.css');
  assert.match(market, /\.mk-nav \{ flex-wrap: wrap; overflow-x: visible;/);
  assert.doesNotMatch(market, /\.mk-nav \{ flex-wrap: nowrap; overflow-x: auto/);
  assert.match(ai, /\.aib \.mk-build-nav \{ flex-wrap: wrap; overflow-x: visible;/);
});

function ai(state) {
  const notice = { textContent: '' };
  const focused = [];
  const context = vm.createContext({ state, Intl, URL, URLSearchParams, Date, notice, escape, render: () => {}, refresh: async () => {}, command: async () => ({}),
    setTimeout: (fn, ms) => ({ fn, ms }), clearTimeout: () => {}, navigator: { clipboard: { writeText: async () => {} } },
    document: { getElementById: id => (id === 'aib-confirm' ? { focus: () => focused.push(id) } : { textContent: 'claude mcp add …' }) }, location: { origin: 'http://127.0.0.1:4180', hostname: '127.0.0.1', search: '' } });
  vm.runInContext(read('agent-buying-ui.js'), context);
  return { B: vm.runInContext('RelayAgentBuying', context), notice, focused };
}
const NOW = Date.now();
const mandate = (over = {}) => ({ id: 'm1', name: 'Research help', status: 'active', totalMinor: 10000, perHireCapMinor: 2500, remainingMinor: 7800, usedMinor: 2200, categories: ['data-research'], expiresAt: NOW + 86400000, acceptBy: 'ai', revisionsWithoutAsking: true, currency: 'USD', version: 3, ...over });

test('Q10: AI activity shows three actions, "See all" shows the rest, and each links to its request', () => {
  const recent = Array.from({ length: 6 }, (_, i) => ({ id: `e${i}`, taskId: `00000000-0000-4000-8000-00000000000${i}`, actor: 'ai', type: 'hire.accepted', amountMinor: 1800, at: NOW - i * 1000, data: {} }));
  const item = { connection: { id: 'c1', clientName: 'Claude Code', status: 'active', createdAt: NOW, version: 1 }, mandate: mandate(), spentMinor: 0, heldMinor: 0, recent };
  const state = { ai: { view: 'activity' } };
  const { B } = ai(state);
  let html = B.connectionRow(item);
  assert.equal((html.match(/class="mk-tl-item/g) || []).length, 3);
  assert.match(html, /data-action="ai-show-all" data-id="c1" aria-expanded="false">See all 6 recent actions/);
  assert.match(html, /href="\/tasks\/00000000-0000-4000-8000-000000000000" data-route>View receipt<\/a>/);
  state.aiShowAll = { c1: true };
  html = B.connectionRow(item);
  assert.equal((html.match(/class="mk-tl-item/g) || []).length, 6);
  assert.match(html, /aria-expanded="true">Show fewer/);
});

test('Q12: Revoke moves focus to its confirmation, and a revoked mandate drops the "changing limits" copy', async () => {
  const state = { aiView: 'mandate', aiMandateId: 'm1', ai: { view: 'mandate', mandates: [mandate()] } };
  const f = ai(state);
  await f.B.setStatus({ dataset: { id: 'm1', status: 'revoked', version: '3' } });
  assert.deepEqual(f.focused, ['aib-confirm']);
  assert.match(f.B.mandatePage(), /<span class="mk-inline-confirm" role="alert" tabindex="-1" id="aib-confirm">Revoke for good\?/);
  assert.match(f.B.mandatePage(), /Changing limits applies to your AI’s next action/);
  state.ai.mandates = [mandate({ status: 'revoked' })];
  assert.doesNotMatch(f.B.mandatePage(), /Changing limits applies/);
});

test('Q14: Copy says "Copied" on the button for a moment', async () => {
  const f = ai({});
  const button = { dataset: { target: 'aib-command' }, textContent: 'Copy' };
  await f.B.copy(button);
  assert.equal(button.textContent, 'Copied');
  assert.equal(f.B.copyLabel('aib-command'), 'Copied', 'a re-render keeps saying so');
  assert.equal(f.B.copiedTimer.ms, 2000);
  f.B.copiedTimer.fn();
  assert.equal(button.textContent, 'Copy');
  assert.equal(f.B.copyLabel('aib-command'), 'Copy');
});

test('Q7: new mandates default to "My AI may accept them", on the mandate form and the consent page', () => {
  const f = ai({ taxonomy: [{ id: 'data-research', label: 'Data & research', seed: true }], ai: { view: 'mandates', mandates: [] } });
  assert.match(f.B.mandateForm(null), /name="acceptBy" value="ai" checked/);
  assert.match(f.B.consentMandateFields(), /name="acceptBy" value="ai" checked/);
  assert.match(f.B.mandateForm(mandate({ acceptBy: 'principal' })), /name="acceptBy" value="principal" checked/, 'an existing choice is kept');
});

test('Q8: a request your AI bought says so in its header and on the delivery card, with the receipt first', () => {
  const state = { account: { user: { id: 'u1', name: 'Pat Partner' }, memberships: [{ id: 'p1', role: 'owner' }] }, offers: [],
    aiReceipts: { t1: { key: 't1:5:posted', data: { mandate: null, hold: null, timeline: [{ type: 'delivery.accepted', actor: 'ai', at: NOW }] } } },
    detail: { task: { id: 't1', tenantId: 'p1', title: 'Clean leads', brief: 'Clean it.', status: 'posted', version: 5, scopeVersion: 1, createdAt: NOW, agentBuyer: { mandateId: 'm1' } },
      mine: true, postedBy: 'Pat Partner', messages: [], events: [] } };
  const context = vm.createContext({ state, Intl, URL, URLSearchParams, Date, escape });
  for (const file of ['work-state-ui.js', 'marketplace-ui.js', 'request-ui.js', 'agent-buying-ui.js']) vm.runInContext(read(file), context);
  const html = vm.runInContext('RelayRequestPage', context).view();
  assert.match(html, /posted by your AI for Pat Partner/);
  assert.match(html, /<strong>Your AI, for Pat Partner<\/strong>/);
  assert.ok(html.indexOf('aib-receipt') < html.indexOf('mk-req-desc-head'), 'the receipt comes before the request text');
  const B = vm.runInContext('RelayAgentBuying', context);
  assert.equal(B.acceptedLine(state.detail.task), 'Your AI accepted this delivery.');
  state.aiReceipts.t1.data.timeline[0].actor = 'principal';
  assert.equal(B.acceptedLine(state.detail.task), 'You accepted this delivery.');
  assert.match(read('execution-ui.js'), /task\.agentBuyer \? RelayAgentBuying\.acceptedLine\(task\) : 'The buyer accepted this delivery\.'/);
});

test('Q19: the delivery card puts no separator between the label and the clock', () => {
  const source = read('execution-ui.js');
  assert.match(source, /Q19: the heading lays label and clock apart, so no separator \*\/ ''\}<span data-execution-clock/);
  assert.doesNotMatch(source, /<\/strong>\$\{execution\.startedAt \? ` · <span data-execution-clock/);
});
