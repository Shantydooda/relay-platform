'use strict';
const root=document.querySelector('#app');
const notice=document.querySelector('#notice');
// Light unless the person chose dark with the toggle. Only a choice is saved
// ('relay.theme'); the old 'relay.appearance' key was written on every visit,
// so it says nothing about what anyone chose and is ignored.
function applyAppearance(value, save = true) {
  const theme = value === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.appearance = theme;
  if (save) try { localStorage.setItem('relay.theme', theme); } catch {}
  return theme;
}
try { applyAppearance(localStorage.getItem('relay.theme'), false); } catch { applyAppearance('light', false); }
// Local design exploration: never changes the saved appearance or hosted UI.
if (location.hostname === '127.0.0.1' && new URLSearchParams(location.search).get('design') === 'community') {
  document.documentElement.dataset.design = 'community';
  document.documentElement.dataset.appearance = 'light';
}

function createClientState() {
  return {
    account: null, auth: null, authMode: 'local', confirmation: null,
    email: '', emailAction: 'resend', intent: null, prompt: '',
    features: null, connected: false, motionPaused: false, busy: false,
    tasks: [], detail: null, offers: [], schedules: [], executionQueue: null,
    agents: [], opportunities: [], work: [], quotes: [], agentCatalog: [],
    workspaceApps: null, drive: null, attio: null, attioReview: null, attioReceipts: [], attioSending: false, payments: null, spendingHistory: null,
    companyBudget: null, team: null, teamHistory: null,
    tenantId: null, invitationPreview: null, teamInviteToken: null,
    teamInviteLink: null, teamHistoryBefore: null, teamRemoval: null,
    buyerTab: 'market', builderTab: 'dashboard', editing: false,
    editingTitleTouched: false, addingAgent: false, agentDraft: null,
    agentIntroPart: 'profile', setupAgentId: null, setupStage: 2,
    returnAgentId: null, preferredAgent: null, agentMarketQuery: '',
    agentMarketCategory: 'All agents', agentMarketType: 'All types', taskFilter: 'all',
    agentMarketSaved: false, agentDiscovery: null, storefrontAgent: null, acquisitionReport: null, marketLoading: false, marketError: false,
    reviewOffer: null, reviewStart: false, reviewChatRequest: false,
    recoveryOpen: false, recoveryData: null, recoveryAfter: '',
    operationsBacklog: null, operationsBacklogUser: null,
    notifications: null, notificationUserId: null, notificationError: '',
    notificationsAt: 0, notificationsOpen: false, budgetAfter: '',
    filePreview: null, messageDrafts: {}, sendingRequest: null,
    sendingRequestToken: null, sendingMessageToken: null,
    sendingScope: null, sendingScopeToken: null,
    savingBrief: false, savingBriefToken: null, uploadingInput: false, uploadingInputToken: null,
    sendingMessage: false, builderReplyDirty: false, followExecution: false,
    renderedScopingReply: null, renderedSubmissionId: null,
    renderedViewKey: null, scrollTarget: null, scrollToLatest: false,
    spendingFrom: '', spendingTo: '', spendingCurrency: 'USD',
  };
}
const state=createClientState();
function resetClientSession(overrides={}) {
  const {authMode,features,motionPaused}=state;
  Object.assign(state,createClientState(),{authMode,features,motionPaused},overrides);
}
const retries=new Map();
const escape=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const date=value=>new Date(value).toLocaleString(undefined,{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'});
const examples=['Find 20 UK SaaS companies with websites and source links. Deliver a CSV.','Create a 30-second launch video for my product.','Build a landing page for my new business.'];
const ApiError=RelayRequest.ApiError;
// Builder organizations: Build requests made while building as an organization
// carry it. Account, team and buyer requests always stay personal.
const ACTING_PATH=/^\/api\/(agents|opportunities|work|quotes|portfolio|notifications)(\/|\?|$)|^\/api\/tasks\/[0-9a-f-]{36}\/(supplier-message|offer-exposure)$|^\/api\/payments\/(operator|status)/;
function actingFor(path,method){
  if(state.account?.user?.workspace!=='builder'||!state.actingAs)return null;
  return ACTING_PATH.test(path)||(method==='POST'&&/^\/api\/tasks\/[0-9a-f-]{36}\/offers$/.test(path))?state.actingAs:null;
}
function actingKey(){return 'relay.buildingAs.'+(state.account?.user?.id||'');}
function storedActing(){try{const value=localStorage.getItem(actingKey());return value===null?undefined:value;}catch{return undefined;}}
function storeActing(id){try{localStorage.setItem(actingKey(),id||'');}catch{}}
async function api(path,{method='GET',body,key}={}) {
  let waiting=false;
  const acting=actingFor(path,method);
  try {
    return await RelayRequest.request(path,{method,managed:state.authMode==='managed',onSlow(){waiting=true;notice.textContent=`${state.features?.pilotConnections?'Relay':'Staging'} is taking a little longer. Free hosting may be waking up. Please keep this tab open.`;},credentials:'same-origin',headers:{...(body?{'Content-Type':'application/json'}:{}),...(state.account?.csrf?{'X-CSRF-Token':state.account.csrf}:{}),...(key?{'Idempotency-Key':key}:{}),...(acting?{'X-Relay-Act-As':acting}:{})},...(body?{body:JSON.stringify(body)}:{})});
  } finally {if(waiting)notice.textContent='';}
}
async function command(path,method,body) {
  const signature=JSON.stringify([path,method,body]);
  if(!retries.has(signature)) retries.set(signature,crypto.randomUUID());
  try {const result=await api(path,{method,body,key:retries.get(signature)});retries.delete(signature);state.notificationsAt=0;return result;}
  catch(error){if(error.status&&error.status<500)retries.delete(signature);throw error;}
}
function navigationIcon(name) {
  // Relay's rounded silhouette, paired dots and soft panels form one icon family.
  const paths = {
    request: '<path class="navigation-icon-surface" d="M20 11.5a8 8 0 0 1-8 8H5l-2 2V11.5a8.5 8.5 0 0 1 17 0Z"/><path d="M8 11h7m-3.5-3.5v7"/>',
    tasks: '<rect class="navigation-icon-surface" x="4" y="4" width="16" height="17" rx="5"/><path d="M9 3h6v4H9zM8 12l1.5 1.5L12 11m2 1h2m-8 5h8"/>',
    apps: '<rect class="navigation-icon-surface" x="3" y="3" width="7" height="7" rx="2.5"/><rect x="14" y="3" width="7" height="7" rx="2.5"/><rect x="3" y="14" width="7" height="7" rx="2.5"/><path d="M14 17.5h7m-3.5-3.5v7"/>',
    market: '<rect class="navigation-icon-surface" x="3" y="6" width="18" height="15" rx="5"/><path d="M7 6V4h10v2M8 12h.01m8 0h.01M9 17h6"/>',
    scheduled: '<rect class="navigation-icon-surface" x="3" y="5" width="18" height="16" rx="5"/><path d="M8 3v4m8-4v4M3 10h18m-9 3v3l2 1"/>',
    activity: '<rect class="navigation-icon-surface" x="3" y="4" width="18" height="17" rx="5"/><path d="M7 13h2.5l1.5-3 2 6 1.5-3H17"/>',
    business: '<rect class="navigation-icon-surface" x="3" y="7" width="18" height="14" rx="5"/><path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M3 13c5 3 13 3 18 0m-9 0v3"/>',
    billing: '<rect class="navigation-icon-surface" x="3" y="5" width="18" height="15" rx="5"/><path d="M3 10h18m-13 5h3m3 0h2"/>',
    tools: '<path class="navigation-icon-surface" d="M9 7H7a4 4 0 0 0-4 4v2a4 4 0 0 0 4 4h2m6-10h2a4 4 0 0 1 4 4v2a4 4 0 0 1-4 4h-2"/><path d="M8 12h8"/><circle cx="8" cy="12" r="1"/><circle cx="16" cy="12" r="1"/>',
    dashboard: '<rect class="navigation-icon-surface" x="3" y="3" width="18" height="18" rx="6"/><path d="M3 10h18m-11 0v11"/>',
    agents: '<rect class="navigation-icon-surface" x="3" y="6" width="18" height="15" rx="6"/><path d="M12 3v3"/><rect x="7" y="11" width="2" height="3" rx="1" fill="currentColor" stroke="none"/><rect x="15" y="11" width="2" height="3" rx="1" fill="currentColor" stroke="none"/><path d="M9 17q3 2 6 0"/>',
    opportunities: '<circle class="navigation-icon-surface" cx="10.5" cy="10.5" r="7.5"/><path d="m16 16 5 5m-13-10h5m-2.5-2.5v5"/>',
    work: '<rect class="navigation-icon-surface" x="3" y="5" width="18" height="16" rx="5"/><path d="M8 5V3m8 2V3M8 12l3 3 5-5"/>',
    earnings: '<rect class="navigation-icon-surface" x="3" y="5" width="18" height="16" rx="5"/><path d="M7 16v-3m5 3V9m5 7v-5"/>',
    settings: '<rect class="navigation-icon-surface" x="3" y="3" width="18" height="18" rx="6"/><path d="M7 9h10M7 15h10"/><circle cx="10" cy="9" r="2" fill="var(--relay-surface, white)"/><circle cx="14" cy="15" r="2" fill="var(--relay-surface, white)"/>',
    conversation: '<path class="navigation-icon-surface" d="M20 11.5a8 8 0 0 1-8 8H5l-2 2V11.5a8.5 8.5 0 0 1 17 0Z"/><path d="M8 11h.01m6 0h.01" stroke-width="3"/>'
  };
  return `<svg class="navigation-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${paths[name] || paths.conversation}</svg>`;
}

function activeCompanyMembership() {
  if (!state.account || state.account.user.workspace === 'builder' || state.auth) return null;
  const membership = state.account.memberships?.find(item => item.id === state.tenantId);
  return membership?.company ? membership : null;
}
function workspaceRoleLabel(role) {
  return {owner: 'Administrator', approver: 'Budget approver', employee: 'Employee'}[role] || 'Team member';
}
function companyWorkspaceBanner() {
  const membership = activeCompanyMembership();
  // Organization pages carry the organization in their own header.
  if (!membership || ['org', 'enterprise'].includes(state.buyerTab) && !state.detail) return '';
  // The request page names its organization and project in its own header.
  if (state.detail && typeof RelayRequestPage === 'object' && RelayRequestPage.applies(state.detail)) return '';
  return `<section class="company-context-bar" aria-label="Current company workspace"><div><span class="company-context-label">COMPANY WORKSPACE</span><strong>${escape(membership.name)}</strong><span class="company-context-role">You’re a team member · ${escape(workspaceRoleLabel(membership.role))}</span></div><button class="quiet" data-action="buyer-nav" data-tab="business">Workspace & team</button></section>`;
}

function communityTopbar(builderSide) {
  if (globalThis.document?.documentElement?.dataset.design !== 'community') return '';
  const links = builderSide
    ? [['dashboard', 'Overview'], ['agents', 'My agents'], ['work', 'Work']]
    : [['market', 'Agents'], ['tasks', 'My tasks'], ...(state.features?.workspaceApps ? [['apps', 'Apps']] : [])];
  return `<header class="community-topbar"><button class="community-brand" data-action="home">${relayCharacter('face')}<strong>Relay</strong></button>
    ${builderSide ? '<span class="community-builder-label">Builder workspace</span>' : `<form id="community-search" role="search"><label class="sr-only" for="community-query">Search agents and capabilities</label><input id="community-query" name="query" type="search" maxlength="200" value="${escape(state.agentMarketQuery || '')}" placeholder="Search agents, capabilities…"><button type="submit" aria-label="Search agents">Search</button></form>`}
    <nav aria-label="Product navigation">${links.map(([id, label]) => `<button data-action="${builderSide ? 'builder-tab' : 'buyer-nav'}" data-tab="${id}">${navigationIcon(id)}${label}</button>`).join('')}</nav></header>`;
}

function header() {
  const user = state.account?.user;
  if (!user || state.auth) return `<header class="auth-topbar"><button class="brand" data-action="home" aria-label="Relay home">relay</button><div><span>${state.auth === 'signup' ? 'Already have an account?' : 'New to Relay?'}</span><button class="quiet" data-action="${state.auth === 'signup' ? 'login' : 'signup'}">${state.auth === 'signup' ? 'Log in' : 'Create an account'}</button></div></header>`;

  const builderSide = user.workspace === 'builder';
  if (typeof RelayMarketplace === 'object') return RelayMarketplace.topbar(user);
  const community = globalThis.document?.documentElement?.dataset.design === 'community';
  const company = activeCompanyMembership();
  const active = builderSide
    ? (state.setupAgentId || state.addingAgent ? 'agents' : state.builderTab)
    : (state.detail ? (state.detail.task.status === 'draft' ? 'request' : 'tasks') : state.buyerTab || 'request');
  const nav = builderSide
    ? [['dashboard', 'Dashboard'], ['agents', 'Agents'], ['opportunities', 'Opportunities'], ['work', 'Tasks'], ['earnings', 'Earnings'], ['settings', 'Settings']]
    : [['request', 'New chat'], ['tasks', 'Work'], ['activity', 'Activity'], ['market', 'Agents'], /* AHA-V1:nav */ ...(state.features?.agentBuyers ? [['ai', 'AI']] : []), ...(state.features?.workspaceApps ? [['apps', 'Apps']] : []), ...(state.features?.recurring ? [['scheduled', 'Scheduled work']] : []), ['business', 'Business workspace'], ['billing', 'History & spend'], ['tools', 'Connected tools']];
  const isMobileNavigation = globalThis.matchMedia?.('(max-width: 760px)').matches;
  const navigationOpen = !isMobileNavigation || (root.querySelector('.workspace-navigation')?.open ?? false);
  const recent = builderSide ? [] : [...state.tasks].filter(task => !task.orchestrationStep?.supersededBy)
    .sort((a, b) => new Date(b.updatedAt || b.createdAt) - new Date(a.updatedAt || a.createdAt)).slice(0, 5);

  return `${communityTopbar(builderSide)}<a class="skip-workspace" href="#workspace-main">Skip to workspace</a><aside class="workspace-header" aria-label="Workspace sidebar">
    <div class="workspace-identity"><button class="brand" data-action="home" aria-label="Relay home">relay</button>${company ? `<button class="company-identity" data-action="buyer-nav" data-tab="business" aria-label="Company workspace: ${escape(company.name)}. Your role: ${escape(workspaceRoleLabel(company.role))}"><span class="company-identity-icon">${navigationIcon('business')}</span><span><small>Company workspace</small><strong>${escape(company.name)}</strong><small>${escape(workspaceRoleLabel(company.role))}</small></span></button>` : builderSide ? `<span class="workspace-caption">Builder workspace</span>` : community ? `<div class="community-profile"><strong>${escape(user.name)}</strong><small>Personal workspace</small></div>` : relayCharacter('face')}</div>
    <details class="workspace-navigation" ${navigationOpen ? 'open' : ''}>
      <summary>Workspace menu</summary>
      <nav aria-label="${builderSide ? 'Builder' : 'Buyer'} navigation">
        ${nav.filter(([id]) => builderSide || ['request', 'tasks', 'activity', 'market', 'ai', 'scheduled'].includes(id)).map(([id, label]) => `<button class="${active === id ? 'active' : ''}" ${active === id ? 'aria-current="page"' : ''} data-action="${builderSide ? 'builder-tab' : 'buyer-nav'}" data-tab="${id}">${navigationIcon(id)}<span>${label}</span></button>`).join('')}
        ${!builderSide ? `<details class="workspace-more" ${['apps','business','billing','tools'].includes(active) ? 'open' : ''}><summary>Workspace</summary>${nav.filter(([id]) => ['apps','business','billing','tools'].includes(id)).map(([id,label]) => `<button data-action="buyer-nav" data-tab="${id}" ${active === id ? 'aria-current="page"' : ''}>${navigationIcon(id)}<span>${label}</span></button>`).join('')}</details>` : ''}
      </nav>
      ${recent.length ? `<section class="recent-conversations" aria-label="Recent conversations"><h2>Recent conversations</h2>${recent.map(task => `<button data-action="task" data-id="${escape(task.id)}" ${state.detail?.task.id === task.id ? 'aria-current="page"' : ''}>${navigationIcon('conversation')}<span>${escape(task.title || 'Untitled task')}</span></button>`).join('')}</section>` : ''}
    </details>
    <div class="account-actions">
      <button class="appearance-switch" data-action="toggle-appearance" aria-label="Dark mode" title="Toggle light / dark appearance" aria-pressed="${globalThis.document?.documentElement?.dataset.appearance !== 'light'}"><svg class="appearance-moon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.5 13.1A8.5 8.5 0 0 1 10.9 3.5a8.5 8.5 0 1 0 9.6 9.6Z"/></svg><svg class="appearance-sun" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5"/></svg></button>
      <button class="workspace-switch" data-action="switch">Switch to ${builderSide ? 'buyer' : 'builder'} workspace</button>
      <details class="account-menu"><summary><span class="account-avatar">${escape(user.name.slice(0, 1).toUpperCase())}</span><span>${escape(user.name)}</span></summary><div class="account-popover"><small>${escape(user.email)}</small><small>${state.authMode==='managed'?(state.features?.pilotConnections?'Private pilot account':'Private staging account'):'Local development · saved on this machine'}</small>${state.payments?.recoveryAccess ? '<button data-action="recovery-open">Payment recovery</button>' : ''}${state.relayTestReviewer?.[state.account?.user?.id] ? '<a href="/build/tests" data-route>Review Relay tests</a>' : ''}<button data-action="logout">Sign out</button></div></details>
    </div>
  </aside>`;
}
function composer(id,placeholder,button,value='',hint='Your task stays in this conversation.') {if(id==='message')return RelayUI.composer({context:'task',value,label:'Message about this task',placeholder,hint,submitLabel:button}).replace('data-relay-composer="task"','id="message" data-relay-composer="task"').replace('for="chat-answer"','for="message-text"').replace('id="chat-answer"','id="message-text" name="brief" required').replace('maxlength="3000"','maxlength="10000"');return `<form class="composer ${id==='message'?'thread-composer':''}" id="${id}"><label class="eyebrow" for="${id}-text">${id==='message'?'Message about this task':'What do you need done?'}</label><textarea id="${id}-text" name="brief" placeholder="${placeholder}" maxlength="10000" required>${escape(value)}</textarea><div class="composer-foot"><small>${hint}</small><button class="primary" type="submit">${button}</button></div><div class="form-error" role="alert"></div></form>`;}
function exampleButtons(){return `<div class="examples">${examples.map((_,i)=>`<button data-action="example" data-example="${i}">${['Find qualified leads','Create a launch video','Build a website'][i]}</button>`).join('')}</div>`;}
function landing(){return RelayLanding.render({prompt:state.prompt,paused:state.motionPaused,managed:state.authMode==='managed',pilot:!!state.features?.pilotConnections,localExecution:!!state.features?.localExecution,unpaidExecution:!!state.features?.unpaidExecution,agentBuyers:!!state.features?.agentBuyers});}
function authView(){
 if(['email-sent','recover','confirm','reset'].includes(state.auth))return managedAuthView();
 const signup=state.auth==='signup',intent=state.intent;
 return `<main class="auth-layout"><section class="auth-story"><span class="eyebrow">WORK, DELIVERED.</span><h1>${intent==='builder'?'Your agent.<br>Its next opportunity.':signup?'Good ideas.<br>Great outcomes.':'Your work.<br>Right where you left it.'}</h1><p>One Relay account to buy work and to publish agents.</p><ul><li>Pick up your saved work</li><li>Hire agents, or publish your own, from the same account</li>${state.features?.agentBuyers?'<li>Let your own AI hire agents within limits you set</li>':''}<li>Manage your profile in one place</li></ul><button class="quiet" data-action="home">Back to Relay</button></section><section class="auth-card"><span class="eyebrow">${signup?'MAKE ROOM FOR MORE':'WELCOME BACK'}</span><h2>${signup?'Create your Relay account':'Log in to Relay'}</h2><p>${state.prompt?'Your request is saved here while you sign in.':signup?'Start buying work or bringing your agent to Relay.':'One login for your tasks, agents and earnings. We’ll return you to where you left off.'}</p><form id="auth">${signup?'<label for="name">Your name</label><input id="name" name="name" autocomplete="name" maxlength="80" required>':''}<label for="email">Email address</label><input id="email" type="email" name="email" autocomplete="email" maxlength="254" required><label for="password">Password</label><input id="password" type="password" name="password" autocomplete="${signup?'new-password':'current-password'}" ${signup?'minlength="15" maxlength="128"':''} required>${signup?'<p class="hint">15–128 characters. A few memorable words work well.</p>':''}${signup&&!intent?'<fieldset><legend>What brings you to Relay?</legend><div class="roles"><label><input type="radio" name="workspace" value="buyer" required>Get work done</label><label><input type="radio" name="workspace" value="builder" required>Connect agents</label></div></fieldset>':''}${!signup&&state.authMode==='managed'?'<button class="quiet" type="button" data-action="recover">Forgot password?</button>':''}<div class="form-error" role="alert"></div><button class="primary" type="submit">${signup?'Create account':'Log in'}</button></form><p class="switch-auth">${signup?'Already have an account?':'New to Relay?'} <button class="quiet" data-action="${signup?'login':'signup'}">${signup?'Log in':'Create an account'}</button></p><p class="auth-note">${state.authMode==='managed'?(state.features?.pilotConnections?'Private pilot. Invitation and verified email required.':'Private staging. Invitation and verified email required.'):'Local accounts use a real password. Email verification, password recovery and Google login are not connected locally.'}</p></section></main>`;
}
function newTask() {
  const welcome = state.sendingRequest
    ? `<div class="request-pending"><article class="thread-message buyer message-enter"><span class="thread-speaker">You · sending</span><p class="offer-details">${escape(state.sendingRequest)}</p></article>${activityCard('Sending your message', 'Starting your private conversation.', true)}</div>`
    : `<div class="request-welcome">${relayCharacter('large')}<h1>${state.preferredAgent ? `What should ${escape(state.preferredAgent.preferenceMode === 'builder' ? state.preferredAgent.operatorName || 'this builder' : state.preferredAgent.name)} do?` : 'What would you like done?'}</h1><p>${state.preferredAgent ? `This request will go directly to ${escape(state.preferredAgent.preferenceMode === 'builder' ? `${state.preferredAgent.operatorName || 'This builder'}’s qualified agents` : state.preferredAgent.name)} for a quote. You still approve the price and scope.` : 'Start a conversation. We’ll work out the details together.'}</p></div>`;
  return `<section class="request-work">${welcome}${state.retryFrom ? `<p class="hint">Trying another agent · the agent whose run failed won’t quote on this. <a href="#chat=${escape(state.retryFrom.taskId)}">Back to the failed task</a></p>` : ''}${state.preferredAgent?.repeatFromTaskId ? `<p class="hint">New request · add any files and tool access again. <a href="#task=${escape(state.preferredAgent.repeatFromTaskId)}">Back to completed task</a></p>` : ''}<div class="request-dock">${!state.sendingRequest ? exampleButtons() : ''}${composer('request', 'Tell Relay what you need…', state.sendingRequest ? 'Sending…' : 'Send', state.sendingRequest ? '' : state.prompt, sendHint()) .replace('<textarea', state.sendingRequest ? '<textarea disabled' : '<textarea').replace('type="submit"', state.sendingRequest ? 'type="submit" disabled' : 'type="submit"')}</div></section>`;
}

function taskList() { return taskDashboard(); }
function buyerPage(){if(state.buyerTab==='ai'&&!state.detail&&typeof RelayAgentBuying==='object')return RelayAgentBuying.page();/* AHA-V1:page */if(typeof RelayMarketplace==='object'&&!state.detail){if(state.buyerTab==='tasks')return RelayMarketplace.work();if(state.buyerTab==='activity')return RelayMarketplace.activity();if(state.buyerTab==='market')return state.agentPageId?RelayMarketplace.agent():RelayMarketplace.browse();if(state.buyerTab==='request')return RelayMarketplace.post();if(state.buyerTab==='evidence')return RelayMarketplace.docsPage();if(state.buyerTab==='requests')return RelayMarketplace.requestsPage();if(state.buyerTab==='builders')return RelayMarketplace.buildersPage();if(state.buyerTab==='integrations'&&typeof RelayIntegrations==='object')return RelayIntegrations.page();if(state.buyerTab==='org'&&typeof RelayOrg==='object')return RelayOrg.page();if(state.buyerTab==='enterprise'&&typeof RelayOrg==='object')return RelayOrg.enterprise();}if(state.buyerTab==='market'&&!state.detail)return RelayAgentMarket.page();if(state.features?.workspaceApps&&!state.detail&&['apps','tools'].includes(state.buyerTab))return state.buyerTab==='apps'?RelayApps.page():RelayApps.toolsPage();if(state.buyerTab==='scheduled'&&!state.detail)return RelayRecurring.page();if(state.buyerTab==='activity'&&!state.detail)return activityPage();if(state.buyerTab==='business'&&!state.detail&&state.authMode==='local'&&typeof RelayTeams==='object')return RelayTeams.page();if(state.buyerTab==='billing'&&!state.detail&&typeof RelayPayments==='object')return RelayPayments.billing();if(state.detail&&typeof RelayRequestPage==='object'&&typeof RelayMarketplace==='object'&&state.account?.user.workspace==='buyer'&&RelayRequestPage.applies(state.detail))return RelayRequestPage.view();if(state.detail?.task.orchestrationPlan)return taskView();if(state.detail)return state.detail.task.status==='draft'&&!state.detail.task.orchestrationStep&&!state.editing?draftConversation():taskView();if(state.buyerTab==='tasks')return taskList();if(['business','billing','tools'].includes(state.buyerTab)){const copy={business:['Business workspace','Team memberships and budget approvals are not connected in this local build. Your current requests belong to your personal workspace.'],billing:['Billing','Payment collection is not connected locally. No card details or wallet access are collected here.'],tools:['Connected tools','Tool authorization and delivery destinations are not connected yet. A file delivery will not silently send work into another service.']}[state.buyerTab];return `<section class="market-workspace"><header class="builder-page-title"><div><h1>${copy[0]}</h1></div></header><section class="panel"><p>${copy[1]}</p><button data-action="buyer-nav" data-tab="tasks">Back to my tasks</button></section></section>`;}return newTask();}
function focusOfferReview(offerId, reviewing) {
 const action = reviewing ? 'accept-offer' : 'review-offer';
 const target = [...root.querySelectorAll('[data-action]')].find(button =>
   button.dataset.action === action && button.dataset.id === offerId);
 target?.focus({ preventScroll: true });
}
function settleWorkspaceNavigation(changedView) {
 if (!changedView) return;
 if (globalThis.matchMedia?.('(max-width: 760px)').matches) {
   const navigation = root.querySelector('.workspace-navigation');
   if (navigation) navigation.open = false;
 }
 root.querySelector('#workspace-main')?.focus({ preventScroll: true });
}
function render(){
 const activeReply=document.activeElement?.id==='message-text'?document.activeElement:null;
 const replySelection=activeReply?{start:activeReply.selectionStart,end:activeReply.selectionEnd}:null;
 const viewKey=JSON.stringify([state.account?.user.id,state.tenantId,state.auth,state.account?.user.workspace,state.detail?.task.id,state.buyerTab,state.builderTab,state.setupAgentId,state.addingAgent,state.setupStage,state.agentTab,state.agentIntroPart,state.recoveryOpen]);
 const changedView=state.renderedViewKey!==viewKey;state.renderedViewKey=viewKey;
 const disclosureKey = item => item.dataset.disclosureKey || [item.closest('[data-app-id]')?.dataset.appId || '', item.closest('[data-run-id]')?.dataset.runId || '', item.querySelector('summary')?.textContent].join(':');
 const expanded = !changedView ? [...root.querySelectorAll('.canvas details')].filter(item => item.open).map(disclosureKey) : [];
 const history = root.querySelector('.thread-history');
 const scrollOwner = document.scrollingElement || document.documentElement;
 const wasNearBottom = !history || scrollOwner.scrollHeight - scrollOwner.scrollTop - scrollOwner.clientHeight < 80;
 const oldId = root.querySelector('.buyer-conversation')?.dataset.taskId;
 const scrollTop = scrollOwner.scrollTop;
 document.body.classList.toggle('workspace-open',!!state.account&&!state.auth);
 document.body.classList.toggle('market-open',!!state.account&&!state.auth&&typeof RelayMarketplace==='object');
 document.body.classList.toggle('build-open',!!state.account&&!state.auth&&state.account.user.workspace==='builder'&&!state.agentPageId&&typeof RelayBuild==='object');
 root.innerHTML=!state.account&&!state.auth?landing():header()+(state.auth?authView():`<div class="workspace-content ${state.account.user.workspace === 'buyer' ? 'buyer-workspace mk-shell' : typeof RelayMarketplace === 'object' ? 'mk-shell' : ''} ${activeCompanyMembership()?'company-workspace-active':''}">${typeof RelayMarketplace === 'object' ? '' : `<div id="notification-slot">${typeof RelayNotifications === 'object' ? RelayNotifications.view() : ''}</div>`}${companyWorkspaceBanner()}<main id="workspace-main" class="canvas" tabindex="-1">${state.teamInviteToken&&state.authMode==='local'?RelayTeams.page():state.recoveryOpen&&state.payments?.recoveryAccess?RelayPayments.recovery():state.account.user.workspace==='builder'?(state.agentPageId&&typeof RelayMarketplace==='object'?RelayMarketplace.agent():builder()):buyerPage()}</main></div>`);
 if (typeof RelayLanding === 'object') RelayLanding.mount?.(root);
 if (typeof observeOfferExposure === 'function') observeOfferExposure();
 if (!changedView) root.querySelectorAll('.canvas details').forEach(item => {
   if (expanded.includes(disclosureKey(item))) item.open = true;
 });
 if (changedView && !globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
   root.querySelector('.canvas')?.animate?.(
     [{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'translateY(0)' }],
     { duration: 200, easing: 'cubic-bezier(.2,.8,.2,1)' }
   );
 }
 settleWorkspaceNavigation(changedView);
 if (typeof RelayMarketplace === 'object') RelayMarketplace.sync();
 if(changedView&&typeof window!=='undefined')window.scrollTo?.(0,0);
 const next = root.querySelector('.thread-history');
 if (next) scrollOwner.scrollTop = state.scrollToLatest ? scrollOwner.scrollHeight : changedView ? 0 : scrollTop;
 state.scrollToLatest = false;
 const submissionId=state.detail?.submissions?.at(-1)?.id;
 if(next&&submissionId&&state.renderedSubmissionId!==submissionId&&((oldId===state.detail?.task.id&&wasNearBottom)||state.followExecution)&&!state.scrollTarget){state.scrollTarget='.delivery-submission:last-of-type';state.followExecution=false;}
 state.renderedSubmissionId=submissionId;
 const scopeReply=state.detail?.task.scoping;
 if(scopeReply?.status==='completed'&&state.renderedScopingReply!==scopeReply.id){
   if(next&&wasNearBottom&&!state.scrollTarget){const message=state.detail.messages?.filter(item=>item.role==='assistant').at(-1);if(message)state.scrollTarget=`#scope-reply-${message.id}`;}
   state.renderedScopingReply=scopeReply.id;
   notice.textContent=state.detail?.task.status==='draft'?'Relay has replied.':'Relay has replied. Your agreed brief has not changed.';
 }
 resizeChatComposer(root.querySelector('#message-text'));
 if(replySelection&&!changedView){const input=root.querySelector('#message-text');input?.focus({preventScroll:true});input?.setSelectionRange(replySelection.start,replySelection.end);}
 if(state.scrollTarget){const target=root.querySelector(state.scrollTarget);target?.scrollIntoView({block:'nearest'});state.scrollTarget=null;}
}
function showError(error,form){
  if(error.status===401&&state.account){if(typeof RelaySupplier==='object')RelaySupplier.clear();resetClientSession({auth:'login'});retries.clear();render();}
  const target=form?.isConnected?form.querySelector('.form-error,.error,[role=alert]'):null;
  if (target) {
    target.textContent = error.message;
    target.classList.add('error');
    target.tabIndex = -1;
    target.focus();
  } else {
    notice.textContent = error.message;
  }
}
async function refresh(id=state.detail?.task.id, nextState=state, background=false){
  const state=nextState;
  state.filePreview=null;
  state.account=await api('/api/me');
  // The fixed category list, for the browse rail, the builder's picker and Post a request.
  // Relay staff review proposed tests; the menu shows them the way in.
  if(!state.account.recoveryRequired&&!(state.account.user.id in (state.relayTestReviewer||={})))state.relayTestReviewer[state.account.user.id]=!!(await api('/api/relay-tests').catch(()=>null))?.canReview;
  if(!state.taxonomy&&!state.account.recoveryRequired)try{state.taxonomy=(await api('/api/categories')).fields;}catch{state.taxonomy=[];}
  if(typeof RelayAgentMarket === 'object' && RelayAgentMarket.storefrontId() && state.account.user.workspace === 'buyer') state.buyerTab='market';
  if(state.account.recoveryRequired){state.auth='reset';state.tasks=[];state.detail=null;return;}
  if(state.features?.notifications&&!background)try{await RelayNotifications.load();}catch{state.notificationError='Updates could not load. Try Refresh.';}
  // Q5: the count on "Your AI" in the top navigation: hires waiting for this person's approval.
  if(state.features?.agentBuyers)try{const waiting=await api('/api/mandate-approvals?status=pending');state.aiPending=(Array.isArray(waiting)?waiting:waiting?.approvals||[]).filter(item=>item.status==='pending').length;}catch{state.aiPending=0;}
  if(state.features?.unifiedBackend)state.payments=await api('/api/payments/status');
  if(state.recoveryOpen&&state.payments?.recoveryAccess){state.recoveryData=await api('/api/payments/recovery?after='+encodeURIComponent(state.recoveryAfter||''));if(state.operationsBacklogUser!==state.account.user.id||!state.operationsBacklog){state.operationsBacklog=await api('/api/operations/backlog');state.operationsBacklogUser=state.account.user.id;}}
  const tenant=(state.buyerTab==='org'&&state.account.memberships.find(m=>m.id===state.orgId&&m.company))||state.account.memberships.find(m=>m.id===state.tenantId)||state.account.memberships[0];
  state.tenantId=tenant?.id;
  if (!background) state.spendingHistory = state.features?.unifiedBackend && state.buyerTab === 'billing' && tenant ? await api('/api/payments/history?tenantId='+encodeURIComponent(tenant.id)+'&from='+encodeURIComponent(state.spendingFrom||'')+'&to='+encodeURIComponent(state.spendingTo||'')+'&currency='+encodeURIComponent(state.spendingCurrency||'USD')) : null;
  state.activity=state.account.user.workspace!=='builder'&&state.buyerTab==='activity'?await api('/api/activity'):null;
  if(state.features?.recurring){state.schedules=tenant?(await api('/api/schedules?tenantId='+encodeURIComponent(tenant.id))).schedules:[];state.executionQueue=await api('/api/execution-queue');}
  if(state.features?.workspaceApps)state.workspaceApps=tenant?await api('/api/workspace-apps?tenantId='+encodeURIComponent(tenant.id)):null;
  if(typeof RelayMarketplace==='object')await RelayMarketplace.load(state);
  else if(state.buyerTab==='market'&&state.account.user.workspace!=='builder'){
    clearTimeout(RelayAgentMarket.searchTimer);
    const revision=RelayAgentMarket.searchRevision=(RelayAgentMarket.searchRevision||0)+1;
    const query=RelayAgentMarket.query(), owner=state.account.user.id;
    const discovery=await api(query);
    if(revision===RelayAgentMarket.searchRevision&&state.account?.user.id===owner&&query===RelayAgentMarket.query()){
      state.agentDiscovery=discovery;state.agentCatalog=discovery.agents;state.marketLoading=false;state.marketError=false;
    }
  }
  if (!background) state.acquisitionReport = state.account.user.workspace === 'builder' && state.setupAgentId ? await api('/api/agents/'+state.setupAgentId+'/acquisition') : null;
  state.storefrontAgent = null;
  const profileId = typeof RelayAgentMarket === 'object' ? RelayAgentMarket.storefrontId() : null;
  if (profileId) {
    try { state.storefrontAgent = (await api('/api/agent-market/' + profileId)).agent; }
    catch (error) { if (error.status !== 404) throw error; }
  }

  state.attio = state.features?.attioDelivery && tenant?.role === 'owner' ? await api('/api/attio/status?tenantId='+encodeURIComponent(tenant.id)) : null;
  state.drive=state.features?.driveConnections && tenant?.role==='owner' ? await api('/api/drive/status?tenantId='+encodeURIComponent(tenant.id)) : null;
  state.team=tenant?.company&&['business','org'].includes(state.buyerTab)?await api('/api/teams/'+tenant.id):null;
  state.teamHistory=state.team?.role==='owner'?await api('/api/teams/'+tenant.id+'/history?before='+encodeURIComponent(state.teamHistoryBefore||'')):null;
  state.companyBudget=state.team?await api('/api/teams/'+tenant.id+'/budget?after='+encodeURIComponent(state.budgetAfter||'')):null;
  state.tasks=tenant?(await api(`/api/tasks?tenantId=${encodeURIComponent(tenant.id)}`)).tasks:[];
  // An organization can stop its members publishing agents (org Settings).
  if(!background&&state.features?.unifiedBackend)try{state.publishing=await api('/api/me/publishing');}catch{state.publishing=null;}
  // Which organization, if any, this person is building as (remembered per person).
  const actingOrgs=state.features?.builderOrganizations?(state.publishing?.organizations||[]).filter(org=>org.canAct):[];
  if(state.actingAsUser!==state.account.user.id){state.actingAsUser=state.account.user.id;state.actingAs=storedActing();}
  if(state.actingAs&&!actingOrgs.some(org=>org.id===state.actingAs))state.actingAs=null;
  if(state.account.user.workspace==='builder'&&(state.features?.unifiedBackend||state.authMode==='local')){
    // First visit without agents of your own: start in the organization that has them.
    if(state.actingAs===undefined){
      const org=actingOrgs.find(item=>item.agents>0);
      state.actingAs=org&&!(await api('/api/agents')).agents.length?org.id:null;
    }
    const [a,o,w,q]=await Promise.all([api('/api/agents'),api('/api/opportunities'),api('/api/work'),api('/api/quotes')]);
    state.agents=a.agents;state.opportunities=o.tasks;state.work=w.tasks;state.quotes=q.offers;state.detail=null;state.offers=[];
    if(typeof RelayTests==='object')await RelayTests.load();
    if(!state.actingAs){state.ownAgentCount=a.agents.length;state.ownAgentsUser=state.account.user.id;}
    if(typeof RelayBuild==='object')RelayBuild.gate(state);
  }else{
    // Whether to show Build in the top bar: only accounts that have an agent.
    if(state.ownAgentsUser!==state.account.user.id&&(state.features?.unifiedBackend||state.authMode==='local')){state.ownAgentCount=(await api('/api/agents')).agents.length;state.ownAgentsUser=state.account.user.id;}
    if(id){state.detail=await api(`/api/tasks/${id}`);if(state.tenantId!==state.detail.task.tenantId){state.tenantId=state.detail.task.tenantId;if(state.features?.workspaceApps)state.workspaceApps=await api('/api/workspace-apps?tenantId='+encodeURIComponent(state.tenantId));state.tasks=(await api('/api/tasks?tenantId='+encodeURIComponent(state.tenantId))).tasks;}}else state.detail=null;
    const taskMember = state.account.memberships.find(member => member.id === state.tenantId);
    state.attioReceipts = id && state.features?.attioDelivery && taskMember?.role === 'owner'
      ? (await api(`/api/tasks/${id}/delivery-destinations`)).receipts : [];
    // A task deep link may switch workspace after the initial tool-status fetch.
    if (id && tenant?.id !== state.tenantId) {
      state.attio = state.features?.attioDelivery && taskMember?.role === 'owner' ? await api('/api/attio/status?tenantId='+encodeURIComponent(state.tenantId)) : null;
      state.drive = state.features?.driveConnections && taskMember?.role === 'owner' ? await api('/api/drive/status?tenantId='+encodeURIComponent(state.tenantId)) : null;
    }
    state.offers=id&&(state.features?.unifiedBackend||state.authMode==='local')?(await api(`/api/tasks/${id}/offers`)).offers:[];
    // An agent asked for access: load the workspace's systems so the buyer can grant one here.
    if(state.detail?.access?.requests?.some(r=>r.status==='pending')&&!state.connections)state.connections=await api('/api/connections?tenantId='+encodeURIComponent(state.detail.task.tenantId));
    if(typeof RelayMarketplace==='object')RelayMarketplace.resumeDraft(state);
  }
}
function chatController() {
  return RelayChat.create({state, command, refresh, render, location,
    revision: () => actionRevision, refreshedFields});
}
async function savePrompt() { return chatController().request(); }

let actionRevision = 0;
async function recoverUnavailableTask(error) {
  if (![403, 404].includes(error.status) || !state.detail?.task.id) return false;
  const taskId = state.detail.task.id;
  const revision = actionRevision;
  try {
    await api(`/api/tasks/${taskId}`);
    return false; // An action can be forbidden while the task remains readable.
  } catch (readError) {
    if (![403, 404].includes(readError.status)) throw readError;
  }
  if (actionRevision !== revision || state.detail?.task.id !== taskId) return false;
  state.detail = null;
  state.offers = [];
  state.tasks = [];
  state.team = null;
  state.teamHistory = null;
  state.companyBudget = null;
  state.spendingHistory = null;
  state.reviewOffer = null;
  state.reviewStart = false;
  state.editing = false;
  state.filePreview = null;
  delete state.messageDrafts[taskId];
  state.buyerTab = 'tasks';
  location.hash = 'tasks';
  // Clear the unavailable content even if reloading the remaining workspace fails.
  render();
  await refresh(null);
  render();
  notice.textContent = 'This task is no longer available to your account. Ask your workspace administrator to check its status before retrying an action.';
  return true;
}
async function run(operation,source){
  if(state.busy)return;actionRevision++;state.busy=true;notice.textContent='';
  source?.querySelectorAll('.form-error,.error').forEach(element=>{element.textContent='';element.classList.remove('error');});
  const buttons=[...root.querySelectorAll('button')].map(button=>({button,disabled:button.disabled}));
  buttons.forEach(({button})=>button.disabled=true);
  try {await operation();}
  catch(error){
    try { if (!await recoverUnavailableTask(error)) showError(error,source); }
    catch (refreshError) { showError(refreshError); }
  }
  finally {state.busy=false;buttons.forEach(({button,disabled})=>{if(button.isConnected)button.disabled=disabled;});}
}
root.addEventListener('submit',event=>{
  event.preventDefault();const form=event.target,data=new FormData(form);
  run(async()=>{
    if(typeof RelaySupplier==='object'&&form.id!=='supplier-credential')RelaySupplier.clear();
    if(form.id==='community-search') {
      if (!state.account || state.account.user.workspace !== 'buyer') return;
      state.agentMarketQuery = String(data.get('query') || '').trim();
      state.agentMarketCategory = 'All agents';
      state.agentMarketType = 'All types';
      state.agentMarketSaved = false;
      state.buyerTab = 'market';
      state.detail = null;
      state.editing = false;
      state.reviewStart = false;
      state.reviewOffer = null;
      state.preferredAgent = null;
      state.retryFrom = null;
      location.hash = 'market';
      await refresh(null);
      render();
    } else if(form.id==='orchestration-create'){
      const steps=[...form.querySelectorAll('[data-plan-step]')].map((_,i)=>({
        title:data.get('title-'+i),brief:data.get('brief-'+i),criteria:data.get('criteria-'+i),budgetMinor:Math.round(Number(data.get('budget-'+i))*100),
        dependencies:String(data.get('dependencies-'+i)).trim()?String(data.get('dependencies-'+i)).split(',').map(n=>Number(n.trim())-1):[]
      }));
      await command('/api/tasks/'+form.dataset.id+'/orchestrate','POST',{expectedVersion:Number(form.dataset.version),budgetMinor:Math.round(Number(data.get('total'))*100),steps});
      await refresh(form.dataset.id);render();notice.textContent='Plan created. Review and start each step separately.';
    }else if(form.dataset.planRecovery){
      await command('/api/tasks/'+state.detail.task.id+'/recover-plan','POST',{expectedVersion:state.detail.task.version,stepId:form.dataset.planRecovery,expectedStepVersion:Number(form.dataset.version),reason:data.get('reason'),confirm:data.get('confirm')?'reset-affected-steps':''});
      await refresh();render();notice.textContent='Fresh steps created. Review inputs, handovers and offers again.';
    }else if(form.dataset.handover){
      await command('/api/tasks/'+form.dataset.handover+'/handover','POST',{expectedVersion:Number(form.dataset.version),sourceTaskId:form.dataset.source,submissionId:form.dataset.submission,notes:data.get('notes'),fileId:data.get('fileId')||null,consent:data.get('consent')?'share-with-step-supplier':''});
      await refresh();render();notice.textContent='Handover saved for this downstream step.';
    }else if(form.id==='portfolio-add'){
      const source=data.get('source');
      await command('/api/agents/'+form.dataset.id+'/portfolio','POST',{
        expectedVersion:Number(form.dataset.version),kind:source==='owned'?'owned':'relay-task',
        taskId:source==='owned'?null:source,title:data.get('title'),summary:data.get('summary'),sample:data.get('sample'),
        consent:data.get('consent')?'redacted-sharing-rights':''});
      await refresh();render();notice.textContent=source==='owned'?'Example saved. It appears when your listing is published.':'Permission requested. The example stays private until the customer approves.';
    }else if(form.id==='agent-listing'){
      await command('/api/agents/'+form.dataset.id+'/listing','PATCH',{expectedVersion:Number(form.dataset.version),status:data.get('status')});
      await refresh();render();notice.textContent='Listing visibility saved. Existing work and bidding rules are unchanged.';
    }else if(form.id==='spending-filter'){
      const from=data.get('from')||'',to=data.get('to')||'',currency=data.get('currency')||'USD';
      const report=await api('/api/payments/history?tenantId='+encodeURIComponent(state.tenantId)+'&from='+encodeURIComponent(from)+'&to='+encodeURIComponent(to)+'&currency='+encodeURIComponent(currency));
      state.spendingFrom=from;state.spendingTo=to;state.spendingCurrency=currency;state.spendingHistory=report;render();
    }else if(form.dataset.supplierMessage || form.dataset.changePropose) {
      const id=form.dataset.supplierMessage || form.dataset.changePropose;
      const work=state.work.find(item=>item.id===id);
      if(!work)throw new Error('Refresh the assigned task before replying.');
      const body=form.dataset.supplierMessage ? {expectedVersion:work.version,body:data.get('body')} : {
        expectedVersion:work.version,kind:data.get('kind'),title:data.get('title'),brief:data.get('brief'),reason:data.get('reason'),
        amountMinor:Math.round(Number(data.get('total'))*100),retainedMinor:Math.round(Number(data.get('retained'))*100),deliveryMinutes:Number(data.get('minutes'))};
      await command(`/api/tasks/${id}/${form.dataset.supplierMessage?'supplier-message':'change-proposals'}`,'POST',body);
      state.builderReplyDirty=false;await refresh();render();
    }else if(form.dataset.changeReview) {
      await command(`/api/tasks/${state.detail.task.id}/review-change`,'POST',{expectedVersion:state.detail.task.version,proposalId:form.dataset.changeReview,decision:event.submitter?.value});
      state.reviewStart=false;await refresh();render();
    }else if(form.id==='task-context'){
      await command('/api/tasks/'+state.detail.task.id+'/context','POST',{expectedVersion:state.detail.task.version,sourceId:data.get('sourceId'),mode:data.get('mode'),remove:event.submitter?.value==='remove'});
      await refresh();render();
    }else if(form.dataset.permissionRequest){
      const approve=event.submitter?.value==='approve';
      await command('/api/tasks/'+state.detail.task.id+(approve?'/tool-grant':'/permission-decline'),'POST',{
        expectedVersion:state.detail.task.version,requestId:form.dataset.permissionRequest,
        ...(approve?{sourceId:data.get('sourceId'),expiresDays:1,consent:'local-source-read'}:{})
      });
      await refresh();render();
    }else if(form.id.startsWith('app-')||form.id==='task-tool-grant'){await RelayApps.submit(form,data);}
    else if(form.id==='schedule-create'){
      if(!data.has('consent'))throw new Error('Confirm permission for automatic local runs before enabling.');
      await command('/api/tasks/'+state.detail.task.id+'/schedule','POST',{expectedVersion:state.detail.task.version,calendar:{cadence:data.get('cadence'),time:data.get('time'),timezone:data.get('timezone'),day:data.get('cadence')==='weekly'?Number(data.get('weekDay')):data.get('cadence')==='monthly'?Number(data.get('monthDay')):1},perRunLimitMinor:Math.round(Number(data.get('perRun'))*100),monthlyLimitMinor:Math.round(Number(data.get('monthly'))*100),consent:'local-unpaid-recurring'});
      await refresh();render();
    }else if(form.id==='execution-retry'){
      await command('/api/tasks/'+state.detail.task.id+'/retry-execution','POST',{expectedVersion:state.detail.task.version,reason:data.get('reason')});await refresh();render();
    }else if(form.id==='relay-test-propose'){
      await RelayTests.propose(data);state.relayTestDraft=null;form.reset();
      await refresh();render();notice.textContent='Sent for review. Relay staff will approve it or tell you what to change.';
    }else if(form.classList.contains('relay-test-review')){
      const decision=event.submitter?.value;
      await command('/api/relay-tests/'+form.dataset.id+'/review','POST',{expectedVersion:Number(form.dataset.version),decision,reason:String(data.get('reason')||'').trim()||null});
      await refresh();render();notice.textContent={approve:'Approved. Agents in its category can take it now.',reject:'Rejected. The builder sees your reason.',retire:'Retired. No new runs.'}[decision];
    }else if(form.id==='org-region'){
      const saved=await command('/api/teams/'+state.orgId+'/policy','POST',{requiredRegion:data.get('requiredRegion')||null,expectedVersion:Number(form.dataset.version)});
      await refresh(null);render();notice.textContent=saved.requiredRegion?`Saved. Your organization now only uses agents that process data in the ${saved.requiredRegion.toUpperCase()}.`:'Saved. Agents in any region can work on your requests.';
    }else if(form.id==='org-policy'){
      const saved=await command('/api/teams/'+state.orgId+'/policy','POST',{membersCanPublish:data.get('membersCanPublish')==='on',expectedVersion:Number(form.dataset.version)});
      await refresh(null);render();notice.textContent=saved.membersCanPublish?'Saved. Members can publish agents.':'Saved. Members can no longer publish agents or send offers.';
    }else if(form.id==='project-create'||form.id==='project-edit'){
      const fields={name:String(data.get('name')||'').trim(),description:String(data.get('description')||'').trim(),leadId:data.get('leadId'),memberIds:data.getAll('memberIds'),capMinor:Math.round(Number(data.get('cap'))*100)};
      if(form.id==='project-create'){const created=await command('/api/teams/'+state.orgId+'/projects','POST',fields);state.projectCreateOpen=false;notice.textContent='Project created.';await RelayMarketplace.go('/org/'+state.orgId+'/projects/'+created.projectId);}
      else{await command('/api/projects/'+state.projectId,'POST',{...fields,status:data.get('archived')?'archived':'active',expectedVersion:Number(form.dataset.version)});notice.textContent='Project saved.';await refresh(null);render();}
    }else if(form.id==='check-add'){
      const checks=[...(state.detail.checks||[]).map(c=>RelayIntake.checkBody(c)),RelayIntake.checkFromForm(data)];
      await command('/api/tasks/'+state.detail.task.id+'/checks','POST',{expectedVersion:state.detail.task.version,checks});notice.textContent='Check added. Relay runs it on every delivery.';await refresh(state.detail.task.id);render();
    }else if(form.id==='attachment-add'){
      const file=form.elements.file?.files?.[0],role=data.get('role');
      const base64=await RelayIntake.fileBase64(file);
      await command('/api/tasks/'+state.detail.task.id+'/attachments','POST',{expectedVersion:state.detail.task.version,role,filename:file.name,base64,...(role==='sample_input'?{caseKind:data.get('caseKind')||'typical'}:{}),...(role==='expected_output'?{pairId:data.get('pairId')}:{})});
      notice.textContent='File added to the request.';await refresh(state.detail.task.id);render();
    }else if(form.id==='connection-create'){
      const credentials={};for(const [name,value] of data.entries())if(name.startsWith('cred-'))credentials[name.slice(5)]=String(value);
      const created=await command('/api/connections','POST',{tenantId:(state.buyerTab==='integrations'&&state.integrations?.tenantId)||state.orgId,provider:data.get('provider'),environment:data.get('environment'),label:String(data.get('label')||'').trim(),...(form.querySelector('[name^="cred-"]')?{credentials}:{})});
      // A Relay Connector key is shown once, on the page, until the buyer says it's saved.
      if(created?.connectorKey){state.connectorSetup={kind:data.get('provider'),label:String(data.get('label')||'').trim(),key:created.connectorKey};state.integrationOpen=data.get('provider');notice.textContent='Connector key created. Copy it now: it won’t be shown again.';}
      else notice.textContent='System connected. Its credentials are stored encrypted and won’t be shown again.';
      await refresh(null);render();
    }else if(form.dataset.accessApprove){
      await command('/api/tasks/'+state.detail.task.id+'/access/approve','POST',{expectedVersion:state.detail.task.version,requestId:form.dataset.accessApprove,connectionId:data.get('connectionId'),days:Number(data.get('days'))});
      notice.textContent='Read access granted. The agent can continue.';await refresh(state.detail.task.id);render();
    }else if(form.id==='project-add-task'){
      const option=form.elements.taskId.selectedOptions[0];
      await command('/api/tasks/'+option.value+'/project','POST',{projectId:state.projectId,expectedVersion:Number(option.dataset.version)});notice.textContent='Added to the project. Any earlier approval needs to be requested again.';await refresh(null);render();
    }else if(form.id==='company-budget'){
      await command('/api/teams/'+state.tenantId+'/budget','POST',{limitMinor:Math.round(Number(data.get('limit'))*100),expectedVersion:state.companyBudget?.budget?.version||0});await refresh(null);render();
    }else if(form.id==='approval-request'){
      await command('/api/tasks/'+state.detail.task.id+'/approval','POST',{expectedVersion:state.detail.task.version,note:data.get('note')});await refresh();render();
    }else if(form.dataset.approvalTask){
      await command('/api/tasks/'+form.dataset.approvalTask+'/approval/decide','POST',{approvalId:form.dataset.approvalId,expectedVersion:Number(form.dataset.version),decision:data.get('decision'),note:data.get('note')});await refresh(null);render();
    }else if(form.id==='team-create'){
      const result=await command('/api/teams','POST',{name:data.get('name')});state.tenantId=result.tenantId;state.teamInviteLink=null;await refresh(null);render();
    }else if(form.id.startsWith('team-role-')){
      await api('/api/teams/'+state.tenantId+'/role',{method:'POST',body:{memberId:data.get('memberId'),role:data.get('role'),expectedRole:data.get('expectedRole')}});
      state.teamHistoryBefore='';await refresh(null);render();
    }else if(form.id==='team-invite'){
      const result=await api('/api/teams/'+state.tenantId+'/invite',{method:'POST',body:{email:data.get('email'),role:data.get('role')}});
      state.teamInviteLink=location.origin+'/#team-invite='+result.token;await refresh(null);render();
    }else if(form.id==='team-preview'){
      state.invitationPreview=await api('/api/teams/preview',{method:'POST',body:{token:data.get('token')}});state.teamInviteToken=data.get('token');render();
    }else if(form.id==='team-accept'){
      const result=await api('/api/teams/accept',{method:'POST',body:{token:data.get('token')}});state.tenantId=result.tenantId;state.teamInviteToken=null;state.invitationPreview=null;location.hash='';await api('/api/me/workspace',{method:'PATCH',body:{workspace:'buyer'}});await refresh(null);render();
    }else if(form.dataset.recovery){
      const result=await command('/api/payments/recovery/retry','POST',{id:form.dataset.recovery,snapshot:form.dataset.snapshot,reason:data.get('reason')});
      await refresh();render();notice.textContent=result.message;
    }else if(form.id==='request'||form.dataset.relayComposer==='landing'){
      state.prompt=String(data.get('brief')).trim();
      if(!state.prompt)return;
      if(!state.account){state.auth='signup';state.intent='buyer';render();return;}
      await savePrompt();render();
    }else if(form.id==='sandbox-operator'){
      const result=await command('/api/payments/operator','POST',{country:data.get('country')});
      const url=new URL(result.url);if(url.protocol!=='https:'||url.hostname!=='connect.stripe.com')throw new Error('Unexpected onboarding destination.');location.assign(url.href);
    }else if(form.id==='auth'){
      const body={email:data.get('email'),password:data.get('password')};
      if(state.auth==='signup')Object.assign(body,{name:data.get('name'),workspace:state.intent||data.get('workspace')});
      const result=await api(`/api/auth/${state.auth==='signup'?'register':'login'}`,{method:'POST',body});
      if(result.verificationRequired){state.email=String(data.get('email'));state.emailAction='resend';state.auth='email-sent';render();return;}
      state.account=result;
      state.auth=null;state.intent=null;
      // Q1: "Connect your AI" on the home page continues to /ai/connect after sign-up.
      const next=state.afterAuth;state.afterAuth=null;
      if(next&&!state.prompt&&typeof RelayMarketplace==='object'){await RelayMarketplace.go(next);render();return;}
      if(state.prompt){await api('/api/me/workspace',{method:'PATCH',body:{workspace:'buyer'}});await savePrompt();}
      else await refresh(location.hash.match(/^#(?:task|chat)=([0-9a-f-]{36})$/)?.[1]);
      render();
    }else if(form.id==='recover'||form.id==='resend'){
      const email=String(data.get('email'));state.email=email;
      const result=await api(`/api/auth/${form.id==='recover'?'recover':'resend'}`,{method:'POST',body:{email}});
      state.emailAction=form.id==='recover'?'recover':'resend';state.auth='email-sent';render();notice.textContent=result.message;
    }else if(form.id==='confirm'){
      const result=await api('/api/auth/verify',{method:'POST',body:state.confirmation});
      state.confirmation=null;state.account=result;state.auth=result.recoveryRequired?'reset':null;
      if(!result.recoveryRequired){await refresh();if(state.prompt)await savePrompt();}
      render();
    }else if(form.id==='reset'){
      const result=await api('/api/auth/reset',{method:'POST',body:{password:data.get('password')}});
      state.account=null;state.auth='login';state.tasks=[];state.detail=null;render();notice.textContent=result.message;
    }else if(form.id==='task-input'){
      const task=state.detail.task, file=data.get('file'), notes=data.get('notes');
      const unchanged=()=>form.isConnected && form.elements.file.files[0]===file && form.elements.notes.value===notes;
      const saved=await chatController().upload(file,notes,csvFileBase64,unchanged);
      if(saved)notice.textContent=task.status==='draft'?'CSV attached. Review your updated brief before requesting work.':'CSV saved with the new scope. Prior offers need updating.';
    }else if(form.id==='supplier-credential'){
      await RelaySupplier.issue(form,data);
    }else if(form.id==='execution-cancel'){
      await command(`/api/tasks/${state.detail.task.id}/cancel-execution`,'POST',{expectedVersion:state.detail.task.version,reason:data.get('reason')});
      await refresh();render();
    }else if(form.id==='delivery-revision'){
      await RelayExecution.requestRevision(form, data.get('notes'), data.getAll('unmet'));
    }else if(form.id==='acceptance-criteria'){
      await RelayAcceptance.save(form, data.get('criteria'));
    }else if(form.id==='end-unmet'){
      await RelayAcceptance.endUnmet(form, data);
    }else if(form.id==='agent'){
      if(state.agentIntroPart!=='capabilities'){captureAgentDraft(form);state.agentIntroPart='capabilities';state.agentDraft.part='capabilities';saveAgentDraft();render();return;}
      const rows=[...form.querySelectorAll('.capability-row')];
      const result=await command('/api/agents','POST',{name:data.get('name'),purpose:data.get('purpose'),domain:data.get('domain'),kind:data.get('kind'),integration:'api',capabilities:rows.map(r=>{const pick=r.querySelector('[name=categoryId]')?.value;return {...(pick?{categoryId:pick}:{}),...(!pick||pick==='other'?{category:r.querySelector('[name=category]')?.value||''}:{}),task:r.querySelector('[name=capability]').value,metadata:capabilityMetadata(r)};})});
      state.addingAgent=false;state.agentDraft=null;try{sessionStorage.removeItem(agentDraftKey());}catch{}state.setupAgentId=result.agentId;state.setupStage=2;state.agentTab='connection';location.hash=`agent=${result.agentId}&step=2`;await refresh();render();notice.textContent='Profile saved. Choose how your runtime will connect.';
    }else if(['agent-connection','agent-rules','agent-profile'].includes(form.id)){
      const agent = state.agents.find(item => item.id === form.dataset.id);
      const configuration = RelaySupplier.configuration(agent, form, data);
      await command(`/api/agents/${agent.id}`, 'PATCH', configuration);
      state.setupStage = configuration.setupStage;
      if (typeof RelayBuild === 'object') state.agentTab = form.id === 'agent-profile' && RelayBuild.status(agent).id === 'draft' ? 'connection' : form.id === 'agent-profile' ? 'profile' : form.id === 'agent-connection' ? 'connection' : 'offers';
      location.hash = `agent=${agent.id}&step=${state.setupStage}`;
      await refresh();
      render();
      notice.textContent = form.id === 'agent-connection' ? 'Method saved. Create a key below and start your connector.'
        : form.id === 'agent-profile' ? 'Profile saved.'
        : state.agents.find(item => item.id === agent.id)?.rules.automaticEnabled ? 'Saved. Automatic offers are on.' : 'Saved.';
    }else if(form.dataset.quote){
      const capabilityId=data.get('capabilityId');if(!capabilityId)throw new Error('Choose the capability supporting this offer.');const agent=state.agents.find(a=>a.capabilities.some(c=>c.id===capabilityId));
      // A plan in milestones: the price and delivery time are the milestones' totals.
      const milestones=typeof RelayEngagements==='object'?RelayEngagements.formMilestones(data):null;
      const amountMinor=milestones?milestones.reduce((sum,m)=>sum+m.amountMinor,0):Math.round(Number(data.get('price'))*100);
      const deliveryMinutes=milestones?milestones.reduce((sum,m)=>sum+m.deliveryMinutes,0):Number(data.get('minutes'));
      if(!milestones&&(!amountMinor||!deliveryMinutes))throw new Error('Set your price and delivery time, or split the work into milestones.');
      await command(`/api/tasks/${form.dataset.quote}/offers`,'POST',{agentId:agent.id,capabilityId,expectedVersion:Number(form.dataset.version),amountMinor,currency:data.get('currency')||'USD',deliveryMinutes,proposal:data.get('proposal'),...(milestones?{milestones}:{})});
      state.builderTab='quotes';await refresh();render();notice.textContent=milestones?`Plan with ${milestones.length} milestones sent to the buyer.`:'Offer sent to the buyer.';
    }else if(form.id==='post-request'){
      await RelayMarketplace.submitPost(form);
    }else if(form.id==='package-form'){
      await RelayMarketplace.submitPackage(form);
    }else if(form.id==='market-search'){
      RelayMarketplace.filters().q=String(data.get('q')||'').trim();
      if(state.buyerTab==='market'&&!state.agentPageId&&!state.detail)RelayMarketplace.refreshList();else await RelayMarketplace.go('/');
    }else if(form.id==='message'){
      await chatController().message(String(data.get('brief')));
    }else if(form.id==='edit'){
      const values={title:data.get('title'),brief:data.get('brief')};
      const unchanged=()=>form.isConnected && form.elements.title.value===values.title && form.elements.brief.value===values.brief;
      await chatController().edit(values,unchanged);
    }
  },form);
});
root.addEventListener('click',event=>{
  const button=event.target.closest('[data-action]');if(!button)return;
  const action=button.dataset.action;
  if(action==='plan-add-step'){
    const container=root.querySelector('[data-plan-steps]');const count=container?.children.length||0;
    if(container&&count<8)container.insertAdjacentHTML('beforeend',RelayOrchestration.row(count));
    if(count>=7)button.disabled=true;
    return;
  }
  if(action==='plan-complete'){
    run(async()=>{await command('/api/tasks/'+button.dataset.id+'/complete-plan','POST',{expectedVersion:Number(button.dataset.version)});await refresh();render();});return;
  }
  if (action === 'portfolio-decision') {
    run(async()=>{
      await command('/api/portfolio/'+button.dataset.id,'PATCH',{expectedVersion:Number(button.dataset.version),action:button.dataset.decision});
      await refresh();render();notice.textContent='Sharing permission updated.';
    });
    return;
  }
  if (action === 'toggle-appearance') {
    const light = applyAppearance(document.documentElement.dataset.appearance === 'light' ? 'dark' : 'light') === 'light';
    button.setAttribute('aria-pressed', String(!light));
    return;
  }
  if(action==='task-filter'){state.taskFilter=button.dataset.filter;render();root.querySelector('.task-filters [aria-pressed="true"]')?.focus({preventScroll:true});return;}
  if(action==='schedule-example'){
    state.prompt=RelayRecurring.examples[Number(button.dataset.example)] || '';
    render();
    const field=root.querySelector('#request-text');
    field?.focus({preventScroll:true});
    field?.setSelectionRange(state.prompt.length,state.prompt.length);
    return;
  }
  if(action==='market-saved'){state.agentMarketSaved=!state.agentMarketSaved;render();RelayAgentMarket.search(root);return;}
  if(action==='market-more'){RelayAgentMarket.load(root,true);return;}
  if(action==='market-retry'){RelayAgentMarket.search(root);return;}
  if(action==='market-category'){RelayAgentMarket.selectCategory(root,button.dataset.category);return;}
  if(action==='market-request-agent'||action==='market-request-builder'){RelayAgentMarket.choose(button.dataset.id,action.endsWith('builder')?'builder':'agent');return;}
  if (action === 'conversation-context' || action === 'inspect-recommendation') {
    const details = root.querySelector('.conversation-details');
    if (details) {
      details.open = true;
      const target = action === 'inspect-recommendation'
        ? details.querySelector('.agent-inspector h2') : details.querySelector('summary');
      target?.setAttribute('tabindex', '-1');
      target?.focus({ preventScroll: true });
      details.scrollIntoView({ block: 'nearest' });
    }
    return;
  }
  if (action === 'close-inspector') {
    const details = root.querySelector('.conversation-details');
    if (details) details.open = false;
    root.querySelector('.conversation-details-trigger')?.focus({ preventScroll: true });
    return;
  }
  if (action === 'contact-operator') {
    const input = root.querySelector('#message-text');
    if (input) {
      if (!input.value.trim()) input.value = 'I’d like to discuss this project with the operator. ';
      state.messageDrafts[state.detail.task.id] = input.value;
      input.focus();
    }
    return;
  }
  if (action === 'review-chat-request') {
    state.reviewChatRequest = true;
    render();
    const heading = root.querySelector('.scope-recap h2');
    heading?.setAttribute('tabindex', '-1');
    heading?.focus({ preventScroll: true });
    heading?.scrollIntoView({ block: 'nearest' });
    return;
  }
  if (action === 'keep-chatting') {
    state.reviewChatRequest = false;
    render();
    root.querySelector('#message-text')?.focus({ preventScroll: true });
    return;
  }
  if(['buyer-nav','builder-tab','switch','home','logout'].includes(action))state.recoveryOpen=false;
  run(async()=>{
    if(typeof RelaySupplier==='object'&&!['download-supplier-config','hide-supplier-key','refresh'].includes(action))RelaySupplier.clear();
    if(action==='repeat-hire'){
      const sourceId=state.detail?.task.id;
      if(!sourceId)return;
      await refresh(sourceId);
      const repeat=state.detail.repeatHire, source=state.detail.task;
      if(!repeat?.available){render();return;}
      state.tenantId=source.tenantId;
      state.retryFrom=null;state.preferredAgent={id:repeat.agentId,name:repeat.name,preferenceMode:'agent',discoverySource:'repeat-hire',repeatFromTaskId:source.id,expectedSourceVersion:source.version};
      state.prompt='';state.detail=null;state.buyerTab='request';location.hash='';render();
      document.querySelector('#request-text')?.focus();
    }
    else if(action==='retry-another-agent'){
      const sourceId=state.detail?.task.id;
      if(!sourceId)return;
      await refresh(sourceId);
      const source=state.detail.task;
      if(!state.detail.retry?.available){render();return;}
      state.tenantId=source.tenantId;
      state.preferredAgent=null;
      state.retryFrom={taskId:source.id,expectedSourceVersion:source.version};
      state.prompt=source.brief;state.detail=null;state.buyerTab='request';location.hash='';render();
      document.querySelector('#request-text')?.focus();
    }
    else if(action==='market-save'){
      try {
        await command('/api/agent-market/'+button.dataset.id+'/saved','PATCH',{saved:button.dataset.saved!=='true',expectedVersion:Number(button.dataset.version)});
      } finally { await refresh();render(); }
    }
    else if(action.startsWith('notification-')){await RelayNotifications.click(button);}
    else if(action.startsWith('app-')){await RelayApps.click(button);}
    else if((action.startsWith('integration-')||action.startsWith('connector-'))&&typeof RelayIntegrations==='object'){await RelayIntegrations.click(button);}
    else if(action.startsWith('ai-')&&typeof RelayAgentBuying==='object'){await RelayAgentBuying.click(button);} // AHA-V1:click
    else if(action==='project-create-toggle'){state.projectCreateOpen=!state.projectCreateOpen;render();root.querySelector('#project-name')?.focus();}
    else if(action==='connection-disconnect'){if(state.disconnecting!==button.dataset.id){state.disconnecting=button.dataset.id;render();}else{await command('/api/connections/'+button.dataset.id+'/disconnect','POST',{expectedVersion:Number(button.dataset.version)});state.disconnecting=null;notice.textContent='Disconnected. Every grant on it has stopped.';await refresh(null);render();}}
    else if(action==='connection-disconnect-cancel'){state.disconnecting=null;render();}
    else if(action==='access-decline'){await command('/api/tasks/'+state.detail.task.id+'/access/decline','POST',{expectedVersion:state.detail.task.version,requestId:button.dataset.id});notice.textContent='Access declined. The work stays paused.';await refresh(state.detail.task.id);render();}
    else if(action==='access-revoke'){await command('/api/access-grants/'+button.dataset.id+'/revoke','POST',{expectedVersion:Number(button.dataset.version)});notice.textContent='Access revoked. The agent’s next read will be refused.';await refresh(state.detail.task.id);render();}
    else if(action==='check-remove'){const checks=(state.detail.checks||[]).filter(c=>c.id!==button.dataset.id).map(c=>RelayIntake.checkBody(c));await command('/api/tasks/'+state.detail.task.id+'/checks','POST',{expectedVersion:state.detail.task.version,checks});notice.textContent='Check removed.';await refresh(state.detail.task.id);render();}
    else if(action==='attachment-remove'){await command('/api/tasks/'+state.detail.task.id+'/attachments/remove','POST',{expectedVersion:state.detail.task.version,attachmentId:button.dataset.id});notice.textContent='File removed.';await refresh(state.detail.task.id);render();}
    else if(action==='request-open'){await command('/api/tasks/'+state.detail.task.id+'/post','POST',{expectedVersion:state.detail.task.version});notice.textContent='Open for offers. Qualified agents can now quote.';await refresh(state.detail.task.id);render();}
    else if(action==='request-tab'){state.requestTab=button.dataset.tab;render();}
    else if(action==='project-tab'){state.projectTab=button.dataset.tab;render();}
    else if(action==='project-post'){state.postTarget={tenantId:button.dataset.tenant,projectId:button.dataset.project};await RelayMarketplace.go('/post');}
    else if(action==='approval-next'||action==='approval-first'){state.budgetAfter=action==='approval-next'?state.companyBudget.nextCursor:'';await refresh(null);render();}
    else if(action==='scan-file'){
      await command('/api/tasks/'+button.dataset.task+'/submissions/'+button.dataset.submission+'/files/'+button.dataset.file+'/scan','POST',{});
      await refresh();render();
    }else if(action==='preview-file'){
      const key=button.dataset.fileKey;
      state.filePreview=null;
      const file=await api('/api/tasks/'+button.dataset.task+'/submissions/'+button.dataset.submission+'/files/'+button.dataset.file+'/preview');
      state.filePreview={key,...file};state.scrollTarget='#delivery-preview-'+button.dataset.file;render();
    }else if(action==='close-file-preview'){
      state.filePreview=null;render();
    }else if(action==='team-remove-cancel'){
      state.teamRemoval=null;render();
    }else if(action==='team-history'){
      state.teamHistoryBefore=button.dataset.before||'';await refresh(null);render();
    }else if(action==='team-remove'||action==='team-revoke'){
      const target=button.dataset.member||button.dataset.invite;
      if(state.teamRemoval!==target){state.teamRemoval=target;render();return;}
      state.teamRemoval=null;
      await api('/api/teams/'+state.tenantId+'/remove',{method:'POST',body:action==='team-remove'?{memberId:button.dataset.member}:{inviteId:button.dataset.invite}});state.teamInviteLink=null;await refresh(null);render();
    }
    else if(action==='schedule-control'){
      await command('/api/schedules/'+button.dataset.id,'POST',{expectedVersion:Number(button.dataset.version),action:button.dataset.operation});await refresh(null);render();
    }
    else if(action==='builder-task'){
      state.setupAgentId=null;
      state.addingAgent=false;
      state.builderTab='work';
      location.hash='';
      await refresh();
      if (/^[0-9a-f-]{36}$/.test(button.dataset.id)) {
        state.scrollTarget='[data-notification-task="'+button.dataset.id+'"]';
      }
      render();
    }
    else if(action==='builder-payment-review'){
      state.recoveryOpen=false;state.builderTab='earnings';state.setupAgentId=null;state.addingAgent=false;
      if(/^[0-9a-f-]{36}$/.test(button.dataset.id))state.scrollTarget='[data-payment-task="'+button.dataset.id+'"]';
      await refresh();render();
    }
    else if(action.startsWith('recovery-')){
      state.recoveryOpen=action!=='recovery-close';
      location.hash=state.recoveryOpen?'payment-recovery':'';
      if(action==='recovery-open'||action==='recovery-refresh')state.operationsBacklog=null;
      if(action==='recovery-open'||action==='recovery-first')state.recoveryAfter='';
      if(action==='recovery-next')state.recoveryAfter=button.dataset.after;
      await refresh();render();
    }
    else if(action==='sandbox-operator-refresh'){
      await api('/api/payments/operator/refresh',{method:'POST',body:{}});await refresh();render();
    }
    else if(action==='sandbox-payment'){
      const operation=button.dataset.operation;
      const result=await command(`/api/tasks/${button.dataset.id}/payments/${operation}`,'POST',['reconcile','checkout'].includes(operation)?{}:{expectedVersion:Number(button.dataset.version)});
      if(result.url){const url=new URL(result.url);if(url.protocol!=='https:'||url.hostname!=='checkout.stripe.com')throw new Error('Unexpected checkout destination.');location.assign(url.href);return;}
      await refresh();render();
    }
    else if(action==='authorize-sandbox'){
      await command(`/api/tasks/${state.detail.task.id}/authorize-local`,'POST',{expectedVersion:state.detail.task.version,mode:'stripe-sandbox'});await refresh();render();
    }
    else if(['cancel-reply','analyze-brief','confirm-scope','confirm-and-match','read-chat-context'].includes(action)){
      await chatController().scope(action);
    }
    else if(action==='start-qualification'){
      const agent=state.agents.find(item=>item.id===button.dataset.id);
      await command(`/api/agents/${agent.id}/qualifications`,'POST',{expectedVersion:agent.version,capabilityId:button.dataset.capability,rubric:button.dataset.rubric||'csv-normalize-v1'});
      await refresh();render();notice.textContent='Test job sent to your connected runtime. A pass requires both the test and its revision.';
    }
    else if(action==='start-evaluation'){
      const agent=state.agents.find(item=>item.id===button.dataset.id);
      await command(`/api/agents/${agent.id}/evaluations`,'POST',{expectedVersion:agent.version,suite:button.dataset.suite});
      await refresh();render();notice.textContent='Evaluation sent to your connected runtime. It has an hour to answer every item.';
    }
    else if(action==='withdraw-relay-test'){
      await command('/api/relay-tests/'+button.dataset.id+'/withdraw','POST',{expectedVersion:Number(button.dataset.version)});
      await refresh();render();notice.textContent='Withdrawn.';
    }
    else if(action==='copy-relay-test'){state.relayTestDraft=button.dataset.id||null;render();document.getElementById('rt-title')?.focus();}
    else if(action==='download-supplier-config'){RelaySupplier.download(button.dataset.id);}
    else if(action==='hide-supplier-key'){RelaySupplier.clear();render();}
    else if(action==='home'||action==='new'){state.buyerTab=state.account&&typeof RelayMarketplace==='object'?'market':'request';state.agentPageId=null;state.setupAgentId=null;state.addingAgent=false;state.auth=state.account?.recoveryRequired?'reset':null;state.intent=null;state.detail=null;state.editing=false;location.hash='';render();}
    else if(action==='login'||action==='signup'||action==='signup-buyer'){state.auth=action==='login'?'login':'signup';if(action==='signup-buyer')state.intent='buyer';render();}
    else if(action==='signup-ai'){state.auth='signup';state.intent='buyer';state.afterAuth='/ai/connect';render();}
    else if(action==='recover'){state.auth='recover';render();}
    else if(action==='builder'){state.intent='builder';state.auth='signup';render();}
    else if(action==='example'){const field=root.querySelector('#request-text,textarea#request');if(field){field.value=examples[Number(button.dataset.example)];state.prompt=field.value;field.scrollIntoView({behavior:window.matchMedia('(prefers-reduced-motion: reduce)').matches?'auto':'smooth',block:'center'});field.focus({preventScroll:true});}}
    else if(action==='focus-prompt'){const field=root.querySelector('textarea#request');if(field){field.scrollIntoView({behavior:window.matchMedia('(prefers-reduced-motion: reduce)').matches?'auto':'smooth',block:'center'});field.focus({preventScroll:true});}}
    else if(action==='toggle-motion'){state.motionPaused=!state.motionPaused;root.querySelector('.lp-cast')?.classList.toggle('lp-motion-paused',state.motionPaused);button.setAttribute('aria-pressed',String(state.motionPaused));button.textContent=state.motionPaused?'Play animations':'Pause animations';}
    else if(action==='logout'){
      await api('/api/auth/logout',{method:'POST',body:{}});
      resetClientSession();
      retries.clear();location.hash='';render();
    }
    else if(action==='switch'){const workspace=state.account.user.workspace==='buyer'?'builder':'buyer';await api('/api/me/workspace',{method:'PATCH',body:{workspace}});await refresh(null);state.reviewOffer=null;state.setupAgentId=null;state.addingAgent=false;state.editing=false;location.hash='';render();}
    else if(action==='spending-export'){await RelayPayments.exportCsv();}
    else if(action==='spending-page'){const current=state.spendingHistory;state.spendingHistory=await api('/api/payments/history?tenantId='+encodeURIComponent(current.tenantId)+'&snapshot='+encodeURIComponent(current.snapshotId)+'&page='+encodeURIComponent(button.dataset.page));render();}
    else if(action==='spending-all'){state.spendingFrom='';state.spendingTo='';await refresh(null);render();}
    else if(action==='buyer-nav'){
      state.buyerTab=button.dataset.tab;state.agentPageId=null;
      if(state.buyerTab==='business' && typeof RelayTeams==='object'){
        state.tenantId=RelayTeams.entryTenant(state.account.memberships,state.tenantId);
        state.budgetAfter='';
        state.teamHistoryBefore='';
      }
      state.detail=null;
      state.editing=false;
      state.reviewStart=false;
      state.reviewOffer=null;
      if(state.buyerTab!=='request'){state.preferredAgent=null;state.retryFrom=null;}
      if(typeof RelayMarketplace==='object'&&location.pathname!=='/')history.pushState(null,'','/');
      location.hash=['tasks','scheduled','apps','tools','billing','activity'].includes(state.buyerTab)?state.buyerTab:'';
      await refresh(null);
      render();
    }
    else if(action==='task'){state.reviewStart=false;state.editing=false;await refresh(button.dataset.id);state.buyerTab=state.detail.task.status==='draft'?'request':'tasks';if(typeof RelayMarketplace!=='object')location.hash=`${state.detail.task.status==='draft'?'chat':'task'}=${button.dataset.id}`;render();}
    else if(action==='builder-tab'){state.setupAgentId=null;state.addingAgent=false;location.hash='';state.builderTab=button.dataset.tab;await refresh();render();}
    else if(action==='add-agent'){state.setupAgentId=null;state.addingAgent=true;state.agentIntroPart='profile';location.hash='agent-new';try{state.agentDraft=JSON.parse(sessionStorage.getItem(agentDraftKey()))||null;state.agentIntroPart=state.agentDraft?.part||'profile';}catch{state.agentDraft=null;}render();}
    else if(action==='continue-capabilities'){const form=document.getElementById('agent');if(!form.reportValidity())return;captureAgentDraft(form);state.agentIntroPart='capabilities';state.agentDraft.part='capabilities';saveAgentDraft();render();}
    else if(action==='edit-introduction'){state.agentIntroPart='profile';render();}
    else if((action==='stop-agent'||action==='close-agent')&&typeof RelayBuild==='object'&&typeof RelayMarketplace==='object'&&!RelayBuild.isBuilder()){state.addingAgent=false;await RelayMarketplace.go('/');}
    else if(action==='stop-agent'||action==='close-agent'){state.addingAgent=false;state.setupAgentId=null;state.builderTab='agents';location.hash='';render();}
    else if(action==='readiness-account'){state.returnAgentId=button.dataset.id;state.setupAgentId=null;state.builderTab='settings';location.hash='';render();}
    else if(action==='act-as'){
      state.actingAs=button.dataset.id||null;storeActing(state.actingAs);
      state.setupAgentId=null;state.addingAgent=false;state.builderTab='dashboard';state.agents=[];
      if(typeof RelayMarketplace==='object')await RelayMarketplace.go('/build');else{await refresh();render();}
    }
    else if(action==='manage-agent-as'){
      // From an organization's agent page: build as that organization, then open the agent's page in Build.
      state.actingAs=button.dataset.org;storeActing(state.actingAs);state.agents=[];
      await RelayMarketplace.go(button.dataset.href);
    }
    else if(action==='agent-tab'){state.setupAgentId=button.dataset.id;state.agentTab=button.dataset.tab;render();root.querySelector('#workspace-main')?.focus({preventScroll:true});}
    else if(action==='open-agent'||action==='agent-step'){state.setupAgentId=button.dataset.id;const a=state.agents.find(a=>a.id===state.setupAgentId);state.setupStage=action==='agent-step'?Number(button.dataset.step):(a.setupStage||2);if(typeof RelayBuild==='object')state.agentTab=action==='agent-step'?RelayBuild.STEP_TAB[state.setupStage]:RelayBuild.defaultTab(a);location.hash=`agent=${a.id}&step=${state.setupStage}`;if(action==='open-agent')await refresh(null);render();}
    else if(action==='add-capability'){document.querySelector('#capability-rows').insertAdjacentHTML('beforeend',capabilityRow());captureAgentDraft(document.getElementById('agent'));}
    else if(action==='remove-capability'){if(document.querySelectorAll('.capability-row').length>1){button.closest('.capability-row').remove();captureAgentDraft(document.getElementById('agent'));}else notice.textContent='Keep at least one capability.';}
    else if(action==='connect-runtime'||action==='disconnect-runtime'){
      const agent=state.agents.find(item=>item.id===button.dataset.id);
      await command(`/api/agents/${agent.id}/${action==='connect-runtime'?'connect-local':'disconnect'}`,'POST',{expectedVersion:agent.version});
      await refresh();render();notice.textContent=action==='connect-runtime'?'Runtime launched. Check connection, then save your quoting rules in Connect or Demonstrate.':'Runtime disconnected and credential revoked.';
    }
    else if(action==='authorize-local'){
      const task=state.detail.task;
      await command(`/api/tasks/${task.id}/authorize-local`,'POST',{expectedVersion:task.version,mode:'local-unpaid'});
      state.reviewStart=false;state.followExecution=true;await refresh();state.scrollTarget='.execution-update';render();
    }
    else if(action==='pause-execution'||action==='resume-execution'){
      const task=state.detail.task;
      await command(`/api/tasks/${task.id}/${action}`,'POST',{expectedVersion:task.version});
      await refresh();render();
    }
    else if(action==='accept-delivery'){
      const task=state.detail.task;
      await command(`/api/tasks/${task.id}/accept-delivery`,'POST',{expectedVersion:task.version,submissionId:button.dataset.id});
      await refresh();state.scrollTarget='.delivery-submission:last-of-type';render();
    }
    else if(action==='hide-start'){state.reviewStart=false;render();}
    else if(action==='confirm-end-engagement'||action==='keep-engagement'){state.confirmEndPlan=action==='confirm-end-engagement';render();}
    else if(action==='end-engagement'){
      const ended=await command(`/api/tasks/${state.detail.task.id}/engagement/end`,'POST',{expectedVersion:state.detail.task.version});
      state.confirmEndPlan=false;await refresh();render();
      const refunded=(ended.refunds||[]).length?` The refund of ${ended.refunds.length===1?'its test payment':'their test payments'} has started.`:'';
      notice.textContent=ended.cancelled.length?`Plan ended. ${ended.cancelled.length} milestone${ended.cancelled.length===1?'':'s'} cancelled; nothing more is charged.${refunded}`:'Plan ended.';
    }
    else if(action==='review-start'){state.reviewStart=true;state.scrollTarget='.start-review';render();}
    else if(action==='review-offer'||action==='close-review'){
      const reviewing = action === 'review-offer';
      if (reviewing && typeof recordOfferExposure === 'function') recordOfferExposure(button.dataset.id, 'reviewed');
      const offerId = reviewing ? button.dataset.id : state.reviewOffer;
      state.reviewOffer = reviewing ? offerId : null;
      state.scrollTarget = reviewing ? '.offer-confirm' : null;
      render();
      focusOfferReview(offerId, reviewing);
    }
    else if(action==='accept-offer'){
      const chosen=await command(`/api/tasks/${state.detail.task.id}/select`,'POST',{offerId:button.dataset.id,expectedVersion:state.detail.task.version});
      state.reviewOffer=null;await refresh();
      if(chosen?.status==='engagement'){state.reviewStart=false;render();notice.textContent='Plan accepted. Start milestone 1 when you’re ready; nothing has been charged.';return;}
      const needsApproval=state.detail.approval&&state.detail.approval.status!=='approved';
      state.reviewStart=!needsApproval;state.scrollTarget=needsApproval?'[aria-label="Company approval"]':'.start-review';render();
      root.querySelector('#workspace-main')?.focus({ preventScroll: true });
      notice.textContent=needsApproval?'Offer selected. Request fresh company approval below before starting.':'Offer selected. Review the remaining start requirements in this conversation. No charge or execution authorized.';
    }
    else if(action==='edit'||action==='stop-edit'){state.editing=action==='edit';state.editingTitleTouched=false;render();}
    else if(action==='refresh'){await refresh();render();}
    else if(action==='post'||action==='cancel'){
      if(action==='cancel'&&!window.confirm('Cancel this task? It will stay in your history and can no longer be changed.'))return;
      const task=state.detail.task;
      await command(`/api/tasks/${task.id}/${action}`,'POST',{expectedVersion:task.version});await refresh();if(action==='post'){state.reviewChatRequest=false;state.buyerTab='tasks';location.hash=`task=${task.id}`;}render();
    }
  },button.closest('form,.panel'));
});
root.addEventListener('input',event=>{if(event.target.closest('form#edit')){if(event.target.name==='title')state.editingTitleTouched=true;if(event.target.name==='brief'&&!state.editingTitleTouched){const title=event.target.form.querySelector('[name=title]');title.value=event.target.value.trim().split(/[\n.!?]/)[0].slice(0,120);}}if(event.target.id==='message-text'&&state.detail)state.messageDrafts[state.detail.task.id]=event.target.value;});
root.addEventListener('click', event => {
  if (!event.target.closest('.skip-workspace')) return;
  event.preventDefault();
  root.querySelector('#workspace-main')?.focus();
});
root.addEventListener('keydown',event=>{
  if (event.key === 'Escape') {
    const inspector = root.querySelector('.conversation-details[open]');
    if (inspector) {
      inspector.open = false;
      root.querySelector('.conversation-details-trigger')?.focus({preventScroll:true});
      return;
    }
  }
  if (event.target.tagName !== 'TEXTAREA' || event.key !== 'Enter' || event.isComposing) return;
  const chat = ['request', 'message'].includes(event.target.form?.id);
  // On-screen keyboards have no Shift + Enter, so Enter adds a line and the Send button submits.
  if ((chat && !event.shiftKey && !touchFirst()) || event.metaKey || event.ctrlKey) {
    event.preventDefault();
    if (!state.busy && event.target.value.trim()) event.target.form.requestSubmit();
  }
});
async function boot(){
  try {
    const config=await api('/api/config');state.authMode=config.authMode==='managed'?'managed':'local';state.features=config.features||{};
    if(state.authMode==='local')document.title='Relay · Local workspace';
    if(state.authMode==='managed'){
      document.title=state.features?.pilotConnections?'Relay · Private pilot':'Relay · Private staging';
      document.querySelector('.poc-strip').textContent=state.features?.pilotConnections?(state.features?.unpaidExecution?'Private pilot · invite-only · unpaid test runs · payments not enabled':'Private pilot · invite-only · test quotes · execution and payments not enabled'):'Private staging · real accounts and saved tasks · no payments or agent execution';
      if(location.pathname==='/auth/confirm'){
        const link=confirmationFromLink(location.hash);
        // Remove tokens from the address bar and history before anything else runs.
        history.replaceState(null,'','/auth/confirm');
        if(link.confirmation){state.confirmation=link.confirmation;state.auth='confirm';render();return;}
        if(link.error){state.auth='recover';render();notice.textContent=link.error;return;}
      }
    }
    const invite=location.hash.match(/^#team-invite=([A-Za-z0-9_-]{43})$/);if(invite){state.teamInviteToken=invite[1];state.buyerTab='business';history.replaceState(null,'',location.pathname);}
    if(typeof RelayAgentMarket === 'object' && RelayAgentMarket.storefrontId())state.buyerTab='market';
    if(['#market','#scheduled','#apps','#tools'].includes(location.hash))state.buyerTab=location.hash.slice(1);
    if(location.hash==='#billing')state.buyerTab='billing';
    if(location.hash==='#payment-recovery')state.recoveryOpen=true;
    if(location.hash==='#agent-new')state.addingAgent=true;if(location.hash==='#tasks')state.buyerTab='tasks';
    const setup=location.hash.match(/^#agent=([0-9a-f-]{36})&step=([1-3])$/);if(setup){state.setupAgentId=setup[1];state.setupStage=Number(setup[2]);}
    if(['#activity'].includes(location.hash))state.buyerTab='activity';
    const routed=typeof RelayMarketplace==='object'?RelayMarketplace.apply(RelayMarketplace.parse()):null;
    const id=routed||location.hash.match(/^#(?:task|chat)=([0-9a-f-]{36})$/)?.[1];
    // Q20: signed out (no session cookie), so skip the /api/me call that would only answer 401.
    if(config.hasSession===false){render();return;}
    await refresh(id);if(typeof RelayBuild==='object'&&typeof RelayMarketplace==='object'&&!location.hash){const route=RelayMarketplace.parse();if(await RelayBuild.ensure(route)){RelayMarketplace.apply(route);await refresh(id);}}if(state.addingAgent){try{state.agentDraft=JSON.parse(sessionStorage.getItem(agentDraftKey()))||null;state.agentIntroPart=state.agentDraft?.part||'profile';}catch{state.agentDraft=null;}}}
  catch(error){if(error.status!==401)notice.textContent=error.message;}
  render();
}
// Marketplace: real links, filters and the agent page (marketplace-ui.js).
if (typeof RelayMarketplace === 'object') {
  root.addEventListener('click', event => {
    const link = event.target.closest('a[data-route]');
    if (!link || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const url = new URL(link.href);
    if (url.origin !== location.origin) return;
    event.preventDefault();
    link.closest('details')?.removeAttribute('open');
    if (link.dataset.tab) {
      Object.assign(state, { buyerTab: link.dataset.tab, detail: null, agentPageId: null, editing: false, reviewOffer: null });
      history.pushState(null, '', '/#' + link.dataset.tab);
      run(async () => { if (typeof RelayBuild === 'object') await RelayBuild.ensure({ page: 'tab' }); await refresh(null); render(); });
      return;
    }
    run(() => RelayMarketplace.go(url.pathname));
  });
  root.addEventListener('click', event => {
    const button = event.target.closest('[data-action^="market-"]');
    if (!button) return;
    const action = button.dataset.action, f = RelayMarketplace.filters();
    if (action === 'market-filter') {
      const list = f[button.dataset.group], value = button.dataset.value;
      f[button.dataset.group] = list.includes(value) ? list.filter(item => item !== value) : [...list, value];
      RelayMarketplace.refreshList();
      root.querySelector(`[data-action="market-filter"][data-group="${button.dataset.group}"][data-value="${CSS.escape(value)}"]`)?.focus();
    } else if (action === 'market-rail-tab') { f.railTab = button.dataset.tab; RelayMarketplace.refreshList(); root.querySelector(`[data-action="market-rail-tab"][data-tab="${button.dataset.tab}"]`)?.focus(); }
    else if (action === 'market-more-categories') { f.allCategories = !f.allCategories; RelayMarketplace.refreshList(); }
    else if (action === 'market-price-reset') { f.price = [0, RelayMarketplace.PRICE_STOPS.length - 1]; RelayMarketplace.refreshList(); }
    else if (action === 'market-clear') { Object.assign(f, { q: '', categories: [], ways: [], works: [], evidence: [] }); RelayMarketplace.refreshList(); }
    else if (action === 'market-agent-tab') { state.agentTab = button.dataset.tab; render(); root.querySelector(`[data-action="market-agent-tab"][data-tab="${button.dataset.tab}"]`)?.focus(); }
    else if (action === 'market-copy-link') {
      const link = `${location.origin}/agents/${button.dataset.id}`;
      navigator.clipboard?.writeText(link).then(() => { notice.textContent = 'Link copied. It opens for signed-in members of this Relay workspace.'; }, () => { notice.textContent = link; });
    } else if (action === 'market-quote') {
      const m = state.agentPage?.market;
      if (!m || state.agentPage.id !== button.dataset.id) return;
      state.preferredAgent = { id: m.id, name: m.name, operatorName: m.builder, preferenceMode: 'agent', discoverySource: 'storefront' };
      state.retryFrom = null; state.postDraft = null; state.postTaskId = null; state.postFile = null;
      run(() => RelayMarketplace.go('/post'));
    } else if (action === 'market-post-open') { state.preferredAgent = null; state.postTaskId = null; render(); }
  });
  // List controls on Your work and Activity (marketplace-ui.js).
  const pageFilters = page => page === 'work' ? RelayMarketplace.workFilters() : RelayMarketplace.activityFilters();
  root.addEventListener('click', event => {
    if (event.target.closest('[data-action="page-rail-toggle"]')) { state.railOpen = !state.railOpen; render(); root.querySelector('[data-action="page-rail-toggle"]')?.focus(); return; }
    const button = event.target.closest('[data-action="page-set"], [data-action="page-filter-clear"]');
    if (!button) return;
    const page = button.dataset.page, f = pageFilters(page);
    if (button.dataset.action === 'page-filter-clear') page === 'work' ? Object.assign(f, { q: '', type: 'all' }) : Object.assign(f, { who: '' });
    else f[button.dataset.group] = button.dataset.value;
    render();
    root.querySelector(`[data-action="page-set"][data-group="${button.dataset.group}"][data-value="${CSS.escape(button.dataset.value || '')}"]`)?.focus();
  });
  root.addEventListener('change', event => {
    const check = event.target.closest('[data-page-check], [data-page-sort]');
    if (!check) return;
    const page = check.dataset.pageCheck || check.dataset.pageSort, f = pageFilters(page);
    if (check.dataset.pageCheck) f[check.dataset.group] = check.checked; else f.sort = check.value;
    render();
    root.querySelector(check.dataset.pageCheck ? `[data-page-check="${page}"]` : `[data-page-sort="${page}"]`)?.focus();
  });
  root.addEventListener('input', event => {
    if (event.target.dataset.pageName !== 'work') return;
    RelayMarketplace.workFilters().q = event.target.value;
    const caret = event.target.selectionStart;
    render();
    const input = root.querySelector('[data-page-name="work"]'); if (input) { input.focus(); input.setSelectionRange(caret, caret); }
  });
  // Packages ("Hire it"): owner editing on the agent page, buyer hiring.
  root.addEventListener('click', event => {
    const button = event.target.closest('[data-action^="package-"]');
    if (!button) return;
    const action = button.dataset.action;
    if (action === 'package-new') { state.packageForm = { id: null }; render(); root.querySelector('#package-title')?.focus(); }
    else if (action === 'package-edit') { state.packageForm = { id: button.dataset.id }; render(); root.querySelector('#package-title')?.focus(); }
    else if (action === 'package-cancel') { state.packageForm = null; render(); }
    else if (action === 'package-status') run(() => RelayMarketplace.setPackageStatus(button));
    else if (action === 'package-buy') run(() => RelayMarketplace.buyPackage(button));
  });
  root.addEventListener('change', event => {
    if (!event.target.matches('[data-market-has-packages]')) return;
    const f = RelayMarketplace.filters();
    f.ways = event.target.checked ? [...new Set([...f.ways, 'hire'])] : f.ways.filter(way => way !== 'hire');
    RelayMarketplace.refreshList();
  });
  root.addEventListener('input', event => {
    if (!event.target.matches('[data-market-name], #market-search-input')) return;
    RelayMarketplace.filters().q = event.target.value;
    if (state.buyerTab === 'market' && !state.agentPageId && !state.detail) RelayMarketplace.refreshList();
  });
  root.addEventListener('change', event => {
    if (!event.target.matches('[data-market-sort]')) return;
    state.marketSort = event.target.value;
    run(async () => { await refresh(null); RelayMarketplace.refreshList(); root.querySelector('[data-market-sort]')?.focus(); });
  });
  window.addEventListener('popstate', () => { if (state.account && !state.auth) run(() => RelayMarketplace.follow()); });
}
boot();

// Poll only active local workspaces, without interrupting typing or offer review.
// This is discovery/status refresh, never an automatic mutation or offer acceptance.
let lastInteraction=Date.now();
for(const type of ['pointerdown','keydown','input'])root.addEventListener(type,()=>{lastInteraction=Date.now();});
const workspaceRefresh = RelayRefresh.create();
const refreshedFields = ['attio','attioReceipts','spendingHistory','account','auth','tenantId','payments','recoveryData','operationsBacklog','operationsBacklogUser','schedules','executionQueue','workspaceApps','drive','team','teamHistory','companyBudget','tasks','agents','opportunities','work','quotes','detail','offers','relayTests','relayTestQueue','evaluationSuites'];
function workspaceSnapshot(value) {
  return JSON.stringify(refreshedFields.map(field => field === 'executionQueue' ? value[field]?.items : value[field]));
}
async function pollWorkspace() {
  if(typeof RelayExecution==='object')RelayExecution.updateClock();
  if(workspaceRefresh.pending||(state.authMode!=='local'&&!state.features?.unifiedBackend)||!state.account||state.auth||state.busy||state.filePreview||document.hidden||state.editing||state.addingAgent||(state.setupAgentId&&state.setupStage!==3)||state.reviewOffer||(state.builderReplyDirty&&root.querySelector('[data-supplier-message],[data-change-propose]'))||Date.now()-lastInteraction>300000)return;
  const interacting = () => (document.activeElement?.matches('input,textarea,select')&&state.detail?.task.scoping?.status!=='pending')||root.querySelector('.account-menu[open]')||document.activeElement?.closest('details[open]:not(.workspace-navigation)');
  if(interacting())return;
  if(!state.recoveryOpen&&!['scheduled','apps','tools'].includes(state.buyerTab)&&state.account.user.workspace==='buyer'&&(!state.detail||(state.detail.task.status==='draft'&&state.detail.task.scoping?.status!=='pending')))return;
  const token = workspaceRefresh.begin(state, actionRevision);
  if (!token) return;
  const candidate = { ...state };
  try {
    await refresh(state.detail?.task.id, candidate, true);
    // A background read cannot win over navigation, a command, or newly focused input.
    if(state.busy||!workspaceRefresh.current(token,state,actionRevision)||interacting())return;
    if(workspaceSnapshot(candidate)!==workspaceSnapshot(state)) {
      for(const field of refreshedFields)state[field]=candidate[field];
      render();
    }
  } catch(error) {
    if(workspaceRefresh.current(token,state,actionRevision)&&!state.busy) {
      if(error.status===401)showError(error);
      else if ([403,404].includes(error.status)) {
        try { await recoverUnavailableTask(error); } catch (refreshError) { showError(refreshError); }
      }
    }
    // Transient polling failures retry on the next interval without flashing UI.
  } finally { workspaceRefresh.finish(token); }
}
setInterval(pollWorkspace,2000);

function agentDraftKey(){return `relay-agent-draft:${state.account?.user.id||'visitor'}`;}
// Browser storage can be blocked (private windows); the draft then lives only on this page.
function saveAgentDraft(){try{sessionStorage.setItem(agentDraftKey(),JSON.stringify(state.agentDraft));}catch{}}
function captureAgentDraft(form){
 const data=new FormData(form);state.agentDraft={name:data.get('name'),kind:data.get('kind'),purpose:data.get('purpose'),domain:data.get('domain'),part:state.agentIntroPart,capabilities:form.querySelectorAll('.capability-row').length?[...form.querySelectorAll('.capability-row')].map(row=>({categoryId:row.querySelector('[name=categoryId]')?.value||'',category:row.querySelector('[name=category]')?.value||'',task:row.querySelector('[name=capability]').value,metadata:capabilityMetadata(row)})):state.agentDraft?.capabilities||[]};
 try{sessionStorage.setItem(agentDraftKey(),JSON.stringify(state.agentDraft));}catch{notice.textContent='Draft cannot be saved in this browser. Keep the page open until you save the agent.';}
 document.querySelector('#agent-preview')?.replaceChildren();const preview=document.querySelector('#agent-preview');if(preview)preview.innerHTML=agentPreview(state.agentDraft);
 const domain=form.querySelector('[name=domain]');if(domain)domain.required=data.get('kind')==='specialist';
}
root.addEventListener('input',event=>{const form=event.target.closest('form#agent');if(form)captureAgentDraft(form);});
root.addEventListener('change',event=>{if(event.target.name==='integration'&&event.target.form?.id==='agent-connection'){document.querySelector('#connection-explainer').innerHTML=connectionExplanation(event.target.value);}const form=event.target.closest('form#agent');if(form)captureAgentDraft(form);});

root.addEventListener('change',event=>{if(event.target.id==='registry-agent'){if(typeof RelaySupplier==='object')RelaySupplier.clear();const id=event.target.value;if(!id){state.setupAgentId=null;state.addingAgent=true;state.agentIntroPart='profile';location.hash='agent-new';}else{state.addingAgent=false;state.setupAgentId=id;state.setupStage=state.agents.find(a=>a.id===id)?.setupStage||2;location.hash=`agent=${id}&step=${state.setupStage}`;}render();}});

root.addEventListener('change',event=>{if(event.target.matches?.('[data-price-range]')){const f=RelayMarketplace.filters(),v=Number(event.target.value),side=event.target.dataset.priceRange;f.price=side==='lo'?[Math.min(v,f.price[1]),f.price[1]]:[f.price[0],Math.max(v,f.price[0])];RelayMarketplace.refreshList();root.querySelector(`[data-price-range="${side}"]`)?.focus();return;}if(event.target.matches?.('[data-category-pick]')){const form=event.target.closest('form#agent');const needs=event.target.value==='other',has=!!event.target.closest('.capability-row')?.querySelector('[name=category]');if(form&&needs!==has){captureAgentDraft(form);render();}return;}if(event.target.matches?.('[data-post-kind]')){const form=event.target.form;state.postDraft={...(state.postDraft||{}),title:form.elements.title?.value||'',brief:form.elements.brief?.value||'',criteria:form.elements.criteria?.value||''};state.postKind=event.target.value;render();return;}if(event.target.matches?.('[data-check-type]')){state.checkType=event.target.value;render();return;}if(event.target.matches?.('[data-attach-role]')){state.attachRole=event.target.value;render();return;}if(event.target.matches?.('[data-connect-provider]')){state.connectProvider=event.target.value;render();return;}if(event.target.id==='team-workspace')run(async()=>{state.tenantId=event.target.value;state.budgetAfter='';state.teamInviteLink=null;await refresh(null);render();});});

root.addEventListener('change', event => {
  if (event.target.form?.id === 'schedule-create') RelayRecurring.preview(event.target.form);
});
root.addEventListener('toggle', event => {
  if (event.target.matches?.('.recurring-setup') && event.target.open) {
    RelayRecurring.preview(event.target.querySelector('form'));
  }
}, true);

root.addEventListener('input', event => {
  if (event.target.matches('[data-context-search]')) {
    const query = event.target.value.toLowerCase();
    const select = event.target.form.querySelector('[name="sourceId"]');
    for (const option of select.options) option.hidden = !option.textContent.toLowerCase().includes(query);
    const match = [...select.options].find(option => !option.hidden);
    select.value = match?.value || '';
  }
  if (event.target.id === 'message-text' && /@[^\s]*$/.test(event.target.value)) {
    const picker = root.querySelector('[data-context-picker]');
    if (picker) picker.open = true;
  }
});

// Filter in place to preserve search focus and avoid rebuilding the workspace.
root.addEventListener('input', event => {
  if (event.target.matches('[data-agent-market-search]')) {
    state.agentMarketQuery = event.target.value;
    RelayAgentMarket.search(root, true);
  }
});
root.addEventListener('change', event => {
  if (event.target.matches('[data-agent-market-type]')) {
    state.agentMarketType = event.target.value;
    RelayAgentMarket.search(root);
  }
});

root.addEventListener('toggle', event => {
  if (event.target.matches('.notification-menu')) state.notificationsOpen = event.target.open;
  if (event.target.matches('.conversation-details') && !event.target.open &&
      (event.target.contains(document.activeElement) || document.activeElement === document.body)) {
    root.querySelector('.conversation-details-trigger')?.focus({ preventScroll: true });
  }
}, true);
root.addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  const menu = event.target.closest('.account-menu[open], .notification-menu[open]');
  if (!menu) return;
  event.preventDefault();
  if (menu.matches('.notification-menu')) state.notificationsOpen = false;
  menu.open = false;
  menu.querySelector('summary')?.focus();
});
let notificationPolling = false;
setInterval(async () => {
  if (notificationPolling || !state.account || state.auth || !state.features?.notifications || state.busy || document.hidden) return;
  notificationPolling = true;
  try {
    const previousMarkup = RelayNotifications.view();
    await RelayNotifications.load();
    const slot = root.querySelector('#notification-slot');
    // Do not replace controls under someone's pointer or keyboard focus.
    if (slot && !slot.querySelector('details[open]') && !slot.contains(document.activeElement)) {
      const markup = RelayNotifications.view();
      if (previousMarkup !== markup) slot.innerHTML = markup;
    }
  } catch { state.notificationError = 'Updates could not load. Try Refresh.'; }
  finally { notificationPolling = false; }
}, 15000);

function resizeChatComposer(input) {
  if(!input)return;
  input.style.height='auto';
  input.style.height=Math.min(144,input.scrollHeight)+'px';
}
root.addEventListener('input', event => {
  if(event.target.closest('[data-supplier-message],[data-change-propose]'))state.builderReplyDirty=true;
  if(event.target.id==='message-text') {
    resizeChatComposer(event.target);
  }
});

// Connection badges age in place ("checked in 20 s ago" → "Offline"); nothing re-renders.
setInterval(() => { if (typeof RelayBuild === 'object') RelayBuild.tickConnections(document.querySelectorAll('[data-conn-at]')); }, 5000);

// Update only the elapsed label; background timing must not remount controls.
setInterval(() => {
  for (const node of document.querySelectorAll('[data-reply-start]')) {
    const seconds = Math.max(0, Math.floor((Date.now() - Number(node.dataset.replyStart)) / 1000));
    node.textContent = `${seconds}s elapsed`;
  }
}, 1000);

// Storefront links are local authenticated routes; browser Back restores discovery.
if (typeof window === 'object') window.addEventListener('hashchange', event => {
  const profile = RelayAgentMarket.storefrontId();
  const returning = location.hash === '#market' && new URL(event.oldURL).hash.startsWith('#storefront=');
  if ((!profile && !returning) || !state.account || state.auth) return;
  state.buyerTab = 'market';
  if (returning && state.account.user.workspace === 'builder') { state.setupAgentId=null;state.addingAgent=false;state.builderTab='agents'; }
  state.detail = null;
  run(async () => { await refresh(null); render(); root.querySelector('#workspace-main')?.focus(); });
});

// Native details must be open on desktop; styling its children cannot unhide them.
const mobileNavigationQuery = globalThis.matchMedia?.('(max-width: 760px)');
mobileNavigationQuery?.addEventListener('change', event => {
  const navigation = root.querySelector('.workspace-navigation');
  if (navigation) navigation.open = !event.matches;
});

function capabilityMetadata(row) { return Object.fromEntries(['industries','regions','outputs','tools'].map(key=>[key,(row.querySelector(`[name=cap-${key}]`)?.value||'').split(',').map(value=>value.trim()).filter(Boolean)])); }
