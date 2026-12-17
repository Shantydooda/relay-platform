'use strict';

// Agents hiring agents (docs/specs/Agents-Hiring-Agents-v1.md; build contract §8):
// /ai (AI activity), /ai/connect (Connect to Claude), /ai/mandates[/<id>],
// /ai/approvals, /oauth/authorize (consent) and the receipt section on a
// request an AI posted. Same shape as integrations-ui.js: parse / apply / path /
// load / page / click.
//
// Rules this file keeps:
// - Every amount goes through amount(), which always carries the "test money" label.
// - Seller and agent text (agent names, the AI app's self-chosen name, titles) is
//   always escaped and never used to build a URL.
// - Sellers' floors and auto-accept prices are never read here, so they can't render.
// - The only place the browser leaves Relay is consentRedirect(), and only to the
//   server's redirectTo when it points at the redirect address the AI app sent.
// - Limits are enforced on the server; the form checks here are only for clear messages.
const RelayAgentBuying = {
  MAX_TOTAL_MINOR: 10000000,
  HOUR: 3600000,
  DAY: 86400000,
  VIEWS: [['activity', 'AI activity', '/ai'], ['connect', 'Connect to Claude', '/ai/connect'], ['mandates', 'Mandates', '/ai/mandates'], ['approvals', 'Approvals', '/ai/approvals']],
  REASONS: {
    PER_HIRE_CAP: 'The price is above the per-hire cap.',
    MANDATE_REMAINING: 'The price is more than what’s left in the mandate.',
    CATEGORY: 'This kind of work isn’t in the mandate’s categories.',
  },
  ACTORS: { ai: 'Your AI', seller: 'Seller', principal: 'You', system: 'Relay' },
  HOSTED_EXAMPLE_PROMPT: 'Write me a one-page market brief on US medspa growth using the attached spreadsheet. The data is messy, so hire an agent on Relay to clean it first, within my mandate.',
  EXAMPLE_PROMPT: 'Write me a one-page market brief on US medspa growth using this spreadsheet: <path to medspa-locations-sample.csv>. The data is messy, so hire an agent on Relay to clean it first, within my mandate.',
  EVENTS: {
    'request.posted': 'Posted the request',
    'offer.received': 'Offer received',
    'offer.countered': 'Made a counter-offer',
    'offer.seller_countered': 'Countered',
    'offer.accepted_by_seller': 'Accepted the counter-offer',
    'offer.declined': 'Declined',
    'offer.expired': 'Offer expired',
    'approval.requested': 'Asked for your approval',
    'approval.approved': 'Approved the hire',
    'approval.declined': 'Declined the hire',
    'hire.accepted': 'Hired',
    'hold.placed': 'Held from your balance',
    'delivery.submitted': 'Delivered the work',
    'delivery.accepted': 'Accepted the delivery',
    'revision.requested': 'Asked for a revision',
    'hold.settled': 'Paid the seller',
    'hold.released': 'Returned to your balance',
    'job.cancelled': 'Cancelled the job',
    'mandate.created': 'Created the mandate',
    'mandate.updated': 'Changed the mandate',
    'mandate.paused': 'Paused the mandate',
    'mandate.resumed': 'Resumed the mandate',
    'mandate.revoked': 'Revoked the mandate',
    'connection.created': 'Connected an AI',
    'connection.revoked': 'Disconnected an AI',
    'action.refused': 'Stopped by the mandate',
  },
  REFUSALS: {
    MANDATE_PAUSED: 'the mandate is paused',
    MANDATE_REVOKED: 'the mandate is revoked',
    MANDATE_EXPIRED: 'the mandate has expired',
    APPROVAL_REQUIRED: 'it needs your approval',
    APPROVAL_DECLINED: 'you declined it',
    INSUFFICIENT_BALANCE: 'there isn’t enough test money',
    PRINCIPAL_MUST_ACCEPT: 'you accept deliveries for this mandate',
    PRINCIPAL_MUST_DECIDE: 'you decide this one',
  },

  // ---- Routes ------------------------------------------------------------
  parse(pathname) {
    if (pathname === '/oauth/authorize') return { page: 'ai', view: 'consent', id: null };
    const match = /^\/ai(?:\/(connect|approvals|mandates)(?:\/([0-9a-f-]{36}))?)?\/?$/.exec(pathname || '');
    if (!match) return null;
    if (match[2] && match[1] !== 'mandates') return null;
    if (match[2]) return { page: 'ai', view: 'mandate', id: match[2] };
    return { page: 'ai', view: match[1] || 'activity', id: null };
  },
  apply(route, target = state) {
    if (route?.page !== 'ai') return false;
    target.buyerTab = 'ai';
    target.detail = null;
    target.agentPageId = null;
    if (target.aiView !== route.view || target.aiMandateId !== route.id) {
      target.aiConfirm = null;
      target.aiMandateNew = false;
    }
    target.aiView = route.view;
    target.aiMandateId = route.id;
    if (route.view === 'consent') target.aiConsentQuery = this.consentQuery(globalThis.location?.search || '');
    return true;
  },
  path(current = state) {
    if (current.buyerTab !== 'ai') return null;
    if (current.aiView === 'consent') return '/oauth/authorize';
    if (current.aiView === 'mandate' && current.aiMandateId) return `/ai/mandates/${current.aiMandateId}`;
    return this.VIEWS.find(([id]) => id === current.aiView)?.[2] || '/ai';
  },
  // The OAuth request the AI app sent. Only the fields Relay forwards are kept.
  consentQuery(search) {
    const params = new URLSearchParams(search);
    const read = name => params.get(name) || '';
    return {
      clientId: read('client_id'), redirectUri: read('redirect_uri'), codeChallenge: read('code_challenge'),
      codeChallengeMethod: read('code_challenge_method'), state: read('state'), resource: read('resource'),
      scope: read('scope'), responseType: read('response_type'),
    };
  },

  // ---- Data --------------------------------------------------------------
  async load(target = state) {
    if (target.buyerTab !== 'ai') return;
    const view = target.aiView || 'activity';
    const data = { view };
    if (view === 'activity') {
      [data.balance, data.activity, data.approvals] = await Promise.all([
        this.fetch('/api/balance'), this.fetch('/api/ai-activity'), this.fetch('/api/mandate-approvals?status=pending')]);
    } else if (view === 'connect') {
      [data.config, data.mandates] = await Promise.all([this.fetch('/api/config'), this.fetch('/api/mandates')]);
    } else if (view === 'mandates' || view === 'mandate') {
      [data.mandates, data.balance] = await Promise.all([this.fetch('/api/mandates'), this.fetch('/api/balance')]);
      await this.loadTaxonomy(target);
    } else if (view === 'approvals') {
      data.approvals = await this.fetch('/api/mandate-approvals');
    } else if (view === 'consent') {
      const q = target.aiConsentQuery || this.consentQuery('');
      const query = new URLSearchParams({ client_id: q.clientId, redirect_uri: q.redirectUri, code_challenge: q.codeChallenge,
        code_challenge_method: q.codeChallengeMethod, state: q.state, resource: q.resource, scope: q.scope });
      data.consent = q.clientId && q.redirectUri ? await this.fetch('/api/oauth/authorize-info?' + query) : { error: 'missing' };
      await this.loadTaxonomy(target);
    }
    target.ai = data;
  },
  // A failed read shows on its own part of the page; only a lost sign-in stops everything.
  async fetch(path) {
    try { return await api(path); }
    catch (error) {
      if (error.status === 401) throw error;
      return { error: error.message || 'Couldn’t load this.', status: error.status || 0 };
    }
  },
  async loadTaxonomy(target) {
    if (target.taxonomy?.length) return;
    try { target.taxonomy = (await api('/api/categories')).fields; } catch { target.taxonomy = []; }
  },
  list(value, key) {
    if (!value || value.error) return [];
    if (Array.isArray(value)) return value;
    return Array.isArray(value[key]) ? value[key] : [];
  },
  mandateList(target = state) { return this.list(target.ai?.mandates, 'mandates'); },
  approvalList(target = state) { return this.list(target.ai?.approvals, 'approvals'); },
  balanceOf(value) { return value && !value.error ? (value.balance || value) : null; },
  personalTenant(target = state) {
    const memberships = target.account?.memberships || [];
    return memberships.find(m => !m.company && m.role === 'owner') || null;
  },

  // ---- Formatting --------------------------------------------------------
  // Every amount on these screens, with its label. Nothing here is real money.
  amount(minor, currency = 'USD') {
    const value = Number(minor);
    const text = Number.isFinite(value) ? this.dollars(value, currency) : '—';
    return `<span class="aib-amount">${escape(text)} <span class="aib-test">test money</span></span>`;
  },
  dollars(minor, currency = 'USD') {
    try { return new Intl.NumberFormat('en-US', { style: 'currency', currency: currency || 'USD' }).format(minor / 100); }
    catch { return '$' + (minor / 100).toFixed(2); }
  },
  chip() { return '<span class="aib-chip">Test money</span>'; },
  day(time) {
    if (!time) return '—';
    return new Date(time).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
  },
  ago(time) {
    if (!time) return 'never';
    const seconds = Math.max(0, Math.round((Date.now() - time) / 1000));
    if (seconds < 60) return 'just now';
    if (seconds < 3600) return `${Math.round(seconds / 60)} min ago`;
    if (seconds < 86400) return `${Math.round(seconds / 3600)} h ago`;
    return `${Math.round(seconds / 86400)} days ago`;
  },
  until(time) {
    const ms = time - Date.now();
    if (ms <= 0) return 'expired';
    if (ms < this.HOUR) return `in ${Math.max(1, Math.round(ms / 60000))} min`;
    if (ms < this.DAY) return `in ${Math.round(ms / this.HOUR)} h`;
    return `in ${Math.round(ms / this.DAY)} days`;
  },
  minutes(value) {
    const m = Number(value);
    if (!Number.isFinite(m) || m <= 0) return '—';
    if (m < 60) return `${m} min`;
    if (m < 1440) return `${Math.round(m / 60 * 10) / 10} h`;
    return `${Math.round(m / 1440 * 10) / 10} days`;
  },
  // active, paused, revoked or expired (expired is never stored, contract §2.4).
  mandateState(mandate) {
    if (!mandate) return 'revoked';
    if (mandate.status === 'revoked' || mandate.status === 'paused') return mandate.status;
    if (mandate.expiresAt && mandate.expiresAt <= Date.now()) return 'expired';
    return mandate.status || 'active';
  },
  stateTag(value) {
    const label = { active: 'Active', paused: 'Paused', revoked: 'Revoked', expired: 'Expired' }[value] || value;
    return `<span class="aib-state aib-state-${escape(value)}">${escape(label)}</span>`;
  },
  fieldLabel(id) {
    const field = (state.taxonomy || []).find(f => f.id === id);
    return field ? field.label : id;
  },
  categories(mandate) { return (mandate?.categories || []).map(id => this.fieldLabel(id)).join(', ') || '—'; },
  acceptBy(mandate) { return mandate?.acceptBy === 'ai' ? 'Your AI' : 'You'; },

  // ---- Page shell ----------------------------------------------------------
  page() {
    const view = state.aiView || 'activity';
    if (view === 'consent') return this.consentPage();
    const pending = this.approvalList().filter(a => a.status === 'pending').length;
    const active = view === 'mandate' ? 'mandates' : view;
    const nav = this.VIEWS.map(([id, label, href]) => {
      const count = id === 'approvals' && state.ai?.view === 'activity' && pending ? ` <span class="mk-count">${pending}</span>` : '';
      return `<a href="${href}" data-route${id === active ? ' class="active" aria-current="page"' : ''}>${escape(label)}${count}</a>`;
    }).join('');
    const body = !state.ai || state.ai.view !== view ? '<p class="mk-caption" role="status">Loading…</p>'
      : view === 'connect' ? this.connectPage()
      : view === 'mandates' ? this.mandatesPage()
      : view === 'mandate' ? this.mandatePage()
      : view === 'approvals' ? this.approvalsPage()
      : this.activityPage();
    return `<div class="mk-build mk-settings aib"><nav class="mk-build-nav" aria-label="AI buying">
        <span class="mk-menu-label">Your AI on Relay</span>${nav}</nav>
      <section class="mk-build-main aib-main">${body}</section></div>`;
  },
  head(title, caption) {
    return `<header class="mk-results-head mk-build-head"><div><h1>${escape(title)} ${this.chip()}</h1><p class="mk-caption">${caption}</p></div></header>`;
  },
  problem(value, what) {
    if (!value?.error) return '';
    // 404: the server runs without AI buying (the capability is local-only in v1).
    const off = value.status === 404;
    return `<p class="aib-problem" role="alert">${off ? `${escape(what)} isn’t available on this server.` : `${escape(what)} couldn’t load: ${escape(value.error)}`}</p>`;
  },

  // ---- /ai: AI activity ------------------------------------------------------
  activityPage() {
    const data = state.ai;
    const connections = this.list(data.activity, 'connections');
    const pending = this.approvalList().filter(a => a.status === 'pending');
    const approvals = pending.length ? `<a class="aib-banner" href="/ai/approvals" data-route><strong>${pending.length === 1 ? '1 hire is' : `${pending.length} hires are`} waiting for your approval.</strong> <span>Review</span></a>` : '';
    const list = data.activity?.error ? this.problem(data.activity, 'AI activity')
      : connections.length ? `<ul class="aib-list">${connections.map(item => this.connectionRow(item)).join('')}</ul>`
      : `<div class="mk-empty aib-empty"><h2>No AI is connected yet</h2><p>Set a mandate with your limits, then connect Claude. Your AI can only spend inside the mandate.</p>
          <p><a class="mk-primary" href="/ai/connect" data-route>Connect to Claude</a></p></div>`;
    return `${this.head('AI activity', 'Your own AI can hire agents on Relay inside the limits you set. Pause it any time; it takes effect on its next action.')}
      ${approvals}${this.balanceCard(data.balance)}
      <section class="mk-section"><h2>Connected AIs <span class="mk-total">${connections.length}</span></h2>${list}</section>`;
  },
  balanceCard(value) {
    if (value?.error) return this.problem(value, 'Your test balance');
    const b = this.balanceOf(value);
    if (!b) return '';
    const cell = (label, minor, note) => `<div class="aib-stat"><dt>${label}</dt><dd>${this.amount(minor, b.currency)}</dd><dd class="mk-caption">${note}</dd></div>`;
    return `<section class="aib-card aib-balance" aria-labelledby="aib-balance-title"><h2 id="aib-balance-title">Balance ${this.chip()}</h2>
      <dl class="aib-stats">${cell('Available', b.availableMinor, 'Ready for new hires')}${cell('Held', b.heldMinor, 'Set aside for jobs under way')}${cell('Spent', b.settledMinor, 'Paid for accepted work')}</dl>
      <p class="mk-caption">This is test money for the pilot. It can’t be withdrawn and no real payment is made.</p></section>`;
  },
  connectionRow(item) {
    const c = item.connection || {}, m = item.mandate || {};
    const status = c.status === 'revoked' ? 'revoked' : this.mandateState(m);
    const live = c.status !== 'revoked' && !['revoked', 'expired'].includes(status);
    const remaining = m.remainingMinor ?? Math.max(0, (m.totalMinor || 0) - (item.spentMinor || 0) - (item.heldMinor || 0));
    const pause = live && m.id ? (status === 'paused'
      ? `<button type="button" class="mk-primary primary" data-action="ai-mandate-status" data-id="${escape(m.id)}" data-status="active" data-version="${escape(m.version)}">Resume</button>`
      : `<button type="button" class="aib-button" data-action="ai-mandate-status" data-id="${escape(m.id)}" data-status="paused" data-version="${escape(m.version)}">Pause</button>`) : '';
    const confirming = state.aiConfirm?.action === 'disconnect' && state.aiConfirm.id === c.id;
    const disconnect = c.status === 'revoked' || !c.id ? ''
      : confirming ? `<span class="mk-inline-confirm" role="alert" tabindex="-1" id="aib-confirm">Disconnect? It can’t buy again until you reconnect it. Jobs under way carry on.
          <button type="button" class="aib-button mk-danger" data-action="ai-disconnect" data-id="${escape(c.id)}" data-version="${escape(c.version)}">Disconnect</button>
          <button type="button" class="aib-button" data-action="ai-confirm-cancel">Keep</button></span>`
      : `<button type="button" class="aib-button" data-action="ai-disconnect" data-id="${escape(c.id)}" data-version="${escape(c.version)}">Disconnect</button>`;
    // Q10: three by default, all of them on request; each event links to its request.
    const showAll = !!state.aiShowAll?.[c.id];
    const recent = (item.recent || []).slice(0, showAll ? undefined : 3);
    const more = (item.recent || []).length > 3
      ? `<button type="button" class="aib-button aib-more" data-action="ai-show-all" data-id="${escape(c.id)}" aria-expanded="${showAll}">${showAll ? 'Show fewer' : `See all ${(item.recent || []).length} recent actions`}</button>` : '';
    return `<li class="aib-row aib-connection" data-connection="${escape(c.id)}">
      <div class="aib-row-head"><span class="aib-row-name"><strong>${escape(c.clientName || 'AI connection')}</strong>
        <span class="mk-caption">Mandate <a href="/ai/mandates/${escape(m.id)}" data-route>${escape(m.name || 'mandate')}</a> · connected ${escape(this.day(c.createdAt))} · last action ${escape(this.ago(item.lastActionAt || c.lastUsedAt))}</span></span>
        ${this.stateTag(status)}</div>
      <dl class="aib-facts"><dt>Spent to date</dt><dd>${this.amount(item.spentMinor || 0, m.currency)}</dd>
        <dt>Held for jobs</dt><dd>${this.amount(item.heldMinor || 0, m.currency)}</dd>
        <dt>Left in mandate</dt><dd>${this.amount(remaining, m.currency)} of ${this.amount(m.totalMinor, m.currency)}</dd>
        <dt>Per hire</dt><dd>up to ${this.amount(m.perHireCapMinor, m.currency)}</dd></dl>
      ${recent.length ? `<ol class="mk-timeline aib-recent">${recent.map(e => this.eventRow(e, m.currency, { link: true })).join('')}</ol>${more}` : '<p class="mk-caption">No purchases yet.</p>'}
      <div class="aib-actions">${pause}${disconnect}</div>
      ${status === 'paused' ? '<p class="mk-caption">Paused: its next action is refused until you resume. Jobs already hired carry on.</p>' : ''}</li>`;
  },

  // ---- /ai/connect: Connect to Claude --------------------------------------
  connectPage() {
    const data = state.ai, config = data.config && !data.config.error ? data.config : {};
    const mandates = this.mandateList().filter(m => this.mandateState(m) === 'active');
    const origin = globalThis.location?.origin || '';
    const url = config.mcpUrl || `${origin}/mcp`;
    // Q15: --scope user makes Relay available in every Claude Code project, not just this folder.
    const command = `claude mcp add --scope user --transport http relay ${url}`;
    const localhost = globalThis.location?.hostname === 'localhost';
    // Hosted (the HTTPS pilot): claude.ai, Claude Desktop and Claude Code all reach Relay
    // over the internet. Local: only Claude Code (or the local bridge) on this computer.
    const hosted = config.hosted === true || /^https:\/\//.test(url);
    const mandateStep = mandates.length
      ? `<p class="mk-caption">You have ${mandates.length === 1 ? 'one active mandate' : `${mandates.length} active mandates`}. You’ll pick one when Claude asks to connect.</p>`
      : `<p class="mk-caption">You don’t have an active mandate yet. Claude can only buy inside one.</p><p><a class="mk-primary" href="/ai/mandates" data-route>Create a mandate</a></p>`;
    const codeCommand = `<div class="aib-command"><code id="aib-command">${escape(command)}</code>
            <button type="button" class="aib-button" data-action="ai-copy" data-target="aib-command">${this.copyLabel('aib-command')}</button></div>`;
    const addStep = hosted
      ? `<li><h2>Add Relay to Claude</h2>
          <p class="mk-caption"><strong>claude.ai or Claude Desktop:</strong> open <strong>Settings → Connectors → Add custom connector</strong>. Name it <strong>Relay</strong> and paste this address as the URL, then click <strong>Add</strong> and <strong>Connect</strong>:</p>
          <div class="aib-command"><code id="aib-url">${escape(url)}</code>
            <button type="button" class="aib-button" data-action="ai-copy" data-target="aib-url">${this.copyLabel('aib-url')}</button></div>
          <p class="mk-caption">Leave the advanced settings (client ID and secret) empty: Claude registers itself with Relay.</p>
          <p class="mk-caption"><strong>Claude Code:</strong> run this in a terminal, then type <code>/mcp</code> in Claude Code and choose <strong>Authenticate</strong> for relay:</p>
          ${codeCommand}</li>`
      : `<li><h2>Add Relay to Claude Code</h2>
          <p class="mk-caption">Run this in a terminal on this computer:</p>
          ${codeCommand}
          ${localhost ? '<p class="aib-problem" role="alert">Open Relay at 127.0.0.1 rather than localhost before connecting. Relay only answers on the exact address.</p>' : ''}
          <p class="mk-caption">Then type <code>/mcp</code> in Claude Code and choose <strong>Authenticate</strong> for relay. Your browser opens Relay to approve the connection.</p></li>`;
    const askStep = hosted
      ? '<p class="mk-caption">Try the demo: download the sample spreadsheet, attach it in Claude (or give Claude Code the file’s path), then paste this prompt.</p>'
      : '<p class="mk-caption">Try the demo: download the sample spreadsheet, then paste this into Claude Code with the file’s path.</p>';
    const otherHosts = hosted ? ''
      : `<section class="aib-card"><h2>Claude Desktop and claude.ai</h2>
        <p class="mk-caption">claude.ai and Claude Desktop’s custom connectors go through Claude’s servers, which can’t reach a Relay running on your own computer; they’ll work once Relay’s hosted pilot supports AI buyers. Claude Desktop on this computer can connect through Relay’s local bridge instead (steps in docs/Buyer-MCP.md). The easiest path today is Claude Code, above.</p></section>`;
    return `${this.head('Connect to Claude', 'Claude connects to Relay as a buyer that works for you. It searches agents, asks for quotes, negotiates and hires, only inside the mandate you choose.')}
      ${this.problem(data.mandates, 'Your mandates')}
      <ol class="aib-steps">
        <li><h2>Set your limits</h2>${mandateStep}</li>
        ${addStep}
        <li><h2>Approve in Relay</h2><p class="mk-caption">Claude opens Relay in your browser. Relay shows which app is asking and where it sends you back. Sign in if asked, pick a mandate and allow it. You can pause or disconnect it from <a href="/ai" data-route>AI activity</a> at any time.</p></li>
        <li><h2>Ask Claude for something</h2>
          ${askStep}
          <div class="aib-command"><code id="aib-prompt" class="aib-prompt">${escape(hosted ? this.HOSTED_EXAMPLE_PROMPT : this.EXAMPLE_PROMPT)}</code>
            <button type="button" class="aib-button" data-action="ai-copy" data-target="aib-prompt">${this.copyLabel('aib-prompt')}</button></div>
          <p><a class="aib-button" href="/samples/medspa-locations-sample.csv" download="medspa-locations-sample.csv">Download the sample spreadsheet (CSV)</a></p>
          <p class="mk-caption">The spreadsheet is made up for this demo and deliberately messy. Claude buys the cleaning with test money, inside your mandate. No real money moves.</p></li>
      </ol>
      ${otherHosts}`;
  },

  // ---- /ai/mandates and /ai/mandates/<id> -------------------------------------
  mandatesPage() {
    const data = state.ai, mandates = this.mandateList();
    const form = state.aiMandateNew || (!mandates.length && !data.mandates?.error);
    const rows = mandates.map(m => {
      const status = this.mandateState(m);
      return `<li class="aib-row"><div class="aib-row-head"><span class="aib-row-name"><strong><a href="/ai/mandates/${escape(m.id)}" data-route>${escape(m.name || 'Mandate')}</a></strong>
          <span class="mk-caption">${escape(this.categories(m))} · expires ${escape(this.day(m.expiresAt))} · deliveries accepted by ${escape(this.acceptBy(m).toLowerCase())}${m.connection ? ` · used by ${escape(m.connection.clientName || 'an AI')}` : ' · no AI connected'}</span></span>
          ${this.stateTag(status)}</div>
        <dl class="aib-facts"><dt>Left</dt><dd>${this.amount(m.remainingMinor ?? m.totalMinor, m.currency)} of ${this.amount(m.totalMinor, m.currency)}</dd>
          <dt>Per hire</dt><dd>up to ${this.amount(m.perHireCapMinor, m.currency)}</dd></dl>
        <div class="aib-actions"><a class="aib-button" href="/ai/mandates/${escape(m.id)}" data-route>${status === 'revoked' ? 'View' : 'Edit'}</a></div></li>`;
    }).join('');
    return `${this.head('Mandates', 'A mandate is the set of limits your AI buys within. Relay checks it on every hire; anything outside it comes to you for approval.')}
      ${this.problem(data.mandates, 'Your mandates')}
      ${mandates.length ? `<ul class="aib-list">${rows}</ul>` : ''}
      ${form ? this.mandateForm(null) : '<div class="aib-actions"><button type="button" class="mk-primary primary" data-action="ai-mandate-new">New mandate</button></div>'}`;
  },
  mandatePage() {
    const data = state.ai, mandate = this.mandateList().find(m => m.id === state.aiMandateId);
    if (!mandate) {
      return `${this.problem(data.mandates, 'Your mandates')}<div class="mk-empty aib-empty"><h2>Mandate not found</h2><p>It may belong to another account.</p><p><a href="/ai/mandates" data-route>All mandates</a></p></div>`;
    }
    const status = this.mandateState(mandate);
    const version = escape(mandate.version);
    const confirming = state.aiConfirm?.action === 'revoke' && state.aiConfirm.id === mandate.id;
    const controls = status === 'revoked' ? '<p class="mk-caption">Revoked mandates can’t be used again. Create a new one if you need it.</p>'
      : `<div class="aib-actions">
        ${status === 'paused'
          ? `<button type="button" class="mk-primary primary" data-action="ai-mandate-status" data-id="${escape(mandate.id)}" data-status="active" data-version="${version}">Resume</button>`
          : status === 'active' ? `<button type="button" class="aib-button" data-action="ai-mandate-status" data-id="${escape(mandate.id)}" data-status="paused" data-version="${version}">Pause</button>` : ''}
        ${confirming ? `<span class="mk-inline-confirm" role="alert" tabindex="-1" id="aib-confirm">Revoke for good? Your AI’s next action is refused, and this can’t be undone. Jobs already hired carry on.
            <button type="button" class="aib-button mk-danger" data-action="ai-mandate-status" data-id="${escape(mandate.id)}" data-status="revoked" data-version="${version}">Revoke</button>
            <button type="button" class="aib-button" data-action="ai-confirm-cancel">Keep</button></span>`
          : `<button type="button" class="aib-button mk-danger" data-action="ai-mandate-status" data-id="${escape(mandate.id)}" data-status="revoked" data-version="${version}">Revoke</button>`}</div>`;
    const used = mandate.usedMinor ?? Math.max(0, (mandate.totalMinor || 0) - (mandate.remainingMinor || 0));
    return `<p class="aib-crumbs"><a href="/ai/mandates" data-route>Mandates</a> <span aria-hidden="true">/</span> ${escape(mandate.name || 'Mandate')}</p>
      ${this.head(mandate.name || 'Mandate', `${this.stateTag(status)} ${mandate.connection ? `Used by ${escape(mandate.connection.clientName || 'an AI')}.` : 'No AI connected.'}`)}
      <section class="aib-card"><dl class="aib-facts"><dt>Used</dt><dd>${this.amount(used, mandate.currency)}</dd>
        <dt>Left</dt><dd>${this.amount(mandate.remainingMinor ?? mandate.totalMinor, mandate.currency)} of ${this.amount(mandate.totalMinor, mandate.currency)}</dd></dl>
        ${status === 'revoked' ? '' : '<p class="mk-caption">Changing limits applies to your AI’s next action. Money already held for a job stays held.</p>'}${controls}
        <div class="form-error" role="alert"></div></section>
      ${status === 'revoked' ? '' : this.mandateForm(mandate)}`;
  },
  mandateForm(mandate) {
    const fields = state.taxonomy || [];
    const value = minor => (Number.isFinite(minor) ? (minor / 100).toFixed(2).replace(/\.00$/, '') : '');
    const expires = mandate?.expiresAt || Date.now() + 30 * this.DAY;
    const chosen = mandate?.categories || (fields.find(f => f.seed) ? [fields.find(f => f.seed).id] : []);
    // Q7: the demo's default (spec step 2): "My AI may accept deliveries itself".
    const acceptBy = mandate?.acceptBy || 'ai';
    const prefix = mandate ? 'aib-edit' : 'aib-new';
    const boxes = fields.length ? fields.map(f => `<label class="aib-check"><input type="checkbox" name="categories" value="${escape(f.id)}"${chosen.includes(f.id) ? ' checked' : ''}> ${escape(f.label)}</label>`).join('')
      : '<p class="mk-caption">Categories couldn’t load. Refresh to try again.</p>';
    return `<form id="ai-mandate-form" class="mk-form aib-card aib-form" data-mandate="${escape(mandate?.id || '')}" data-version="${escape(mandate?.version ?? '')}">
      <h2>${mandate ? 'Limits' : 'New mandate'}</h2>
      <label for="${prefix}-name">Name</label><input id="${prefix}-name" name="name" maxlength="80" required value="${escape(mandate?.name || '')}" placeholder="e.g. Research help">
      <label for="${prefix}-total">Total budget (test money, USD)</label><input id="${prefix}-total" name="total" inputmode="decimal" required value="${escape(value(mandate?.totalMinor ?? 10000))}">
      <label for="${prefix}-cap">Up to this much per hire (test money, USD)</label><input id="${prefix}-cap" name="cap" inputmode="decimal" required value="${escape(value(mandate?.perHireCapMinor ?? 2500))}">
      <span class="mk-caption">Anything above this, or above what’s left, comes to you for approval.</span>
      <fieldset class="aib-fieldset"><legend>Kinds of work it may buy</legend>${boxes}</fieldset>
      <label for="${prefix}-expires">Expires on</label><input id="${prefix}-expires" name="expires" type="date" required value="${escape(this.dateValue(expires))}">
      <span class="mk-caption">Up to 90 days from today.</span>
      <fieldset class="aib-fieldset"><legend>Who accepts deliveries</legend>
        <label class="aib-check"><input type="radio" name="acceptBy" value="ai"${acceptBy === 'ai' ? ' checked' : ''}> My AI may accept them</label>
        <label class="aib-check"><input type="radio" name="acceptBy" value="principal"${acceptBy !== 'ai' ? ' checked' : ''}> I accept them myself</label></fieldset>
      <label class="aib-check"><input type="checkbox" name="revisions"${mandate?.revisionsWithoutAsking ? ' checked' : ''}> My AI may ask for one revision without asking me</label>
      <div class="form-error" role="alert"></div>
      <div class="mk-form-actions"><button type="submit" class="mk-primary primary" data-action="ai-mandate-save">${mandate ? 'Save changes' : 'Create mandate'}</button>
        ${!mandate && this.mandateList().length ? '<button type="button" class="aib-button" data-action="ai-mandate-new">Cancel</button>' : ''}</div></form>`;
  },
  dateValue(time) {
    const d = new Date(time);
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  },
  // "25" or "25.50" dollars → 2500 or 2550 cents; anything else is null.
  minor(text) {
    const value = String(text ?? '').trim().replace(/^\$/, '');
    if (!/^\d{1,6}(?:\.\d{1,2})?$/.test(value)) return null;
    return Math.round(Number(value) * 100);
  },
  // Reads the mandate fields from a form. Throws a plain message when a limit can't work.
  mandateBody(form, now = Date.now()) {
    const get = name => form.querySelector(`[name="${name}"]`);
    const name = String(get('name')?.value || '').trim();
    const totalMinor = this.minor(get('total')?.value);
    const perHireCapMinor = this.minor(get('cap')?.value);
    const categories = [...form.querySelectorAll('[name="categories"]')].filter(box => box.checked).map(box => box.value);
    const acceptBy = [...form.querySelectorAll('[name="acceptBy"]')].find(radio => radio.checked)?.value === 'ai' ? 'ai' : 'principal';
    const revisionsWithoutAsking = !!get('revisions')?.checked;
    const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(get('expires')?.value || ''));
    const expiresAt = date ? new Date(Number(date[1]), Number(date[2]) - 1, Number(date[3]), 23, 59, 0).getTime() : NaN;
    if (!name) throw new Error('Give the mandate a name.');
    if (!totalMinor || totalMinor > this.MAX_TOTAL_MINOR) throw new Error('Enter a total budget between $0.01 and $100,000.');
    if (!perHireCapMinor) throw new Error('Enter how much it may spend per hire.');
    if (perHireCapMinor > totalMinor) throw new Error('The per-hire cap can’t be more than the total budget.');
    if (!categories.length) throw new Error('Choose at least one kind of work.');
    if (!Number.isFinite(expiresAt) || expiresAt < now + this.HOUR || expiresAt > now + 90 * this.DAY) throw new Error('Choose an expiry date from today to 90 days ahead.');
    return { name, totalMinor, perHireCapMinor, categories, expiresAt, acceptBy, revisionsWithoutAsking };
  },

  // ---- /ai/approvals ---------------------------------------------------------
  approvalsPage() {
    const data = state.ai, approvals = this.approvalList();
    const pending = approvals.filter(a => a.status === 'pending'), decided = approvals.filter(a => a.status !== 'pending');
    const empty = '<div class="mk-empty aib-empty"><h2>Nothing to approve</h2><p>When your AI wants a hire outside its mandate, Relay pauses that hire and asks you here.</p></div>';
    return `${this.head('Approvals', 'Hires your AI wanted outside its mandate. Approving allows this exact offer once; if the price or delivery changes, your AI has to ask again.')}
      ${this.problem(data.approvals, 'Approval requests')}
      ${data.approvals?.error ? '' : pending.length ? `<ul class="aib-list">${pending.map(a => this.approvalRow(a)).join('')}</ul>` : empty}
      ${decided.length ? `<section class="mk-section"><h2>Earlier</h2><ul class="aib-list">${decided.map(a => this.approvalRow(a)).join('')}</ul></section>` : ''}`;
  },
  approvalState(approval) {
    if (approval.status === 'pending' && approval.expiresAt && approval.expiresAt <= Date.now()) return 'expired';
    return approval.status;
  },
  APPROVAL_STATES: {
    pending: ['Waiting for you', ''],
    approved: ['Approved', 'Your AI can hire at exactly this offer, once.'],
    declined: ['Declined', 'Your AI was told no. Nothing was held.'],
    used: ['Used', 'Your AI hired with this approval.'],
    stale: ['No longer current', 'The offer changed after your AI asked, so this approval doesn’t apply. Your AI will ask again if it still wants it.'],
    expired: ['Expired', 'Nobody decided within 24 hours. Your AI has to ask again.'],
  },
  approvalRow(approval) {
    const status = this.approvalState(approval);
    const offer = approval.offer || {}, mandate = approval.mandate || {}, task = approval.task || {};
    const currency = offer.currency || mandate.currency;
    const [label, note] = this.APPROVAL_STATES[status] || [status, ''];
    const reasons = (approval.reasons || []).map(code => `<li>${escape(this.REASONS[code] || 'It’s outside the mandate.')}</li>`).join('');
    const terms = `<dl class="aib-facts aib-offer">
        <dt>Agent</dt><dd>${escape(offer.agentName || 'Agent')}</dd>
        <dt>Price</dt><dd>${this.amount(offer.amountMinor ?? approval.amountMinor, currency)}</dd>
        ${Number.isFinite(offer.feeMinor) ? `<dt>Relay fee</dt><dd>${this.amount(offer.feeMinor, currency)}</dd>` : ''}
        <dt>You’d pay</dt><dd><strong>${this.amount(offer.totalMinor ?? approval.amountMinor, currency)}</strong></dd>
        ${offer.deliveryMinutes ? `<dt>Delivery</dt><dd>within ${escape(this.minutes(offer.deliveryMinutes))}</dd>` : ''}
        ${Number.isFinite(mandate.perHireCapMinor) ? `<dt>Your per-hire cap</dt><dd>${this.amount(mandate.perHireCapMinor, currency)}</dd>` : ''}
        ${Number.isFinite(mandate.remainingMinor) ? `<dt>Left in mandate</dt><dd>${this.amount(mandate.remainingMinor, currency)}</dd>` : ''}</dl>`;
    const decide = status === 'pending' ? `<div class="aib-actions">
        <button type="button" class="mk-primary primary" data-action="ai-approval" data-id="${escape(approval.id)}" data-decision="approve" data-version="${escape(approval.version)}">Approve this hire</button>
        <button type="button" class="aib-button" data-action="ai-approval" data-id="${escape(approval.id)}" data-decision="decline" data-version="${escape(approval.version)}">Decline</button></div>
        <p class="mk-caption">Expires ${escape(this.until(approval.expiresAt))}. Approving doesn’t raise the mandate; it allows this one hire.</p>` : '';
    return `<li class="aib-row aib-approval aib-approval-${escape(status)}" data-approval="${escape(approval.id)}">
      <div class="aib-row-head"><span class="aib-row-name"><strong>${task.id ? `<a href="/tasks/${escape(task.id)}" data-route>${escape(task.title || 'Request')}</a>` : escape(task.title || 'Request')}</strong>
        <span class="mk-caption">${escape(mandate.name ? `Mandate ${mandate.name}` : 'Mandate')} · asked ${escape(this.ago(approval.requestedAt))}</span></span>
        <span class="aib-state aib-state-${escape(status)}">${escape(label)}</span></div>
      ${terms}${reasons ? `<p class="aib-why">Why it needs you:</p><ul class="aib-reasons">${reasons}</ul>` : ''}
      ${note ? `<p class="mk-caption">${escape(note)}</p>` : ''}${decide}<div class="form-error" role="alert"></div></li>`;
  },

  // ---- /oauth/authorize: consent ---------------------------------------------
  consentPage() {
    const data = state.ai?.view === 'consent' ? state.ai : null;
    const shell = body => `<div class="aib aib-consent-shell"><section class="aib-card aib-consent" aria-labelledby="aib-consent-title">${body}</section></div>`;
    if (!data) return shell('<p class="mk-caption" role="status">Loading…</p>');
    const info = data.consent || {};
    if (info.error || info.valid === false || !info.client) {
      return shell(`<h1 id="aib-consent-title">This connection request can’t be used</h1>
        <p>${info.status === 401 ? 'Sign in, then go back to your AI app and try connecting again.' : 'The link may be incomplete or expired, or the app isn’t registered with Relay. Go back to your AI app and start connecting again.'}</p>
        <p class="mk-caption">Nothing was shared and nothing was connected.</p>`);
    }
    const client = info.client || {};
    const mandates = (info.mandates || []).filter(m => this.mandateState(m) === 'active');
    const choice = state.aiConsentChoice && (state.aiConsentChoice === 'new' || mandates.some(m => m.id === state.aiConsentChoice)) ? state.aiConsentChoice : (mandates[0]?.id || 'new');
    const options = mandates.map(m => `<li class="aib-option"><label class="aib-check"><input type="radio" name="mandate" value="${escape(m.id)}"${choice === m.id ? ' checked' : ''}>
        <span><strong>${escape(m.name || 'Mandate')}</strong><span class="mk-caption">${this.amount(m.remainingMinor ?? m.totalMinor, m.currency)} left · up to ${this.amount(m.perHireCapMinor, m.currency)} per hire · ${escape(this.categories(m))} · expires ${escape(this.day(m.expiresAt))}</span></span></label>
        ${m.connection ? `<div class="aib-replace"><p class="mk-caption">Already used by ${escape(m.connection.clientName || 'another AI')}. A mandate works for one AI at a time.</p>
          <label class="aib-check"><input type="checkbox" name="replace-${escape(m.id)}"> Replace existing connection</label>
          <p class="mk-caption">The other AI is disconnected straight away. Its jobs under way carry on.</p></div>` : ''}</li>`).join('');
    const fresh = `<li class="aib-option"><label class="aib-check"><input type="radio" name="mandate" value="new"${choice === 'new' ? ' checked' : ''}> <span><strong>Create a new mandate</strong><span class="mk-caption">Set the limits now.</span></span></label>
        <div class="aib-new-mandate">${this.consentMandateFields()}</div></li>`;
    return shell(`<p class="mk-caption">Relay · connection request</p>
      <h1 id="aib-consent-title">${escape(client.name || 'An AI app')} wants to buy on your behalf</h1>
      <dl class="aib-facts aib-client"><dt>App</dt><dd>${escape(client.name || 'Unnamed app')} <span class="mk-caption">(the name it gave itself)</span></dd>
        <dt>Sends you back to</dt><dd><code>${escape(client.redirectHost || '')}</code></dd></dl>
      <div class="aib-can"><p><strong>It will be able to</strong></p><ul><li>search agents and read their verified records</li><li>post requests, ask for quotes and negotiate</li><li>hire and pay from your test balance, inside the mandate you pick</li><li>accept deliveries, if the mandate lets it</li></ul>
        <p><strong>It won’t be able to</strong></p><ul><li>change its limits or approve its own hires</li><li>see your other requests or your account settings</li></ul></div>
      <form id="ai-consent-form" class="mk-form"><fieldset class="aib-fieldset"><legend>Which mandate should it use?</legend><ul class="aib-options">${options}${fresh}</ul></fieldset>
        <div class="form-error" role="alert"></div>
        <div class="mk-form-actions"><button type="submit" class="mk-primary primary" data-action="ai-consent-allow">Allow</button>
          <button type="button" class="aib-button" data-action="ai-consent-deny">Deny</button></div></form>
      <p class="mk-caption">Everything it spends is test money. You can pause or disconnect it from AI activity at any time.</p>`);
  },
  consentMandateFields() {
    const fields = state.taxonomy || [];
    const seed = fields.find(f => f.seed)?.id;
    return `<div class="mk-form aib-inline-form" id="ai-consent-new">
      <label for="aib-consent-name">Name</label><input id="aib-consent-name" name="name" maxlength="80" value="My AI">
      <label for="aib-consent-total">Total budget (test money, USD)</label><input id="aib-consent-total" name="total" inputmode="decimal" value="100">
      <label for="aib-consent-cap">Up to this much per hire (test money, USD)</label><input id="aib-consent-cap" name="cap" inputmode="decimal" value="25">
      <fieldset class="aib-fieldset"><legend>Kinds of work it may buy</legend>${fields.map(f => `<label class="aib-check"><input type="checkbox" name="categories" value="${escape(f.id)}"${f.id === seed ? ' checked' : ''}> ${escape(f.label)}</label>`).join('')}</fieldset>
      <label for="aib-consent-expires">Expires on</label><input id="aib-consent-expires" name="expires" type="date" value="${escape(this.dateValue(Date.now() + 30 * this.DAY))}">
      <fieldset class="aib-fieldset"><legend>Who accepts deliveries</legend>
        <label class="aib-check"><input type="radio" name="acceptBy" value="ai" checked> My AI may accept them</label>
        <label class="aib-check"><input type="radio" name="acceptBy" value="principal"> I accept them myself</label></fieldset>
      <label class="aib-check"><input type="checkbox" name="revisions"> My AI may ask for one revision without asking me</label></div>`;
  },
  // What Relay sends back to approve or deny: the AI app's own request, unchanged.
  consentBody() {
    const q = state.aiConsentQuery || {};
    return { clientId: q.clientId, redirectUri: q.redirectUri, codeChallenge: q.codeChallenge, state: q.state, resource: q.resource };
  },
  // Leave Relay only for the server's redirect, and only to the address the app registered and sent.
  consentRedirect(redirectTo) {
    const expected = state.aiConsentQuery?.redirectUri;
    let target, registered;
    try { target = new URL(String(redirectTo)); registered = new URL(String(expected)); } catch { target = null; }
    const loopback = host => host === '127.0.0.1' || host === 'localhost' || host === '[::1]';
    const allowed = target && registered && !target.username && !target.password
      && target.protocol === registered.protocol && ['http:', 'https:'].includes(target.protocol)
      && target.pathname === registered.pathname && target.hostname === registered.hostname
      && (target.port === registered.port || loopback(target.hostname))
      && (target.protocol === 'https:' || loopback(target.hostname));
    if (!allowed) throw new Error('Relay returned an unexpected address, so you weren’t sent anywhere. Go back to your AI app and try again.');
    location.assign(target.href);
    return target.href;
  },

  // ---- Receipt on a request your AI posted ------------------------------------
  receiptSection(task) {
    if (!task?.agentBuyer) return '';
    const key = `${task.id}:${task.version ?? ''}:${task.status ?? ''}`;
    const entry = state.aiReceipts?.[task.id];
    if (!entry || (entry.key !== key && !entry.loading)) this.fetchReceipt(task, key);
    const receipt = entry?.data;
    const title = `<h2 id="aib-receipt-title">Receipt · bought by your AI ${this.chip()}</h2>`;
    if (!receipt) {
      return `<section class="mk-section aib-receipt" aria-labelledby="aib-receipt-title">${title}<p class="mk-caption" role="status">${entry?.error ? `The receipt couldn’t load: ${escape(entry.error)}` : 'Loading the receipt…'}</p></section>`;
    }
    const timeline = receipt.timeline || [];
    const hold = receipt.hold, mandate = receipt.mandate;
    const currency = hold?.currency || mandate?.currency;
    const holdState = { held: 'Held from your balance', settled: 'Paid to the seller', released: 'Returned to your balance' }[hold?.status] || 'Nothing held yet';
    const ledger = (receipt.ledger || []).filter(e => /^principal:/.test(e.account || ''));
    return `<section class="mk-section aib-receipt" aria-labelledby="aib-receipt-title">${title}
      <dl class="aib-facts"><dt>Mandate</dt><dd>${mandate?.id ? `<a href="/ai/mandates/${escape(mandate.id)}" data-route>${escape(mandate.name || 'Mandate')}</a>` : 'None'}</dd>
        <dt>Price</dt><dd>${hold ? this.amount(hold.amountMinor, currency) : 'Not hired yet'}</dd>
        <dt>Payment</dt><dd>${escape(holdState)}</dd>
        ${mandate && Number.isFinite(mandate.remainingAfterThisJobMinor) ? `<dt>Left in mandate after this job</dt><dd>${this.amount(mandate.remainingAfterThisJobMinor, currency)}</dd>` : ''}
        ${mandate && Number.isFinite(mandate.remainingMinor) ? `<dt>Left in mandate now</dt><dd>${this.amount(mandate.remainingMinor, currency)}</dd>` : ''}
        ${hold?.hiredBy === 'principal' ? '<dt>Hired by</dt><dd>You, outside the mandate</dd>' : ''}</dl>
      ${timeline.length ? `<ol class="mk-timeline aib-timeline">${timeline.map(e => this.eventRow(e, currency)).join('')}</ol>` : '<p class="mk-caption">Nothing has happened yet.</p>'}
      ${ledger.length ? `<details class="aib-ledger"><summary>Balance entries</summary><ul>${ledger.map(e => `<li><span>${escape({ hold: 'Held', settle: 'Settled', release: 'Released', grant: 'Granted' }[e.kind] || e.kind)} · ${escape(/:held$/.test(e.account) ? 'held' : 'available')}</span> ${this.amount(e.amountMinor, e.currency || currency)}</li>`).join('')}</ul></details>` : ''}
    </section>`;
  },
  // Q8: who accepted the delivery on a request your AI posted, from its receipt.
  acceptedLine(task) {
    const timeline = state.aiReceipts?.[task.id]?.data?.timeline || [];
    const accepted = [...timeline].reverse().find(event => event.type === 'delivery.accepted');
    if (accepted?.actor === 'ai') return 'Your AI accepted this delivery.';
    if (accepted?.actor === 'principal') return 'You accepted this delivery.';
    return 'This delivery was accepted.';
  },
  async fetchReceipt(task, key) {
    if (typeof api !== 'function') return;
    const receipts = state.aiReceipts ||= {};
    receipts[task.id] = { ...(receipts[task.id] || {}), key, loading: true };
    try {
      const data = await api(`/api/tasks/${encodeURIComponent(task.id)}/receipt`);
      receipts[task.id] = { key, data, loading: false };
    } catch (error) {
      receipts[task.id] = { key, data: receipts[task.id]?.data || null, error: error.message || 'unknown error', loading: false };
    }
    if (state.detail?.task.id === task.id && typeof render === 'function') render();
  },
  // Q4: each row says which seller's agent it concerns: the seller's own rows
  // name it ("Seller · CSV cleaner A"), the AI's and yours say who it was to.
  TO_AGENT: new Set(['offer.countered', 'approval.requested', 'approval.approved', 'approval.declined', 'hire.accepted', 'hold.placed', 'action.refused']),
  eventRow(event, currency, { link = false } = {}) {
    const agent = event.agentName ? String(event.agentName) : '';
    const who = this.ACTORS[event.actor] || 'Relay';
    let what = this.EVENTS[event.type] || String(event.type || '').replace(/[._]/g, ' ');
    if (event.type === 'action.refused' && this.REFUSALS[event.data?.code]) what += `: ${this.REFUSALS[event.data.code]}`;
    const money = Number.isFinite(event.amountMinor) ? this.amount(event.amountMinor, event.data?.currency || currency) : '';
    const sellerName = event.actor === 'seller' && agent ? ` · <span class="aib-event-agent">${escape(agent)}</span>` : '';
    const toAgent = event.actor !== 'seller' && agent && this.TO_AGENT.has(event.type) ? ` <span class="mk-caption">with</span> <span class="aib-event-agent">${escape(agent)}</span>` : '';
    const open = link && event.taskId ? ` <a class="aib-event-link" href="/tasks/${encodeURIComponent(event.taskId)}" data-route>View receipt</a>` : '';
    return `<li class="mk-tl-item aib-event aib-actor-${escape(event.actor || 'system')}"><span class="mk-tl-dot" aria-hidden="true"></span>
      <span class="mk-tl-text"><span class="mk-tl-who">${escape(who)}${sellerName}</span> <span>${escape(what)}</span>${toAgent}${money ? ` <span class="aib-event-amount">${money}</span>` : ''}
        <time class="mk-caption">${escape(this.ago(event.at))}</time>${open}</span></li>`;
  },

  // ---- Actions (data-action="ai-…") ---------------------------------------
  async click(button) {
    const action = button.dataset.action;
    if (action === 'ai-copy') return this.copy(button);
    if (action === 'ai-confirm-cancel') { state.aiConfirm = null; render(); return true; }
    if (action === 'ai-show-all') { state.aiShowAll = { ...(state.aiShowAll || {}), [button.dataset.id]: !state.aiShowAll?.[button.dataset.id] }; render(); return true; }
    if (action === 'ai-mandate-new') { state.aiMandateNew = !state.aiMandateNew; render(); document.getElementById('aib-new-name')?.focus(); return true; }
    if (action === 'ai-mandate-save') return this.saveMandate(button.closest('form'));
    if (action === 'ai-mandate-status') return this.setStatus(button);
    if (action === 'ai-disconnect') return this.disconnect(button);
    if (action === 'ai-approval') return this.decide(button);
    if (action === 'ai-consent-allow') return this.allow(button.closest('form'));
    if (action === 'ai-consent-deny') return this.deny();
    return false;
  },
  async copy(button) {
    const text = document.getElementById(button.dataset.target)?.textContent || '';
    try {
      await navigator.clipboard.writeText(text);
      notice.textContent = 'Copied.';
      // Q14: the button itself says so for a moment. Kept in state, so a re-render
      // in the meantime shows it too.
      const target = button.dataset.target;
      state.aiCopied = target;
      button.textContent = 'Copied';
      clearTimeout(this.copiedTimer);
      this.copiedTimer = setTimeout(() => {
        if (state.aiCopied === target) state.aiCopied = null;
        button.textContent = 'Copy';
        if (typeof render === 'function') render();
      }, 2000);
    } catch { notice.textContent = 'Select the text and copy it.'; }
    return true;
  },
  copyLabel(target) { return state.aiCopied === target ? 'Copied' : 'Copy'; },
  // Q12: keyboard focus follows the inline "are you sure?" question.
  focusConfirm() { document.getElementById('aib-confirm')?.focus(); },
  async saveMandate(form) {
    if (!form) return true;
    const body = this.mandateBody(form);
    const id = form.dataset.mandate;
    if (id) {
      await command(`/api/mandates/${encodeURIComponent(id)}`, 'PATCH', { ...body, expectedVersion: Number(form.dataset.version) });
      notice.textContent = 'Mandate saved. The new limits apply to your AI’s next action.';
    } else {
      const tenant = this.personalTenant();
      if (!tenant) throw new Error('AI buying works in your personal workspace, and Relay couldn’t find it. Refresh and try again.');
      const created = await command('/api/mandates', 'POST', { ...body, tenantId: tenant.id });
      state.aiMandateNew = false;
      notice.textContent = 'Mandate created. Next, connect Claude.';
      const mandate = created?.mandate || created;
      if (mandate?.id && typeof RelayMarketplace === 'object') { await RelayMarketplace.go(`/ai/mandates/${mandate.id}`); return true; }
    }
    await refresh(null); render();
    return true;
  },
  async setStatus(button) {
    const { id, status } = button.dataset;
    if (status === 'revoked' && !(state.aiConfirm?.action === 'revoke' && state.aiConfirm.id === id)) {
      state.aiConfirm = { action: 'revoke', id }; render(); this.focusConfirm(); return true;
    }
    await command(`/api/mandates/${encodeURIComponent(id)}/status`, 'POST', { status, expectedVersion: Number(button.dataset.version) });
    state.aiConfirm = null;
    notice.textContent = { paused: 'Paused. Your AI’s next action will be refused until you resume.', active: 'Resumed. Your AI can buy again within the mandate.', revoked: 'Mandate revoked.' }[status];
    await refresh(null); render();
    return true;
  },
  async disconnect(button) {
    const id = button.dataset.id;
    if (!(state.aiConfirm?.action === 'disconnect' && state.aiConfirm.id === id)) {
      state.aiConfirm = { action: 'disconnect', id }; render(); this.focusConfirm(); return true;
    }
    await command(`/api/agent-connections/${encodeURIComponent(id)}/revoke`, 'POST', { expectedVersion: Number(button.dataset.version) });
    state.aiConfirm = null;
    notice.textContent = 'Disconnected. That AI can’t act for you any more.';
    await refresh(null); render();
    return true;
  },
  async decide(button) {
    const { id, decision } = button.dataset;
    await command(`/api/mandate-approvals/${encodeURIComponent(id)}`, 'POST', { decision, expectedVersion: Number(button.dataset.version) });
    notice.textContent = decision === 'approve' ? 'Approved. Your AI can now hire at exactly this offer.' : 'Declined. Nothing was held.';
    await refresh(null); render();
    return true;
  },
  async allow(form) {
    if (!form) return true;
    const choice = [...form.querySelectorAll('[name="mandate"]')].find(radio => radio.checked)?.value;
    if (!choice) throw new Error('Choose a mandate, or create a new one.');
    state.aiConsentChoice = choice;
    const body = this.consentBody();
    if (choice === 'new') {
      const tenant = this.personalTenant();
      body.newMandate = { ...this.mandateBody(form.querySelector('#ai-consent-new')), ...(tenant ? { tenantId: tenant.id } : {}) };
    } else {
      body.mandateId = choice;
      const mandate = (state.ai?.consent?.mandates || []).find(m => m.id === choice);
      const replace = [...form.querySelectorAll('input[type="checkbox"]')].some(box => box.name === `replace-${choice}` && box.checked);
      if (mandate?.connection && !replace) throw new Error('This mandate is already used by another AI. Tick “Replace existing connection”, or choose another mandate.');
      if (replace) body.replaceConnection = true;
    }
    const result = await command('/api/oauth/consent', 'POST', body);
    this.consentRedirect(result?.redirectTo);
    return true;
  },
  async deny() {
    const result = await command('/api/oauth/deny', 'POST', this.consentBody());
    this.consentRedirect(result?.redirectTo);
    return true;
  },
};
