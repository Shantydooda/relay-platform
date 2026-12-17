'use strict';

// AI connections: OAuth clients, codes and buyer tokens, and the principal an AI
// acts as (docs/specs/Agents-Hiring-Agents-v1-Build-Contract.md §2.6–2.9, §3.5, §3.6).
//
// - An AI is never a user. buyerPrincipal(token) resolves the principal's own actor
//   and adds a frozen `actor.agent = { connectionId, mandateId, tokenId, scopes }`
//   (D1). The raw token never travels on the actor; guards re-validate by tokenId.
// - Authorization code + PKCE S256 only, public clients ('none'), exact redirect
//   URI match (loopback ports may differ, RFC 8252 §7.3), 60-second single-use
//   codes, hashed tokens, refresh rotation with whole-family revocation on reuse.
// - A paused, revoked or expired mandate is not an auth failure: it is reported as
//   `mandateState`, and the buyer API turns it into a tool error (§4.1).

const { randomUUID, randomBytes, createHash, timingSafeEqual } = require('node:crypto');
const { fail, text, exactKeys } = require('../../../packages/contracts/src/input.cjs');

// D2: an AI actor may call only these. Each guard checks its own column: the local
// guard sees marketplace methods by their bare names, the managed guard as
// `marketplace.<name>` (§3.6).
const BUYER_AGENT_COMMANDS = Object.freeze([
  ['marketplace.discover', 'discover'],
  ['marketplace.browse', 'browse'],
  ['marketplace.listing', 'listing'],
  ['createTask', 'createTask'],
  ['mutateTask', 'mutateTask'],
  ['addInput', 'addInput'],
  ['marketplace.offers', 'offers'],
  ['counterOffer', 'counterOffer'],
  ['acceptOffer', 'acceptOffer'],
  ['detail', 'detail'],
  ['download', 'download'],
  ['reviewDelivery', 'reviewDelivery'],
  ['cancelExecution', 'cancelExecution'],
  ['mandate', 'mandate'],
  ['balance', 'balance'],
  ['receipt', 'receipt'],
].map(([managed, local]) => Object.freeze({ local, managed })));

const ACCESS_TTL_MS = 60 * 60 * 1000;
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const CODE_TTL_MS = 60 * 1000;
const REGISTRATION_WINDOW_MS = 60 * 60 * 1000;
const REGISTRATIONS_PER_WINDOW = 10;
const LOCAL_LOOPBACK_REGISTRATIONS_PER_WINDOW = 1000;
const SCOPES = Object.freeze(['buy']);
// Hosted MCP clients that may receive a code (§2.7). Loopback is checked separately.
const HOSTED_REDIRECTS = Object.freeze(['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback']);
const TOKEN_PATTERN = /^(rba|rbr)_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([A-Za-z0-9_-]{43})$/;
const PKCE_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const sha256 = value => createHash('sha256').update(value).digest('hex');
const secret = () => randomBytes(32).toString('base64url');
function sameHash(candidate, stored) {
  const a = Buffer.from(String(candidate)), b = Buffer.from(String(stored));
  return a.length === b.length && timingSafeEqual(a, b);
}
// OAuth endpoints answer with RFC 6749 / 7591 error codes (lowercase); the route
// module turns these into `{ error, error_description }`.
const oauthError = (status, code, message) => fail(status, code, message);

function loopbackRedirect(value) {
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(url.hostname)) return null;
  if (url.username || url.password || url.hash || url.search) return null;
  return url;
}
function allowedRedirect(value) {
  if (typeof value !== 'string' || value.length > 512 || /[\s\0]/.test(value)) return false;
  return HOSTED_REDIRECTS.includes(value) || !!loopbackRedirect(value);
}
// Exact string match, except that a loopback redirect may use another port (RFC 8252 §7.3).
function matchesRegistered(client, redirectUri) {
  if (typeof redirectUri !== 'string') return false;
  if (client.redirectUris.includes(redirectUri)) return true;
  const asked = loopbackRedirect(redirectUri);
  if (!asked) return false;
  return client.redirectUris.some(registered => {
    const known = loopbackRedirect(registered);
    return !!known && known.hostname === asked.hostname && known.pathname === asked.pathname;
  });
}
function isLoopbackAddress(ip) {
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(String(ip));
}
function mandateState(mandate, time) {
  if (!mandate || mandate.status === 'revoked') return 'revoked';
  if (mandate.expiresAt <= time) return 'expired';
  return mandate.status === 'paused' ? 'paused' : 'active';
}
function connectionView(connection) {
  const { id, mandateId, clientId, clientName, status, createdAt, lastUsedAt, revokedAt, version } = connection;
  return { id, mandateId, clientId, clientName, status, createdAt, lastUsedAt: lastUsedAt || null, revokedAt: revokedAt || null, version };
}
function principalOnly(actor) {
  if (!actor?.user?.id || actor.recoveryRequired) fail(403, 'FORBIDDEN', 'An active account is required.');
  // D2: an AI never manages connections, consents or approves.
  if (actor.agent) fail(403, 'FORBIDDEN', 'Only your person can do this in Relay.');
}

function createAgentConnections(context) {
  const { repository, command, now } = context;
  const registrations = new Map();

  function admitRegistration(ip) {
    const time = now(), key = sha256(`oauth-register:${ip || 'unknown'}`);
    const limit = context.localExecution && isLoopbackAddress(ip) ? LOCAL_LOOPBACK_REGISTRATIONS_PER_WINDOW : REGISTRATIONS_PER_WINDOW;
    const recent = (registrations.get(key) || []).filter(at => at > time - REGISTRATION_WINDOW_MS);
    if (recent.length >= limit) fail(429, 'RATE_LIMITED', 'Too many client registrations from this address. Try again later.');
    recent.push(time);
    registrations.set(key, recent);
    if (registrations.size > 10000) for (const [entry, times] of registrations) if (!times.some(at => at > time - REGISTRATION_WINDOW_MS)) registrations.delete(entry);
    return key;
  }

  // ---- Authorization request (shared by authorize-info, consent and deny) ----
  function authorizationInput(input) {
    const value = name => input?.[name] === undefined || input[name] === null || input[name] === '' ? undefined : input[name];
    const clientId = value('clientId') ?? value('client_id');
    const redirectUri = value('redirectUri') ?? value('redirect_uri');
    const codeChallenge = value('codeChallenge') ?? value('code_challenge');
    const method = value('codeChallengeMethod') ?? value('code_challenge_method') ?? 'S256';
    const responseType = value('responseType') ?? value('response_type') ?? 'code';
    const state = value('state');
    const resource = value('resource');
    const scope = value('scope');
    if (typeof clientId !== 'string' || !UUID_PATTERN.test(clientId)) oauthError(400, 'invalid_request', 'Unknown client.');
    if (typeof redirectUri !== 'string') oauthError(400, 'invalid_request', 'redirect_uri is required.');
    return { clientId, redirectUri, codeChallenge, method, responseType, state, resource, scope };
  }
  // Checks that never redirect (client and redirect URI), then the rest. A bad
  // client or redirect URI must never be redirected to (RFC 6749 §4.1.2.1).
  async function checkAuthorization(repo, input) {
    const request = authorizationInput(input);
    const client = await repo.get('oauth-client', request.clientId);
    if (!client || client.status !== 'active') oauthError(400, 'invalid_request', 'Unknown client.');
    if (!matchesRegistered(client, request.redirectUri)) oauthError(400, 'invalid_request', 'The redirect URI does not match this client’s registration.');
    if (request.responseType !== 'code') oauthError(400, 'unsupported_response_type', 'Only the authorization code flow is supported.');
    if (request.method !== 'S256') oauthError(400, 'invalid_request', 'PKCE with S256 is required.');
    if (typeof request.codeChallenge !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(request.codeChallenge)) oauthError(400, 'invalid_request', 'A PKCE S256 code challenge is required.');
    if (request.state !== undefined && (typeof request.state !== 'string' || request.state.length > 500)) oauthError(400, 'invalid_request', 'The state is too long.');
    if (request.resource !== undefined && (typeof request.resource !== 'string' || request.resource.length > 512)) oauthError(400, 'invalid_target', 'Unknown resource.');
    if (request.scope !== undefined && (typeof request.scope !== 'string' || request.scope.split(' ').some(item => !SCOPES.includes(item)))) oauthError(400, 'invalid_scope', 'The only scope is "buy".');
    return { request, client };
  }
  function redirectWith(redirectUri, params) {
    const url = new URL(redirectUri);
    for (const [name, value] of Object.entries(params)) if (value !== undefined) url.searchParams.set(name, value);
    return url.toString();
  }

  // ---- Tokens ----
  async function issueTokens(repo, connection, { clientId, resource }) {
    const time = now();
    const accessId = randomUUID(), refreshId = randomUUID();
    const accessSecret = secret(), refreshSecret = secret();
    const base = { connectionId: connection.id, mandateId: connection.mandateId, clientId, ownerId: connection.principalId, tenantId: connection.id,
      scopes: [...SCOPES], resource: resource || null, createdAt: time, rotatedTo: null, version: 1 };
    await repo.save('buyer-token', { ...base, id: accessId, kind: 'access', status: 'active', secretHash: sha256(accessSecret), expiresAt: time + ACCESS_TTL_MS });
    await repo.save('buyer-token', { ...base, id: refreshId, kind: 'refresh', status: 'active', secretHash: sha256(refreshSecret), expiresAt: time + REFRESH_TTL_MS });
    return { access_token: `rba_${accessId}.${accessSecret}`, token_type: 'Bearer', expires_in: ACCESS_TTL_MS / 1000, refresh_token: `rbr_${refreshId}.${refreshSecret}`, scope: SCOPES.join(' ') };
  }
  // Every access and refresh token of a connection (its token family).
  async function revokeFamily(repo, connectionId, reason) {
    const time = now();
    let after = '';
    while (true) {
      const tokens = await repo.page('buyer-token', 'tenant_id', connectionId, { after, limit: 100 });
      for (const token of tokens) {
        if (token.status === 'revoked') continue;
        await repo.save('buyer-token', { ...token, status: 'revoked', revokedAt: time, revokedReason: reason, version: token.version + 1 });
      }
      if (tokens.length < 100) break;
      after = tokens.at(-1).id;
    }
  }
  async function revokeConnection(repo, connection, reason) {
    if (connection.status === 'active') {
      const time = now();
      await repo.save('ai-connection', { ...connection, status: 'revoked', revokedAt: time, revokedReason: reason, version: connection.version + 1 });
      const mandate = await repo.get('mandate', connection.mandateId, true);
      if (mandate?.connectionId === connection.id) await repo.save('mandate', { ...mandate, connectionId: null, updatedAt: time, version: mandate.version + 1 });
      await context.buyingEvents.record(repo, { principalId: connection.principalId, taskId: null, mandateId: connection.mandateId, connectionId: connection.id,
        actor: reason === 'principal' ? 'principal' : 'system', type: 'connection.revoked', amountMinor: null, offerId: null, holdId: null, approvalId: null, data: { reason }, at: time });
    }
    await revokeFamily(repo, connection.id, reason);
  }
  function parseToken(raw, kind) {
    const match = typeof raw === 'string' ? TOKEN_PATTERN.exec(raw) : null;
    if (!match || match[1] !== kind) return null;
    return { id: match[2], secret: match[3] };
  }

  // rba_<tokenId>.<secret> → { actor (with actor.agent), connectionId, mandateId, scopes, mandateState }.
  async function buyerPrincipal(token) {
    const parsed = parseToken(token, 'rba');
    if (!parsed) fail(401, 'TOKEN_INVALID', 'Connect your AI to Relay again.');
    const found = await repository.read(async repo => {
      const record = await repo.get('buyer-token', parsed.id);
      if (!record || record.kind !== 'access' || !sameHash(sha256(parsed.secret), record.secretHash)) fail(401, 'TOKEN_INVALID', 'Connect your AI to Relay again.');
      const connection = await repo.get('ai-connection', record.connectionId);
      if (!connection || connection.status !== 'active' || connection.mandateId !== record.mandateId) fail(401, 'CONNECTION_REVOKED', 'This AI connection was disconnected. Your person can reconnect it in Relay.');
      if (record.status !== 'active') fail(401, 'TOKEN_INVALID', 'Connect your AI to Relay again.');
      if (record.expiresAt <= now()) fail(401, 'TOKEN_EXPIRED', 'The access token expired. Refresh it and try again.');
      return { record, connection, mandate: await repo.get('mandate', connection.mandateId) };
    });
    const { record, connection, mandate } = found;
    const resolve = context.resolveActor || context.resolveOperator;
    if (typeof resolve !== 'function') fail(401, 'TOKEN_INVALID', 'Connect your AI to Relay again.');
    const current = await resolve(connection.principalId).catch(() => null);
    if (!current?.user?.id || current.organization || current.user.id !== connection.principalId) fail(401, 'CONNECTION_REVOKED', 'This AI connection is no longer available.');
    const agent = Object.freeze({ connectionId: connection.id, mandateId: connection.mandateId, tokenId: record.id, scopes: Object.freeze([...record.scopes]) });
    const user = current.user.name || !connection.principalName ? current.user : { ...current.user, name: connection.principalName };
    const actor = Object.freeze({ user, memberships: current.memberships || [], agent });
    return { actor, connectionId: connection.id, mandateId: connection.mandateId, scopes: [...record.scopes], mandateState: mandateState(mandate, now()) };
  }

  // Re-validation for the access guards: the actor carries only tokenId, so the
  // stored token is read again. Throws 401 when the token or connection is gone.
  async function verifyAgentActor(actor) {
    const agent = actor?.agent;
    if (!agent || typeof agent.tokenId !== 'string' || !UUID_PATTERN.test(agent.tokenId)) fail(401, 'TOKEN_INVALID', 'Connect your AI to Relay again.');
    return repository.read(async repo => {
      const record = await repo.get('buyer-token', agent.tokenId);
      if (!record || record.kind !== 'access' || record.status !== 'active' || record.connectionId !== agent.connectionId ||
        record.mandateId !== agent.mandateId || record.ownerId !== actor.user?.id) fail(401, 'TOKEN_INVALID', 'Connect your AI to Relay again.');
      if (record.expiresAt <= now()) fail(401, 'TOKEN_EXPIRED', 'The access token expired. Refresh it and try again.');
      const connection = await repo.get('ai-connection', agent.connectionId);
      if (!connection || connection.status !== 'active') fail(401, 'CONNECTION_REVOKED', 'This AI connection was disconnected.');
      return true;
    });
  }

  // Called first thing in mutateTask (after taskFor). An AI may post, and cancel before hire.
  function assertAiAction(actor, action, task) {
    if (!actor?.agent) return;
    if (action === 'post') return;
    if (action === 'cancel' && !task?.assignment) return;
    fail(403, 'AI_ACTION_UNAVAILABLE', 'Your AI can’t do this here.');
  }

  // ---- Dynamic client registration (RFC 7591), INTERNAL ----
  async function registerOAuthClient(body, ip) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) oauthError(400, 'invalid_client_metadata', 'Send the client metadata as a JSON object.');
    const uris = body.redirect_uris;
    if (!Array.isArray(uris) || uris.length < 1 || uris.length > 5) oauthError(400, 'invalid_redirect_uri', 'Register between one and five redirect URIs.');
    if (!uris.every(allowedRedirect)) oauthError(400, 'invalid_redirect_uri', 'Relay accepts Claude’s callback URLs and loopback (127.0.0.1 or localhost) redirect URIs only.');
    let clientName = body.client_name === undefined ? 'AI client' : body.client_name;
    if (typeof clientName !== 'string' || !clientName.trim() || clientName.includes('\0')) oauthError(400, 'invalid_client_metadata', 'client_name must be text.');
    clientName = [...clientName.trim().replace(/\s+/g, ' ')].slice(0, 80).join('');
    if (body.grant_types !== undefined && (!Array.isArray(body.grant_types) || !body.grant_types.includes('authorization_code'))) oauthError(400, 'invalid_client_metadata', 'Relay supports the authorization_code grant.');
    if (body.response_types !== undefined && (!Array.isArray(body.response_types) || !body.response_types.includes('code'))) oauthError(400, 'invalid_client_metadata', 'Relay supports the code response type.');
    const registeredFrom = admitRegistration(ip);
    const time = now(), id = randomUUID();
    const client = { id, ownerId: 'oauth', tenantId: 'oauth', status: 'active', clientName, redirectUris: [...new Set(uris)], tokenEndpointAuthMethod: 'none', createdAt: time, registeredFrom, version: 1 };
    await repository.transaction(`oauth-client:${id}`, repo => repo.save('oauth-client', client));
    // Whatever authentication method was asked for, this is a public client (§4.2).
    return { client_id: id, client_id_issued_at: Math.floor(time / 1000), client_name: clientName, redirect_uris: client.redirectUris,
      token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], scope: SCOPES.join(' ') };
  }

  // ---- The consent page (cookie) ----
  function consentMandateView(mandate, connection, time) {
    const { id, name, tenantId, totalMinor, perHireCapMinor, categories, expiresAt, acceptBy, revisionsWithoutAsking, status, version } = mandate;
    return { id, name, tenantId, totalMinor, perHireCapMinor, categories, expiresAt, acceptBy, revisionsWithoutAsking, status, state: mandateState(mandate, time), version,
      inUse: connection?.status === 'active', connection: connection?.status === 'active' ? { id: connection.id, clientName: connection.clientName, createdAt: connection.createdAt } : null, testMoney: true };
  }
  async function oauthAuthorizeInfo(actor, query) {
    principalOnly(actor);
    return repository.read(async repo => {
      const { request, client } = await checkAuthorization(repo, query);
      const time = now(), mandates = [];
      for (const mandate of await repo.list('mandate', 'owner_id', actor.user.id)) {
        if (!['active', 'paused'].includes(mandateState(mandate, time))) continue;
        const connection = mandate.connectionId ? await repo.get('ai-connection', mandate.connectionId) : null;
        mandates.push(consentMandateView(mandate, connection, time));
      }
      return { client: { id: client.id, name: client.clientName, redirectHost: new URL(request.redirectUri).host }, mandates, valid: true, scope: SCOPES.join(' '), testMoney: true };
    });
  }
  function personalTenant(actor, tenantId) {
    const member = (actor.memberships || []).find(item => item.id === tenantId);
    if (!member || member.role !== 'owner' || member.company) fail(409, 'COMPANY_WORKSPACE', 'AI buying works in your personal workspace only.');
  }
  async function approveAgentConnection(actor, body, key) {
    principalOnly(actor);
    exactKeys(body, ['clientId', 'redirectUri', 'codeChallenge', 'codeChallengeMethod', 'state', 'resource', 'scope', 'mandateId', 'newMandate', 'replaceConnection']);
    if (body.replaceConnection !== undefined && typeof body.replaceConnection !== 'boolean') fail(400, 'INVALID_INPUT', 'replaceConnection must be true or false.');
    if ((body.mandateId === undefined) === (body.newMandate === undefined)) fail(400, 'INVALID_INPUT', 'Choose one mandate, or create a new one.');
    if (typeof key !== 'string' || key.length > 120) fail(400, 'IDEMPOTENCY_REQUIRED', 'A valid request key is required.');
    await repository.read(repo => checkAuthorization(repo, body));
    let mandateId = body.mandateId;
    if (body.newMandate !== undefined) {
      // WS2 owns mandate creation and its validation; the consent page may create one inline.
      const created = await context.mandates.commands.createMandate(actor, body.newMandate, `${key}-m`);
      mandateId = created.id;
    }
    if (typeof mandateId !== 'string' || !UUID_PATTERN.test(mandateId)) fail(400, 'INVALID_INPUT', 'Choose a mandate.');
    const input = { ...body, mandateId, newMandate: undefined };
    const done = await command(actor.user.id, key, ['agent-connection', input], async () => undefined, async repo => {
      const { request, client } = await checkAuthorization(repo, body);
      const mandate = await repo.get('mandate', mandateId, true);
      if (!mandate || mandate.ownerId !== actor.user.id) fail(404, 'NOT_FOUND', 'Mandate not found.');
      const state = mandateState(mandate, now());
      if (state === 'revoked') fail(409, 'MANDATE_REVOKED', 'This mandate was revoked. Choose or create another.');
      if (state === 'expired') fail(409, 'MANDATE_EXPIRED', 'This mandate has expired. Choose or create another.');
      personalTenant(actor, mandate.tenantId);
      const existing = mandate.connectionId ? await repo.get('ai-connection', mandate.connectionId, true) : null;
      if (existing?.status === 'active') {
        if (body.replaceConnection !== true) fail(409, 'MANDATE_IN_USE', 'Another AI is connected to this mandate. Replace that connection or choose another mandate.');
        await revokeConnection(repo, existing, 'replaced');
      }
      const time = now(), connectionId = randomUUID();
      // principalName: the person's display name at consent. The hosted membership
      // authority resolves ids only, so the AI's actor takes the name from here.
      const principalName = typeof actor.user.name === 'string' && actor.user.name.trim() ? [...actor.user.name.trim()].slice(0, 80).join('') : null;
      const connection = { id: connectionId, ownerId: actor.user.id, tenantId: mandateId, status: 'active', principalId: actor.user.id, principalName, mandateId,
        clientId: client.id, clientName: client.clientName, createdAt: time, lastUsedAt: null, revokedAt: null, version: 1 };
      await repo.save('ai-connection', connection);
      const current = await repo.get('mandate', mandateId, true);
      await repo.save('mandate', { ...current, connectionId, updatedAt: time, version: current.version + 1 });
      await context.buyingEvents.record(repo, { principalId: actor.user.id, taskId: null, mandateId, connectionId, actor: 'principal', type: 'connection.created',
        amountMinor: null, offerId: null, holdId: null, approvalId: null, data: { clientId: client.id }, at: time });
      // AHA-SEC-2: the receipt keeps ids only. The authorization code is minted
      // below, outside the stored command result, and kept only as a hash.
      return { connectionId, mandateId };
    }, `mandate:${mandateId}`);
    return issueConsentCode(actor, body, done);
  }
  // Mints the one-time code for a consent that has completed. A retried consent
  // (same request key) gets a fresh code while the earlier one is still unused,
  // and the earlier one stops working. Once a code was redeemed, the consent is
  // complete and a replay is refused, so it can never trigger the code-replay
  // revocation of the connection it just created.
  async function issueConsentCode(actor, body, { connectionId, mandateId }) {
    return repository.transaction(`ai-connection:${connectionId}`, async repo => {
      const { request, client } = await checkAuthorization(repo, body);
      // Lock order as in the token exchange: code, then connection. The latest
      // code is tracked in its own record, so the connection's version (which the
      // person's Disconnect button sends) never changes here.
      const marker = await repo.get('oauth-consent', connectionId, true);
      const earlier = marker?.codeId ? await repo.get('oauth-code', marker.codeId, true) : null;
      const connection = await repo.get('ai-connection', connectionId, true);
      if (!connection || connection.ownerId !== actor.user.id || connection.status !== 'active') fail(409, 'CONSENT_COMPLETED', 'This connection is no longer active. Start connecting again from your AI.');
      if (earlier) {
        if (earlier?.status === 'used') fail(409, 'CONSENT_COMPLETED', 'This connection is already set up. Return to your AI.');
        if (earlier?.status === 'issued') await repo.save('oauth-code', { ...earlier, status: 'superseded', version: earlier.version + 1 });
      }
      const code = secret(), codeId = sha256(code), time = now();
      await repo.save('oauth-code', { id: codeId, ownerId: actor.user.id, tenantId: client.id, status: 'issued', clientId: client.id, redirectUri: request.redirectUri,
        codeChallenge: request.codeChallenge, method: 'S256', principalId: actor.user.id, mandateId, connectionId, resource: request.resource || null,
        scope: SCOPES.join(' '), expiresAt: time + CODE_TTL_MS, usedAt: null, version: 1 });
      await repo.save('oauth-consent', { id: connectionId, ownerId: actor.user.id, tenantId: connectionId, status: 'issued', codeId, version: (marker?.version || 0) + 1 });
      return { redirectTo: redirectWith(request.redirectUri, { code, state: request.state }), connectionId, mandateId };
    });
  }
  async function denyAgentConnection(actor, body, key) {
    principalOnly(actor);
    exactKeys(body, ['clientId', 'redirectUri', 'codeChallenge', 'codeChallengeMethod', 'state', 'resource', 'scope', 'mandateId', 'newMandate', 'replaceConnection']);
    const { request } = await repository.read(repo => checkAuthorization(repo, body));
    return { redirectTo: redirectWith(request.redirectUri, { error: 'access_denied', error_description: 'The person declined the connection.', state: request.state }) };
  }

  // ---- Token endpoint, INTERNAL ----
  async function exchangeOAuthToken(form) {
    if (!form || typeof form !== 'object') oauthError(400, 'invalid_request', 'Send the token request as a form.');
    const field = name => {
      const value = form[name];
      if (value === undefined || value === '') return undefined;
      if (typeof value !== 'string' || value.length > 2048) oauthError(400, 'invalid_request', `${name} is not valid.`);
      return value;
    };
    const grant = field('grant_type');
    if (grant === 'authorization_code') return authorizationCodeGrant(field);
    if (grant === 'refresh_token') return refreshTokenGrant(field);
    if (grant === undefined) oauthError(400, 'invalid_request', 'grant_type is required.');
    return oauthError(400, 'unsupported_grant_type', 'Use authorization_code or refresh_token.');
  }
  async function authorizationCodeGrant(field) {
    const code = field('code'), verifier = field('code_verifier'), redirectUri = field('redirect_uri'), clientId = field('client_id'), resource = field('resource');
    if (!code || !redirectUri || !clientId) oauthError(400, 'invalid_request', 'code, redirect_uri and client_id are required.');
    if (!verifier || !PKCE_PATTERN.test(verifier)) oauthError(400, 'invalid_request', 'A PKCE code_verifier is required.');
    const id = sha256(code);
    // A failed check must not roll back the revocation a replayed code triggers,
    // so the transaction returns the outcome and the error is raised after commit.
    const outcome = await repository.transaction(`oauth-code:${id}`, async repo => {
      const record = await repo.get('oauth-code', id, true);
      if (!record) return { error: 'The authorization code is not valid.' };
      // A code replaced by a retried consent simply stops working.
      if (record.status === 'superseded') return { error: 'The authorization code was replaced by a newer one.' };
      if (record.status === 'used') {
        // RFC 6749 §4.1.2: a replayed code revokes what it issued.
        const connection = await repo.get('ai-connection', record.connectionId, true);
        if (connection) await revokeConnection(repo, connection, 'code_replay');
        return { error: 'The authorization code was already used.' };
      }
      if (record.expiresAt <= now()) return { error: 'The authorization code expired.' };
      if (record.clientId !== clientId || record.redirectUri !== redirectUri) return { error: 'The authorization code was issued to another client or redirect URI.' };
      if (record.resource && resource && record.resource !== resource) return { error: 'The authorization code was issued for another resource.' };
      const challenge = createHash('sha256').update(verifier).digest('base64url');
      if (!sameHash(challenge, record.codeChallenge)) return { error: 'The PKCE code verifier does not match.' };
      await repo.save('oauth-code', { ...record, status: 'used', usedAt: now(), version: record.version + 1 });
      const connection = await repo.get('ai-connection', record.connectionId, true);
      if (!connection || connection.status !== 'active') return { error: 'This connection is no longer active.' };
      return { tokens: await issueTokens(repo, connection, { clientId, resource: record.resource || resource }) };
    });
    if (outcome.error) oauthError(400, 'invalid_grant', outcome.error);
    return outcome.tokens;
  }
  async function refreshTokenGrant(field) {
    const parsed = parseToken(field('refresh_token'), 'rbr'), clientId = field('client_id');
    if (!parsed) oauthError(400, 'invalid_grant', 'The refresh token is not valid.');
    const outcome = await repository.transaction(`buyer-token:${parsed.id}`, async repo => {
      const record = await repo.get('buyer-token', parsed.id, true);
      if (!record || record.kind !== 'refresh' || !sameHash(sha256(parsed.secret), record.secretHash)) return { error: 'The refresh token is not valid.' };
      if (clientId !== undefined && clientId !== record.clientId) return { error: 'The refresh token was issued to another client.' };
      if (record.status === 'rotated') {
        // Reuse of a rotated refresh token: revoke the whole family (OAuth 2.1 / BCP).
        await revokeFamily(repo, record.connectionId, 'refresh_reuse');
        return { error: 'The refresh token was already used.' };
      }
      if (record.status !== 'active') return { error: 'The refresh token was revoked.' };
      if (record.expiresAt <= now()) return { error: 'The refresh token expired.' };
      const connection = await repo.get('ai-connection', record.connectionId);
      if (!connection || connection.status !== 'active') return { error: 'This connection is no longer active.' };
      const tokens = await issueTokens(repo, connection, { clientId: record.clientId, resource: record.resource });
      await repo.save('buyer-token', { ...record, status: 'rotated', rotatedTo: tokens.refresh_token.slice(4, 40), rotatedAt: now(), version: record.version + 1 });
      return { tokens };
    });
    if (outcome.error) oauthError(400, 'invalid_grant', outcome.error);
    return outcome.tokens;
  }

  // ---- The principal's connections ----
  async function agentConnections(actor) {
    principalOnly(actor);
    return repository.read(async repo => (await repo.list('ai-connection', 'owner_id', actor.user.id, 100))
      .sort((a, b) => b.createdAt - a.createdAt).map(connectionView));
  }
  async function revokeAgentConnection(actor, id, body, key) {
    principalOnly(actor);
    exactKeys(body, ['expectedVersion']);
    if (typeof id !== 'string' || !UUID_PATTERN.test(id)) fail(404, 'NOT_FOUND', 'Connection not found.');
    const owned = async repo => {
      const connection = await repo.get('ai-connection', id);
      if (!connection || connection.ownerId !== actor.user.id) fail(404, 'NOT_FOUND', 'Connection not found.');
      return connection;
    };
    return command(actor.user.id, key, ['revoke-connection', id, body], owned, async repo => {
      // Lock order as in consent: mandate, then connection.
      const unlocked = await owned(repo);
      await repo.get('mandate', unlocked.mandateId, true);
      const connection = await repo.get('ai-connection', id, true);
      context.expected(connection, body.expectedVersion);
      if (connection.status !== 'active') fail(409, 'CONNECTION_REVOKED', 'This connection is already disconnected.');
      await revokeConnection(repo, connection, 'principal');
      return connectionView(await repo.get('ai-connection', id));
    }, `connection:${id}`);
  }

  return {
    assertAiAction, buyerPrincipal, verifyAgentActor,
    commands: { buyerPrincipal, registerOAuthClient, oauthAuthorizeInfo, approveAgentConnection, denyAgentConnection, exchangeOAuthToken, agentConnections, revokeAgentConnection,
      // Not a store method (compose.cjs does not list it): the access guards use it to
      // re-validate an AI actor by tokenId on every call.
      verifyAgentActor },
  };
}

module.exports = { createAgentConnections, BUYER_AGENT_COMMANDS, allowedRedirect, matchesRegistered, mandateState, ACCESS_TTL_MS, REFRESH_TTL_MS, CODE_TTL_MS };
