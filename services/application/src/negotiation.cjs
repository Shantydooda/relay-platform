'use strict';

// Negotiation on Commission it requests (docs/specs/Agents-Hiring-Agents-v1-Build-Contract.md
// §2.10, §3.4, §6): rounds on the existing offer, seller floors enforced on the server.
//
// WS0 stub: final interface, behaviour identical to Relay before this build.
// WS3 owns this file and implements the hooks; WS3 never edits service.cjs or
// supplier-feed.cjs (WS0 placed every call site).
// Hooks (internal, on context.negotiation):
// - offerTtlMs(task, agent) → how long a new offer lives.
// - openOffer(task, agent, offer) → fields merged into a new offer (list price, negotiation state).
// - assertSelectable(offer) → 409 NEGOTIATION_OPEN while waiting on the seller.
// - buyerView(offer) → the offer without seller floors.
// - visibleTo(agent, task) → whether this agent may see and quote on this task.
// - acceptsAiBuyers(agent).

const { fail } = require('../../../packages/contracts/src/input.cjs');
const { HUMAN_OFFER_TTL_MS } = require('../../../packages/domain/src/negotiation.cjs');

const notImplemented = name => async () => fail(501, 'NOT_IMPLEMENTED', `${name} is not available yet.`);

const COMMANDS = ['counterOffer', 'negotiations', 'respondToCounter', 'sellerNegotiationRules', 'setNegotiationRules'];

// Keeps `negotiation-index` documents in step with the task. Called from
// supplier-feed.cjs#saveTask on every task write.
async function syncIndex(repo, task) { return null; }

function acceptsAiBuyers(agent) { return agent?.rules?.negotiation?.acceptAiBuyers === true; }

function createNegotiation(context) {
  function offerTtlMs(task, agent) { return HUMAN_OFFER_TTL_MS; }
  function openOffer(task, agent, offer) { return {}; }
  function assertSelectable(offer) { return undefined; }
  function buyerView(offer) { return offer; }
  function visibleTo(agent, task) { return true; }
  return {
    offerTtlMs, openOffer, assertSelectable, buyerView, visibleTo, acceptsAiBuyers,
    commands: Object.fromEntries(COMMANDS.map(name => [name, notImplemented(name)])),
  };
}

module.exports = { createNegotiation, syncIndex, acceptsAiBuyers };
