'use strict';
const { createUnifiedManagedStore } = require('../../staging-api/src/unified-managed.cjs');
const { createMembershipProducer } = require('../../staging-api/src/membership-producer.cjs');
const { createMembershipProviderStream, postgresProviderReader } = require('../../staging-api/src/membership-provider-stream.cjs');
const { startWorker, workerHealth } = require('../../operations/src/worker.cjs');
const { SELLERS } = require('../../reference-sellers/src/catalog.cjs');
const { createReferenceSeller } = require('../../reference-sellers/src/seller.cjs');

// Relay's reference sellers in the pilot process (build contract §9, §11), each a
// supervised worker: one tick every few seconds through the public supplier API at
// the pilot's own HTTPS origin, exactly as an outside builder's runtime would. A
// tick that fails is retried; a seller with no successful tick for 120 s reports
// "stalled" in /health/workers. Credentials stay in memory and are never logged.
function startReferenceSellers({ origin, config, fetchImpl, logger, now, intervalMs = 3000, onEvent = () => {} }) {
  return config.sellers.map(entry => {
    const seller = SELLERS.find(item => item.key === entry.key);
    const runtime = createReferenceSeller({ origin, credential: entry.credential, agentId: entry.agentId, processor: seller.processor,
      negotiation: { strategy: seller.strategy }, listPriceMinor: seller.listPriceMinor, deliveryMinutes: seller.deliveryMinutes, fetchImpl, now,
      onEvent: (type, detail) => onEvent(entry.key, type, detail) });
    const worker = startWorker({ name: `reference-${entry.key}`, intervalMs, staleAfterMs: 120000, logger, now, run: async () => {
      // An expired credential can't be renewed in-process: rotating means re-qualifying
      // (§9), which the operator does with `npm run sellers:pilot-setup`.
      if (entry.credentialExpiresAt <= now()) throw new Error('REFERENCE_SELLER_CREDENTIAL_EXPIRED');
      try { await runtime.tick(); }
      catch (error) {
        // Codes only: a supplier error's message never carries the credential.
        onEvent(entry.key, 'tick.failed', /^[A-Z_]{1,60}$/.test(error.code || '') ? error.code : `HTTP_${error.status || 'ERROR'}`);
        throw error;
      }
    } });
    return { ...worker, stop() { runtime.stop(); worker.stop(); },
      health: () => ({ ...worker.health(), credentialExpiresAt: entry.credentialExpiresAt }) };
  });
}

function composePilot({ provider, repository, pool, sessionKey, membershipKey, objectStore, unpaidExecution = false, relayTestReviewerIds = [],
  testBalance = false, agentBuyers = false, referenceOperatorIds = [], referenceSellers = null, origin, fetchImpl,
  logger = console, now = Date.now }) {
  if (referenceSellers && (!agentBuyers || !origin)) throw new Error('REFERENCE_SELLERS_REQUIRE_AGENT_BUYERS');
  // Build contract §11: only allowlisted operators' agents are labelled "Relay reference agent".
  const referenceOperators = new Set(agentBuyers ? referenceOperatorIds : []);
  const issuer = 'relay-pilot', keyId = 'pilot-v1';
  let producer, pendingSync;
  const sync = () => {
    if (!pendingSync) pendingSync = producer.tick().finally(() => { pendingSync = null; });
    return pendingSync;
  };
  const synchronizedProvider = { ...provider, async bootstrap(...args) {
    await provider.bootstrap(...args);
    // Wait for any earlier capture, then capture the committed bootstrap.
    if (pendingSync) await pendingSync;
    await sync();
  } };
  const managed = createUnifiedManagedStore({ provider: synchronizedProvider, repository, sessionKey, now,
    membershipFeed: { issuer, keys: { [keyId]: membershipKey } },
    applicationOptions: { localExecution: false, pilotConnections: true, pilotUnpaidExecution: unpaidExecution, relayTestReviewerIds, objectStore,
      pilotTestBalance: testBalance, pilotAgentBuyers: agentBuyers, isReferenceOperator: id => referenceOperators.has(id) },
  });
  let stream;
  producer = createMembershipProducer({ repository, issuer, keyId, key: membershipKey, now,
    send: event => managed.feed.receive(event), beforeRefresh: () => stream.sync(),
  });
  stream = createMembershipProviderStream({ repository, producer, issuer, now, readPage: postgresProviderReader(pool) });
  const workers = [];
  let closed = false;
  return {
    store: managed.store,
    async start() {
      if (closed || workers.length) throw new Error('PILOT_ALREADY_STARTED_OR_CLOSED');
      // Fail startup if trusted state cannot be read. No stale grant is refreshed.
      await sync();
      workers.push(startWorker({ name: 'membership-sync', run: sync, logger }));
      let cursor = '';
      workers.push(startWorker({ name: 'conversation-recovery', logger, run: async () => {
        cursor = (await managed.store.reconcileScoping(cursor)).next;
      } }));
      if (unpaidExecution || testBalance) {
        // Deadlines, lost leases and queue timeouts end runs only through this sweeper.
        // Test-money hires run through the same assignments, so they need it too.
        let executionCursors = {};
        workers.push(startWorker({ name: 'execution-recovery', logger, run: async () => {
          executionCursors = (await managed.store.reconcileExecutions(executionCursors)).cursors;
        } }));
      }
    },
    // After the server listens: the sellers reach Relay through its public origin.
    startReferenceSellers() {
      if (!referenceSellers || closed || !workers.length || workers.some(worker => worker.health().name.startsWith('reference-'))) return 0;
      workers.push(...startReferenceSellers({ origin, config: referenceSellers, fetchImpl, logger, now }));
      return referenceSellers.sellers.length;
    },
    health: () => workerHealth(workers),
    async close() {
      closed = true;
      workers.forEach(worker => worker.stop());
      await Promise.all(workers.map(worker => worker.done()));
    },
  };
}
module.exports = { composePilot, startReferenceSellers };
