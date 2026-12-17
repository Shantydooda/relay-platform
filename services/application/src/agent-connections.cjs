'use strict';

// AI connections: OAuth clients, codes and buyer tokens, and the principal an AI
// acts as (docs/specs/Agents-Hiring-Agents-v1-Build-Contract.md §2.6–2.9, §3.5, §3.6).
//
// WS0 stub: final interface, fail closed. WS4 owns this file.
// - buyerPrincipal always answers 401, so no AI actor can be minted yet.
// - assertAiAction refuses every task action for an AI actor.

const { fail } = require('../../../packages/contracts/src/input.cjs');

// D2: an AI actor may call only these. Each guard checks its own column: the local
// guard sees marketplace methods by their bare names, the managed guard as
// `marketplace.<name>` (§3.6). WS4 adds a table test that every entry resolves to
// a real function in both adapters.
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

const notImplemented = name => async () => fail(501, 'NOT_IMPLEMENTED', `${name} is not available yet.`);

const COMMANDS = ['registerOAuthClient', 'oauthAuthorizeInfo', 'approveAgentConnection', 'denyAgentConnection', 'exchangeOAuthToken', 'agentConnections', 'revokeAgentConnection'];

function createAgentConnections(context) {
  // rba_<tokenId>.<secret> → { actor (with actor.agent), connectionId, mandateId, scopes, mandateState }.
  async function buyerPrincipal(token) {
    return fail(401, 'TOKEN_INVALID', 'Connect your AI to Relay again.');
  }
  // Called first thing in mutateTask. WS4 allows an AI only `post`, and `cancel` before hire.
  function assertAiAction(actor, action, task) {
    if (actor?.agent) fail(403, 'AI_ACTION_UNAVAILABLE', 'Your AI can’t do this here.');
  }
  return {
    assertAiAction, buyerPrincipal,
    commands: { buyerPrincipal, ...Object.fromEntries(COMMANDS.map(name => [name, notImplemented(name)])) },
  };
}

module.exports = { createAgentConnections, BUYER_AGENT_COMMANDS };
