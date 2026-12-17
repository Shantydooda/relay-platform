'use strict';
const { composeIdentity } = require('../../application/src/compose.cjs');
const { fail } = require('../../poc-api/src/security.cjs');
const { BUYER_AGENT_COMMANDS } = require('../../application/src/agent-connections.cjs');

// AHA-V1:managed-buyer. AI buyers are local-only in v1 (build contract §3.6, §11):
// any call that carries an AI actor is refused here, whatever the method. The
// managed allowlist column is kept for the section 11 branch, which re-validates
// through buyerPrincipal by tokenId and never falls back to refreshActor.
const MANAGED_BUYER_COMMANDS = new Set(BUYER_AGENT_COMMANDS.map(entry => entry.managed));
function carriesAgent(value) {
  return !!(value && typeof value === 'object' && (value.agent || value.actor?.agent));
}
function agentBuyerRefusal() {
  try { fail(403, 'AGENT_BUYERS_LOCAL_ONLY', 'AI buyers aren’t available on this Relay yet.'); }
  catch (error) { return Promise.reject(error); }
}

// These methods authorize a supplier credential themselves, or are invoked only
// by internal workers/provider event handlers. New application methods default
// to requiring a fresh browser principal, not to bypassing this boundary.
const INTERNAL = new Set([
  'runtimePrincipal',
  'heartbeat',
  'assignments',
  'claim',
  'progress',
  'submit',
  'failExecution',
  'qualificationJobs',
  'submitQualification',
  'evaluationJobs',
  'submitEvaluation',
  'supplierEvents',
  'supplierAssignment',
  'supplierOpportunities',
  'supplierAssignments',
  'reconcileScoping',
  'waitForScoping',
  'reconcileFileScans',
  'reconcileApps',
  'reconcileSchedules',
  'reconcilePayments',
  'reconcileExecutions',
  'reconcileAutoAccept',
  'receivePaymentEvent',
  'readAgentTool',
  'requestToolPermission',
  'requestAccess',
  'readAccess',
  'endBlocked',
  // The buyer's Relay Connector authenticates with its own key.
  'connectorHello',
  'connectorNextRead',
  'connectorAnswer',
  // AHA-V1:managed-buyer. OAuth and the buyer token authorize themselves; the
  // seller's negotiation feed authorizes its supplier credential (§3.6).
  'buyerPrincipal',
  'registerOAuthClient',
  'exchangeOAuthToken',
  'negotiations',
]);
const SUPPLIER_COMMANDS = new Set([
  'marketplace.quote',
  'supplierMessage',
  'proposeChange',
  'respondToCounter', // AHA-V1:managed-buyer
]);
function composeManagedAccess(identity, application, refreshActor, boundary) {
  const runtimePrincipals = new WeakSet();
  const guarded = (work) => (boundary ? boundary.run(work) : work());
  function wrap(name, fn) {
    const inner = wrapMethod(name, fn);
    return (...args) => (carriesAgent(args[0]) ? agentBuyerRefusal() : inner(...args));
  }
  function wrapMethod(name, fn) {
    if (name === 'runtimePrincipal')
      return (...args) =>
        guarded(async () => {
          const principal = await fn(...args);
          runtimePrincipals.add(principal);
          return principal;
        });
    // These wait on someone else (a model job, a buyer's system or Relay Connector);
    // their own reads and transactions take the boundary per step.
    if (['waitForScoping', 'reconcileFileScans', 'readAccess', 'connectorNextRead'].includes(name)) return fn;
    if (INTERNAL.has(name)) return (...args) => guarded(() => fn(...args));
    return (actor, ...args) =>
      guarded(async () => {
        // Only principals minted by this store may enter the supplier alternative.
        // The domain command still checks current key, scope and ownership.
        const runtime = args.at(-1);
        if (
          SUPPLIER_COMMANDS.has(name) &&
          runtime &&
          runtimePrincipals.has(runtime) &&
          runtime.actor === actor
        ) {
          return fn(actor, ...args);
        }
        const current = await refreshActor(actor);
        if (current.scope !== 'app')
          fail(
            403,
            'RECOVERY_ONLY',
            'Finish resetting your password before continuing.',
          );
        return fn(current, ...args);
      });
  }
  const guardedApplication = {};
  for (const [name, value] of Object.entries(application)) {
    if (typeof value === 'function')
      guardedApplication[name] = wrap(name, value);
    else if (name === 'marketplace')
      guardedApplication[name] = Object.fromEntries(
        Object.entries(value).map(([method, fn]) => [
          method,
          typeof fn === 'function' ? wrap(`marketplace.${method}`, fn) : fn,
        ]),
      );
    else guardedApplication[name] = value;
  }
  return composeIdentity(identity, guardedApplication);
}
module.exports = { composeManagedAccess, MANAGED_BUYER_COMMANDS };
