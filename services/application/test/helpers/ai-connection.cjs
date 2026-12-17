'use strict';
// A real AI connection for tests: dynamic client registration, consent by the
// principal, the PKCE code exchange and buyerPrincipal, all through the store's
// own commands (build contract §3.5). Tests that need an AI actor behind the
// local access guard use this instead of building `{ ...principal, agent }` by
// hand, because the guard re-validates actor.agent by tokenId.
const { randomUUID, randomBytes, createHash } = require('node:crypto');

const REDIRECT_URI = 'http://127.0.0.1:40000/cb';

function pkce() {
  const verifier = randomBytes(48).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

// store: an application or unified local store. principal: the principal's actor.
// Returns { actor, token, tokens, connectionId, clientId }.
async function connectAi(store, principal, mandateId, { replaceConnection, clientName = 'Test AI' } = {}) {
  const { verifier, challenge } = pkce();
  const client = await store.registerOAuthClient({ client_name: clientName, redirect_uris: [REDIRECT_URI] }, '127.0.0.1');
  const consent = await store.approveAgentConnection(principal, { clientId: client.client_id, redirectUri: REDIRECT_URI, codeChallenge: challenge, mandateId,
    ...(replaceConnection === undefined ? {} : { replaceConnection }) }, randomUUID());
  const code = new URL(consent.redirectTo).searchParams.get('code');
  const tokens = await store.exchangeOAuthToken({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: REDIRECT_URI, client_id: client.client_id });
  const minted = await store.buyerPrincipal(tokens.access_token);
  return { actor: minted.actor, token: tokens.access_token, tokens, connectionId: minted.connectionId, clientId: client.client_id };
}

module.exports = { connectAi, pkce, REDIRECT_URI };
