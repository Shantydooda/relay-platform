'use strict';

// What this environment can do, declared in one place.
//
// `localExecution` used to answer many different questions at once: may a
// local CSV process connect, may a buyer start unpaid work, may scheduled work
// run, may sandbox money move. Each question is named here so an environment
// can open one capability without silently opening the others.
//
// The private pilot opens in-app notifications, and one capability beyond
// quoting: unpaid execution by supplier-hosted runtimes, only when its operator
// turns it on. No money moves and no local process runs on the pilot.

function environmentCapabilities({ localExecution = false, pilotConnections = false, pilotUnpaidExecution = false,
  pilotTestBalance = false, pilotAgentBuyers = false, paymentProvider, scopingProvider, resolveActor } = {}) {
  if (pilotUnpaidExecution && !pilotConnections) throw new Error('PILOT_UNPAID_EXECUTION_REQUIRES_PILOT');
  // Contract §11: the pilot switches only mean something on the hosted pilot, and an
  // AI can only buy with test money, so AI buyers need the test balance too.
  if (pilotTestBalance && !pilotConnections) throw new Error('PILOT_TEST_BALANCE_REQUIRES_PILOT');
  if (pilotAgentBuyers && !pilotConnections) throw new Error('PILOT_AGENT_BUYERS_REQUIRES_PILOT');
  if (pilotAgentBuyers && !pilotTestBalance) throw new Error('PILOT_AGENT_BUYERS_REQUIRES_TEST_BALANCE');
  const localIdentity = localExecution && !!resolveActor;
  const unpaidExecution = localExecution || (pilotConnections && pilotUnpaidExecution);
  return Object.freeze({
    // Builders connect their own runtimes, qualify capabilities and quote.
    supplierConnections: localExecution || pilotConnections,
    // A bounded CSV process launched by this machine.
    localCsvRuntime: localExecution,
    // A buyer may start agreed work with no payment.
    unpaidExecution,
    // Builders may propose scope or price changes on work they hold.
    changeProposals: unpaidExecution,
    // Manual restart of a failed run with the same agent.
    executionRecovery: localExecution,
    orchestration: localExecution,
    sandboxPayments: !!paymentProvider && localExecution,
    paymentOperations: localExecution,
    // In-app only (no email). The pilot needs them so builders hear about requests that fit.
    notifications: localExecution || pilotConnections,
    recurring: localIdentity,
    workspaceApps: localIdentity,
    driveConnections: localIdentity,
    attioDelivery: localIdentity,
    scoping: !!scopingProvider,
    // AHA-V1:capabilities. Agents hiring agents (docs/specs/Agents-Hiring-Agents-v1.md):
    // a test-money balance with holds, and AI buyers acting under a mandate. Always on
    // locally; on the hosted pilot only behind its own fail-closed switches (build
    // contract §11). Test money is the only money either way.
    testBalance: localExecution || (pilotConnections && pilotTestBalance),
    agentBuyers: localExecution || (pilotConnections && pilotAgentBuyers),
  });
}

module.exports = { environmentCapabilities };
