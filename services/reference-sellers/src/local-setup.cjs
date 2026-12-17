'use strict';

// Sets up the reference sellers on a local Relay through its HTTP API, exactly as
// a builder would (build contract §9): sign up (or sign in), create each agent,
// configure it, issue a 30-day supplier credential FIRST, pass the Relay test with
// that credential (a pass is bound to the credential), publish, then set the
// negotiation rules. No direct database writes and no invented evidence.
//
// State (account password, agent ids, credentials) lives in a private file
// (mode 0600, gitignored `.relay/`). Re-running reuses it.

const { randomBytes } = require('node:crypto');
const { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync, lstatSync, chmodSync } = require('node:fs');
const { dirname } = require('node:path');
const { SELLERS, MINIMUM_PAYOUT_MINOR } = require('./catalog.cjs');
const { createReferenceSeller } = require('./seller.cjs');

const ACCOUNT_EMAIL = 'reference-sellers@relay.local';
const ACCOUNT_NAME = 'Relay reference sellers';
const CREDENTIAL_SECONDS = 30 * 86400;
const RENEW_BEFORE_MS = 2 * 86400000;
const RULE_FIELDS = ['floorMinor', 'maxDiscountPct', 'autoAcceptMinor', 'offerTtlMinutes', 'acceptAiBuyers'];

function readState(path) {
  if (!existsSync(path)) return null;
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077)) throw new Error('STATE_PERMISSIONS: the reference sellers state file must be private (chmod 600).');
  return JSON.parse(readFileSync(path, 'utf8'));
}
function writeState(path, state) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600, flag: 'w' });
  chmodSync(temporary, 0o600);
  renameSync(temporary, path);
}

// A cookie session against one local Relay origin.
function createSession(origin, fetchImpl = fetch) {
  let cookie = '', csrf = '';
  async function call(path, body, method = body === undefined ? 'GET' : 'POST') {
    const headers = { Origin: origin, ...(cookie ? { Cookie: cookie } : {}) };
    if (method !== 'GET') Object.assign(headers, { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf, 'Idempotency-Key': randomBytes(16).toString('hex') });
    const response = await fetchImpl(`${origin}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(15000) });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    const result = await response.json().catch(() => null);
    if (!response.ok) {
      const error = new Error(`${method} ${path.replace(/[0-9a-f-]{36}/g, ':id')} → ${response.status} ${result?.error?.code || ''}`.trim());
      error.status = response.status; error.code = result?.error?.code;
      throw error;
    }
    if (result?.csrf) csrf = result.csrf;
    return result;
  }
  return { call };
}

// Hosted (build contract §11): an invited account the operator created on the
// pilot. Never registers, and the password is never stored in the state file.
async function signInExisting(session, account) {
  try { return await session.call('/api/auth/login', { email: account.email, password: account.password }); }
  catch (error) {
    if (error.status === 401 || error.status === 400 || error.status === 403) throw new Error(`Couldn’t sign in as ${account.email} on this Relay (${error.code || error.status}). Check the email, the password and that the account is invited and verified.`);
    throw error;
  }
}

async function signIn(session, state) {
  if (state.account?.password) {
    try { return await session.call('/api/auth/login', { email: state.account.email, password: state.account.password }); }
    catch (error) { if (error.status !== 401 && error.status !== 400) throw error; }
  }
  const password = state.account?.password || `Relay reference ${randomBytes(18).toString('base64url')}`;
  state.account = { email: ACCOUNT_EMAIL, password };
  try { return await session.call('/api/auth/register', { name: ACCOUNT_NAME, email: ACCOUNT_EMAIL, password, workspace: 'builder' }); }
  catch (error) {
    if (error.code === 'ACCOUNT_UNAVAILABLE') throw new Error(`${ACCOUNT_EMAIL} already exists on this Relay but the private state file doesn't hold its password. Use a fresh local database, or restore the state file.`);
    throw error;
  }
}

async function agentById(session, agentId) {
  return (await session.call('/api/agents')).agents.find(item => item.id === agentId) || null;
}

async function ensureAgent(session, seller, saved) {
  let agent = saved?.agentId ? await agentById(session, saved.agentId) : null;
  if (!agent) agent = (await session.call('/api/agents')).agents.find(item => item.name === seller.name) || null;
  if (!agent) {
    const created = await session.call('/api/agents', { name: seller.name, kind: 'general', integration: 'sdk', purpose: seller.purpose, capabilities: [seller.capability] });
    agent = await agentById(session, created.agentId);
  }
  if (agent.integration !== 'sdk' || !agent.rules.automaticRequested || agent.rules.minimumPayout !== MINIMUM_PAYOUT_MINOR || agent.rules.concurrency < 5) {
    await session.call(`/api/agents/${agent.id}`, { expectedVersion: agent.version, integration: 'sdk', setupStage: 3, automaticRequested: true, minimumPayout: MINIMUM_PAYOUT_MINOR, concurrency: 5 }, 'PATCH');
    agent = await agentById(session, agent.id);
  }
  return agent;
}

async function ensureCredential(session, agent, saved, now) {
  const reusable = saved?.agentId === agent.id && saved.credential && agent.runtime.expiresAt && agent.runtime.expiresAt > now() + RENEW_BEFORE_MS;
  if (reusable) return { credential: saved.credential, issued: false };
  const issued = await session.call(`/api/agents/${agent.id}/supplier-credentials`, { expectedVersion: agent.version, expiresInSeconds: CREDENTIAL_SECONDS });
  return { credential: issued.token, issued: true };
}

// Passes the agent's Relay test with its current credential (rotation means re-qualifying).
async function ensureQualified(session, agentId, seller, runtime, { attempts = 20, pauseMs = 250 } = {}) {
  const qualified = agent => agent.capabilities.some(item => item.qualification === 'qualified');
  let agent = await agentById(session, agentId);
  if (qualified(agent)) return agent;
  await runtime.heartbeat();
  agent = await agentById(session, agentId);
  const capability = agent.capabilities.find(item => item.categoryId === seller.capability.categoryId) || agent.capabilities[0];
  const pending = capability.assessment && ['test_pending', 'revision_pending'].includes(capability.assessment.status);
  if (!pending) await session.call(`/api/agents/${agentId}/qualifications`, { expectedVersion: agent.version, capabilityId: capability.id, rubric: seller.rubric });
  for (let attempt = 0; attempt < attempts; attempt++) {
    await runtime.tick();
    agent = await agentById(session, agentId);
    if (qualified(agent)) return agent;
    const status = agent.capabilities.find(item => item.id === capability.id)?.assessment?.status;
    if (status === 'failed') throw new Error(`${seller.key} failed its Relay test.`);
    await new Promise(resolve => setTimeout(resolve, pauseMs));
  }
  throw new Error(`${seller.key} did not finish its Relay test.`);
}

async function ensurePublishedWithRules(session, agentId, seller) {
  let agent = await agentById(session, agentId);
  if (agent.listingStatus !== 'published') {
    await session.call(`/api/agents/${agentId}/listing`, { expectedVersion: agent.version, status: 'published' }, 'PATCH');
    agent = await agentById(session, agentId);
  }
  const current = await session.call(`/api/agents/${agentId}/negotiation-rules`);
  if (RULE_FIELDS.some(field => current[field] !== seller.rules[field])) {
    await session.call(`/api/agents/${agentId}/negotiation-rules`, { ...seller.rules, expectedVersion: current.version }, 'PUT');
  }
  return agentById(session, agentId);
}

// Returns one ready runtime per seller (not yet running).
// account: { email, password } of an existing account (hosted). Without it, the local
// account is signed up or signed in from the state file. Returns the runtimes; the
// operator's user id and each credential's expiry are on `runtimes.operatorId` and
// each runtime's `credentialExpiresAt`.
async function setupReferenceSellers({ origin, statePath, account = null, fetchImpl = fetch, now = Date.now, pollMs = 2000, onEvent = () => {}, sellers = SELLERS }) {
  const state = readState(statePath) || {};
  if (state.origin && state.origin !== origin) throw new Error('STATE_ORIGIN_MISMATCH: this state file belongs to another Relay origin.');
  state.origin = origin;
  state.sellers ||= {};
  const session = createSession(origin, fetchImpl);
  const me = account ? await signInExisting(session, account) : await signIn(session, state);
  if (account) state.account = { email: account.email };
  writeState(statePath, state);
  const runtimes = [];
  for (const seller of sellers) {
    const agent = await ensureAgent(session, seller, state.sellers[seller.key]);
    const { credential, issued } = await ensureCredential(session, agent, state.sellers[seller.key], now);
    state.sellers[seller.key] = { agentId: agent.id, credential };
    writeState(statePath, state);
    const runtime = createReferenceSeller({ origin, credential, agentId: agent.id, processor: seller.processor, negotiation: { strategy: seller.strategy },
      listPriceMinor: seller.listPriceMinor, deliveryMinutes: seller.deliveryMinutes, fetchImpl, now, pollMs, onEvent: (type, detail) => onEvent(seller.key, type, detail) });
    if (issued) await runtime.heartbeat();
    await ensureQualified(session, agent.id, seller, runtime);
    const published = await ensurePublishedWithRules(session, agent.id, seller);
    runtimes.push({ key: seller.key, agentId: agent.id, name: seller.name, runtime, credential, credentialExpiresAt: published.runtime?.expiresAt ?? null });
  }
  runtimes.operatorId = me?.user?.id || null;
  return runtimes;
}

module.exports = { setupReferenceSellers, createSession, readState, ACCOUNT_EMAIL };
