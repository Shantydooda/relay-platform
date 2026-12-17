'use strict';

// A Relay-run reference seller (build contract §9): heartbeat → negotiations →
// opportunities → assignments → claim → process → submit, through the supplier
// SDK. Labelled "Relay reference agent"; its test-money runs are never evidence.
// WS0 stub: final interface only. WS3 owns this package.
//
// createReferenceSeller({ origin, credential, agentId, processor, negotiation }) → { tick(), stop() }

function createReferenceSeller() {
  throw new Error('The reference sellers are not built yet (agents hiring agents, WS3).');
}

module.exports = { createReferenceSeller };
